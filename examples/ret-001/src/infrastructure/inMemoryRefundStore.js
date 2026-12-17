/*
 * M4 内存版退款存储 (T5, 修订2)
 * 扩展 T4 InMemoryInspectionStore：
 *  - saveRefund 在方法内部获取 `refund:${returnId}` 串行锁，保证唯一流水号与次数累计原子。
 *  - 提供同步 saveRefundUnlocked 供编排器在已持锁时避免自锁；内部仍串行化读取-写入。
 *  - SUCCESS 记录锁定：后续任何写入返回既有成功记录，不覆盖流水号。
 */
'use strict';

const path = require('node:path');
const { InMemoryInspectionStore } = require(path.join(__dirname, 'inMemoryInspectionStore.js'));
const { ReconcileState } = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

class InMemoryRefundStore extends InMemoryInspectionStore {
  constructor(opts) {
    super(opts);
    /** returnId -> RefundInstruction */
    this.refunds = new Map();
  }

  /** 编排器复用的同 returnId 串行锁 */
  withRefundLock(returnId, fn) {
    return this.base._withLock(`refund:${returnId}`, fn);
  }

  /**
   * 公开 saveRefund：内部加锁（同一把 refund 锁），可安全被外部调用。
   * 注意：若调用方已持 refund 锁，应使用 saveRefundUnlocked/原子原地修改，避免自锁。
   */
  saveRefund(instruction) {
    if (!instruction || !instruction.returnId) return Promise.reject(new Error('returnId required'));
    return this.withRefundLock(instruction.returnId, () => this._saveRefundUnlocked(instruction));
  }

  /** 已持 refund 锁时使用；同步原地写 Map，单线程内无交错 */
  saveRefundUnlocked(instruction) {
    if (!instruction || !instruction.returnId) throw new Error('returnId required');
    return this._saveRefundUnlocked(instruction);
  }

  _saveRefundUnlocked(instruction) {
    const stored = this._prepareRefund(instruction);
    this.refunds.set(stored.returnId, stored);
    return { ...stored };
  }

  _prepareRefund(instruction) {
    const prev = this.refunds.get(instruction.returnId);
    if (prev && prev.state === ReconcileState.SUCCESS && prev.providerRef) {
      return { ...prev };
    }
    if (instruction.state === ReconcileState.SUCCESS) {
      if (!instruction.providerRef?.trim()) throw new Error('missing receipt');
      for (const record of this.refunds.values()) {
        if (record.returnId !== instruction.returnId && record.state === ReconcileState.SUCCESS &&
            record.providerRef === instruction.providerRef) throw Object.assign(new Error('duplicate receipt'),{code:'RECEIPT_CONFLICT'});
      }
    }
    const prevCount = prev ? prev.tempUnacceptedCount || 0 : 0;
    const nextCount = Math.max(prevCount, instruction.tempUnacceptedCount || 0);
    const stored = {
      ...instruction,
      tempUnacceptedCount: nextCount,
      providerRef: instruction.providerRef || (prev && prev.providerRef) || null,
    };
    return stored;
  }

  // 编排器已持有退款锁。申请锁内校验流水唯一性，确认、审计、指令间无异步间隙。
  _commitTransition(rec, next, opts) {
    if (!opts.refundSuccess) return super._commitTransition(rec, next, opts);
    const saved = this._prepareRefund(opts.refundSuccess);
    if (saved.returnId !== rec.returnId || saved.amountFen !== rec.amountFen ||
        saved.state !== ReconcileState.SUCCESS || saved.providerRef !== next.providerRef ||
        next.status !== 'REFUNDED' || next.refundConfirmed !== true) {
      throw new Error('inconsistent refund confirmation');
    }
    super._commitTransition(rec, next, opts);
    this.refunds.set(rec.returnId, saved);
  }

  getRefund(returnId) {
    const r = this.refunds.get(returnId);
    return r ? { ...r } : null;
  }

  async getReturnById(returnId) {
    const rec = await super.getReturnById(returnId);
    return rec ? { ...rec } : null;
  }

  listRefunds() {
    return Array.from(this.refunds.values()).map((r) => ({ ...r }));
  }
}

module.exports = { InMemoryRefundStore };
