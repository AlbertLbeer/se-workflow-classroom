/*
 * M1 退货申请 — 内存版持久层（可替换为 DB 适配器）(T2)
 *
 * 关键并发语义（T14 修订）：
 *  - 原子提交采用多键固定顺序加锁：先 scopeKey（幂等键作用域），再 orderLineId。
 *    保证同一幂等键跨不同订单行并发时也被正确串行化（此前仅锁 orderLineId，
 *    同键异订单行并发会误报 DUPLICATE_ORDER_LINE）。
 *  - 同一订单行 20 并发相同请求：锁内幂等/订单行唯一性兜底，只落一张单和一条初始事件。
 *  - 幂等记录只固化 returnId + 指纹 + buyerId + orderLineId，不固化 status/version；
 *    重放与查询必须回查 returnsById 取当前状态（T14 修订）。
 *
 * 说明：本层为可注入替代实现，真实环境应由 DB 事务 + 唯一约束（scopeKey、order_line_id）+ outbox 实现等价语义。
 */

'use strict';

const path = require('path');
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));
const { ReturnStatus, INITIAL_VERSION } = contract;

function conflict(code) {
  const e = new Error(`conflict:${code}`);
  e.conflict = code;
  return e;
}

class InMemoryReturnStore {
  constructor({ seedOrderLines } = {}) {
    /** orderLineId -> orderLine 记录 */
    this.orderLines = new Map();
    /** orderLineId -> return 记录（同一订单行最多一张） */
    this.returnsByLine = new Map();
    /** returnId -> return 记录 */
    this.returnsById = new Map();
    /** scopeKey -> 幂等记录（不含 status/version 快照） */
    this.idempotency = new Map();
    /** outbox 待投递事件数组 */
    this.events = [];
    /** lockKey -> Promise 单飞队列 */
    this._locks = new Map();
    this._seq = 0;

    if (Array.isArray(seedOrderLines)) {
      for (const line of seedOrderLines) {
        if (line && line.orderLineId) this.orderLines.set(line.orderLineId, { ...line });
      }
    }
  }

  /** 以买家身份读取订单行：不属于该买家返回 null（隐藏资源） */
  async findOrderLineForBuyer(orderLineId, buyerId) {
    const line = this.orderLines.get(orderLineId);
    if (!line) return null;
    if (line.buyerId !== buyerId) return null;
    return { ...line };
  }

  async findReturnByOrderLine(orderLineId) {
    const r = this.returnsByLine.get(orderLineId);
    return r ? { ...r } : null;
  }

  async getIdempotencyRecord(scopeKey) {
    const rec = this.idempotency.get(scopeKey);
    return rec ? { ...rec } : null;
  }

  /** 读回申请当前记录（供重放 / 幂等查询 / M5 查询，未鉴权，调用方必须自行做买家归属校验） */
  async getReturnById(returnId) {
    const r = this.returnsById.get(returnId);
    return r ? { ...r } : null;
  }

  /** 单飞：同一 lockKey 的提交串行执行，模拟行锁 + 唯一约束 */
  _withLock(lockKey, fn) {
    const prev = this._locks.get(lockKey) || Promise.resolve();
    const run = prev.then(fn, fn);
    // 存尾部队列，忽略中间拒绝
    this._locks.set(lockKey, run.then(() => undefined, () => undefined));
    return run;
  }

  /** 按固定顺序依次加锁（避免多键加锁死锁），执行 fn 后释放 */
  _withLocks(lockKeys, fn) {
    const keys = Array.from(new Set(lockKeys)).sort();
    const runChained = (idx) => {
      if (idx >= keys.length) return fn();
      return this._withLock(keys[idx], () => runChained(idx + 1));
    };
    return runChained(0);
  }

  /**
   * 原子提交：return + idempotency + outbox 初始事件。
   * 加锁顺序固定：scopeKey → orderLineId（排序后加锁）。
   * 锁内按唯一约束兜底：幂等键唯一、订单行唯一。
   */
  async createReturnAtomic({ returnRecord, idempotencyRecord, initialEvent }) {
    const lineId = returnRecord.orderLineId;
    return this._withLocks([`idem:${idempotencyRecord.scopeKey}`, `line:${lineId}`], async () => {
      // a) 幂等唯一性（并发兜底）
      if (this.idempotency.has(idempotencyRecord.scopeKey)) {
        throw conflict('DUPLICATE_IDEMPOTENCY');
      }
      // b) 订单行唯一性
      if (this.returnsByLine.has(lineId)) {
        throw conflict('DUPLICATE_ORDER_LINE');
      }

      const returnId = `RET-${String(++this._seq).padStart(6, '0')}`;
      const record = {
        returnId,
        orderLineId: lineId,
        buyerId: returnRecord.buyerId,
        amountFen: returnRecord.amountFen,
        signedAt: returnRecord.signedAt,
        returnable: returnRecord.returnable,
        submittedAt: returnRecord.submittedAt,
        reasonCode: returnRecord.reasonCode,
        status: returnRecord.status || ReturnStatus.CHECKING,
        version: returnRecord.version || INITIAL_VERSION,
        policyVersion: returnRecord.policyVersion,
      };

      // 幂等记录只固化指向关系与指纹，不固化 status/version 快照
      const idem = {
        scopeKey: idempotencyRecord.scopeKey,
        fingerprint: idempotencyRecord.fingerprint,
        buyerId: idempotencyRecord.buyerId,
        orderLineId: lineId,
        createdAt: idempotencyRecord.createdAt,
        returnId: record.returnId,
      };

      const event = {
        eventId: `EVT-${String(this._seq).padStart(6, '0')}-0`,
        returnId: record.returnId,
        ...initialEvent,
      };

      // —— 伪事务提交：三写一起入账 ——
      this.returnsById.set(returnId, record);
      this.returnsByLine.set(lineId, record);
      this.idempotency.set(idem.scopeKey, idem);
      this.events.push(event);

      return { ...record };
    });
  }

  /** 读回某订单行的初始事件（测试断言用） */
  async listEventsByReturn(returnId) {
    return this.events.filter((e) => e.returnId === returnId).map((e) => ({ ...e }));
  }
}

module.exports = { InMemoryReturnStore };
