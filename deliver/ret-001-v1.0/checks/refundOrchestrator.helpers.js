/*
 * T11 单元测试夹具：可控时钟、退款专用存储替身、已批准退货种子。
 * 通过 deps.sleeper 注入避免真实等待；时钟固定 UTC 毫秒。
 * 运行: node --test checks/refundOrchestrator.*.case.js
 * 说明: 未实际执行，需负责人复核。
 */
'use strict';

const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const { InMemoryRefundStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryRefundStore.js'));
const { ReturnStatus, ReconcileState } = contract;

const AMOUNT_FEN = 12900;
const FIXED_NOW = '2025-03-01T00:00:00.000Z';

/** 可控时钟：每次调用返回同一时刻，不依赖系统时间 */
function fixedClock(iso = FIXED_NOW) {
  const d = new Date(iso);
  return () => new Date(d.getTime());
}

/** 记录等待间隔的 sleeper，不实际延时 */
function recordingSleeper() {
  const waits = [];
  const sleeper = async (ms) => { waits.push(ms); };
  return { sleeper, waits };
}

/**
 * 退款存储替身：直接复用 T5 的 InMemoryRefundStore，保证与实现同一份
 * 去重、流水唯一性、receipt 冲突与 tempUnacceptedCount 单调累计语义。
 * 只额外提供 seedReturn 便捷入口与 listRefunds 便于断言。
 */
class RefundStoreDouble extends InMemoryRefundStore {
  seedReturn(record) {
    const base = {
      returnId: record.returnId,
      orderLineId: record.orderLineId ?? `OL-${record.returnId}`,
      buyerId: record.buyerId ?? 'buyer-1',
      amountFen: AMOUNT_FEN,
      signedAt: '2025-02-01T00:00:00.000Z',
      submittedAt: '2025-02-10T00:00:00.000Z',
      status: ReturnStatus.APPROVED,
      version: 4,
      policyVersion: 'POL-1.0',
      updatedAt: '2025-02-20T00:00:00.000Z',
      refundConfirmed: false,
      providerRef: null,
      nextAction: 'WAIT_REFUND',
    };
    const merged = Object.assign(base, record);
    this.base.returnsById.set(merged.returnId, merged);
    return { ...merged };
  }

  listAudits(returnId) {
    const all = Array.isArray(this.base.audits) ? this.base.audits : [];
    return all.filter((a) => a.returnId === returnId).map((a) => ({ ...a }));
  }
}

module.exports = {
  AMOUNT_FEN,
  FIXED_NOW,
  fixedClock,
  recordingSleeper,
  RefundStoreDouble,
  ReconcileState,
};
