/*
 * M3 验货与客服决定 — 内存版持久层（可替换为 DB 适配器）(T4)
 *
 * 按申请加锁。冲突只进入独立请求日志。通过版本校验的事件才进入消费索引。
 */

'use strict';

const path = require('path');
const { InMemoryReturnStore } = require(path.join(__dirname, 'inMemoryReturnStore.js'));
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

function conflict(code) {
  const e = new Error(`conflict:${code}`);
  e.conflict = code;
  return e;
}

class InMemoryInspectionStore {
  constructor({ baseStore, seedOrderLines } = {}) {
    this.base = baseStore || new InMemoryReturnStore({ seedOrderLines });
    /** returnId -> audit 记录数组 */
    this.audits = new Map();
    /** returnId -> Map(eventId, outcome)，用于事件幂等去重 */
    this.auditEventIds = new Map();
    this.conflicts = new Map();
  }

  /* —— 透传 T2 基础能力 —— */
  get returnsById() { return this.base.returnsById; }
  get returnsByLine() { return this.base.returnsByLine; }
  get events() { return this.base.events; }

  async getReturnById(returnId) { return this.base.getReturnById(returnId); }
  async listEventsByReturn(returnId) { return this.base.listEventsByReturn(returnId); }

  /** 按状态列出申请（供超时扫描） */
  async listReturnsByStatus(status) {
    const out = [];
    for (const r of this.base.returnsById.values()) {
      if (r.status === status) out.push({ ...r });
    }
    return out;
  }

  _pushAudit(returnId, audit, internal = false, fingerprint) {
    const list = this.audits.get(returnId) || [];
    list.push({ ...audit, returnId });
    this.audits.set(returnId, list);
    if (audit.eventId && !internal) {
      const index = this.auditEventIds.get(returnId) || new Map();
      index.set(audit.eventId, {lateEvent: !!audit.lateEvent, fingerprint});
      this.auditEventIds.set(returnId, index);
    }
  }

  /**
   * 原子条件迁移 + 事件幂等 + 审计。
   * 参数 opts: { returnId, expectedVersion, expectedStatus?, toStatus, patch?, audit? }
   * 终态迟到事件只记录审计，过期时仍返回版本冲突：
   *   外部事件按 eventId 重放，内部超时任务用状态和版本做条件更新。
   *   'VERSION_CONFLICT' -> version 过期
   *   'INVALID_TRANSITION' -> 前置状态不符（expectedStatus）
   * 记录不存在抛 code='NOT_FOUND'。
   */
  async transition(a, b, c, d) {
    const opts = typeof a === 'object' && a !== null && !Array.isArray(a)
      ? a
      : { returnId: a, expectedVersion: b, toStatus: c, patch: d };
    const { returnId, expectedVersion, expectedStatus, toStatus, patch, audit } = opts;

    return this.base._withLock(`return:${returnId}`, async () => {
      const rec = this.base.returnsById.get(returnId);
      if (!rec) {
        const e = new Error('not found');
        e.code = 'NOT_FOUND';
        throw e;
      }
      const eventId = audit && audit.eventId;
      const previous = opts.externalEvent && eventId && this.auditEventIds.get(returnId)?.get(eventId);
      if (previous && previous.fingerprint === opts.fingerprint) {
        return {...rec, duplicate: true, lateEvent: previous.lateEvent};
      }
      if (rec.version !== expectedVersion) {
        // 保留去重的冲突证据，不能写入业务审计或消费 eventId。补正版本后允许再验。
        if (opts.externalEvent) {
          const key = JSON.stringify([returnId,eventId,expectedVersion,audit.operatorId]);
          if (!this.conflicts.has(key)) this.conflicts.set(key, {
            returnId,eventId,expectedVersion,actualVersion:rec.version,
            operatorId:audit.operatorId,businessAt:audit.businessAt,status:rec.status,
            requestId:audit.requestId, reason:'VERSION_CONFLICT'
          });
        }
        throw conflict('VERSION_CONFLICT');
      }
      if (previous) throw conflict('IDEMPOTENCY_CONFLICT');
      const terminal = [contract.ReturnStatus.REFUNDED, contract.ReturnStatus.REJECTED].includes(rec.status);
      if (terminal && opts.externalEvent) {
        this._pushAudit(returnId, {...audit, fromStatus: rec.status, toStatus: rec.status,
          reason: 'LATE_' + audit.reason, lateEvent: true}, false, opts.fingerprint);
        return {...rec, lateEvent: true};
      }
      if (terminal || !contract.canTransition(rec.status, toStatus)) throw conflict('INVALID_TRANSITION');
      if (expectedStatus !== undefined && rec.status !== expectedStatus) {
        throw conflict('INVALID_TRANSITION');
      }

      const next = { ...rec, status: toStatus, version: expectedVersion + 1 };
      if (audit?.businessAt) next.updatedAt = audit.businessAt;
      for (const [key, value] of Object.entries(patch || {})) {
        if (!['version','returnId','status'].includes(key)) next[key] = value;
      }
      this._commitTransition(rec, next, opts);
      return { ...next };
    });
  }

  // 在申请锁内同步提交。扩展存储先完成全部校验，再进入此方法。
  _commitTransition(rec, next, opts) {
    if (opts.audit) this._pushAudit(rec.returnId, opts.audit, !opts.externalEvent, opts.fingerprint);
    Object.assign(rec, next);
  }

  /** 列出某申请已出现的事件 ID（含验货与决定事件），用于 eventId 去重 */
  async listAuditEventIds(returnId) {
    const set = this.auditEventIds.get(returnId);
    return set ? Array.from(set.keys()) : [];
  }

  /** 列出完整审计（测试断言/证据导出用） */
  async listAudits(returnId) {
    return (this.audits.get(returnId) || []).map((a) => ({ ...a }));
  }
}

module.exports = { InMemoryInspectionStore, contract };
