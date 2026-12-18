/* M4 课堂模拟退款。每单串行，已持锁时仅调用 saveRefundUnlocked。
 * 成功回执去重，超时或中断先查原指令，只有明确临时未受理才可重试。 */
'use strict';

const path = require('node:path');
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

const {
  ReturnStatus, ReconcileState, ProviderRefundState,
  REFUND_RETRY_DELAYS_MS, MAX_REFUND_ATTEMPTS,
  ErrorCode, REFUND_DISPLAY_POLICY, mayShowRefundSuccess,
  validateAmountFen, canTransition,
} = contract;

function makeError(spec, msg) {
  const e = new Error(msg || spec.code);
  e.http = spec.http; e.code = spec.code;
  e.toJSON = () => ({ error: { code: spec.code, message: e.message } });
  return e;
}
function toIsoMs(d) { return (d instanceof Date ? d : new Date(d)).toISOString(); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMINAL_REFUND_STATES = [
  ReconcileState.SUCCESS, ReconcileState.MANUAL,
  ReconcileState.PERMANENT_FAILED, ReconcileState.UNKNOWN,
];

class RefundOrchestrator {
  /**
   * deps: { store, provider, clock?, sleeper?, retryDelaysMs? }
   * store: getReturnById, transition, saveRefundUnlocked, getRefund, withRefundLock
   */
  constructor(deps = {}) {
    if (!deps.store) throw new Error('store is required');
    if (!deps.provider) throw new Error('provider is required');
    this.store = deps.store;
    this.provider = deps.provider;
    this.clock = deps.clock || (() => new Date());
    this.sleeper = deps.sleeper || sleep;
    this.retryDelaysMs = deps.retryDelaysMs || REFUND_RETRY_DELAYS_MS;
    this.maxAttempts = MAX_REFUND_ATTEMPTS;
    if (!this.store.withRefundLock || !this.store.saveRefundUnlocked) throw new TypeError('需要支持原子退款写入的存储');
  }

  _now() { return toIsoMs(this.clock()); }

  async handleApproved(returnId) {
    return this.store.withRefundLock(returnId, () => this._handleLocked(returnId));
  }

  // 只允许对账员凭可核验回执确认挂起记录。仅查询原指令，不发新退款。
  async confirmReceipt(identity, returnId, receipt) {
    if (!identity?.userId) throw makeError(ErrorCode.UNAUTHORIZED);
    if (!Array.isArray(identity.roles) || !identity.roles.includes('RECONCILER')) throw makeError(ErrorCode.FORBIDDEN_ROLE);
    return this.store.withRefundLock(returnId, async () => {
      const rec=await this.store.getReturnById(returnId);
      if (!rec) throw makeError(ErrorCode.NOT_FOUND);
      const instruction=await this.store.getRefund(returnId);
      if (rec.status!==ReturnStatus.RECONCILE || !instruction) throw makeError(ErrorCode.INVALID_TRANSITION);
      if (!receipt?.evidenceRef?.trim() || !receipt.providerRef?.trim() ||
          receipt.amountFen!==rec.amountFen || instruction.amountFen!==rec.amountFen) return this._result(returnId,instruction);
      const probe=await this._safeLookup(returnId);
      if (probe?.state!==ProviderRefundState.SUCCESS || probe.providerRef!==receipt.providerRef ||
          probe.amountFen!==rec.amountFen) return this._result(returnId,instruction);
      return this._markSuccess(returnId,probe,instruction.attempts,{operatorId:identity.userId,evidenceRef:receipt.evidenceRef});
    });
  }

  async _handleLocked(returnId) {
    const rec = await this.store.getReturnById(returnId);
    if (!rec) throw makeError(ErrorCode.NOT_FOUND);
    if (!validateAmountFen(rec.amountFen)) throw makeError({ http: 400, code: 'INVALID_AMOUNT' });

    let instruction = await this.store.getRefund(returnId);

    if (instruction && instruction.amountFen !== rec.amountFen) throw makeError(ErrorCode.INVALID_TRANSITION,'amount mismatch');
    if (rec.status === ReturnStatus.REFUNDED && instruction?.state===ReconcileState.SUCCESS &&
        rec.refundConfirmed && rec.providerRef===instruction.providerRef) return this._result(returnId,instruction);
    // 挂起后自动驱动不再查询或补发。只有对账员 confirmReceipt 核对证据并查原指令才能恢复。
    if (rec.status === ReturnStatus.RECONCILE) {
      if (!instruction) throw makeError(ErrorCode.INVALID_TRANSITION);
      return this._result(returnId,instruction);
    }
    if (rec.status === ReturnStatus.APPROVED) {
      if (!canTransition(rec.status, ReturnStatus.REFUNDING)) {
        throw makeError(ErrorCode.INVALID_TRANSITION, `status ${rec.status} not approved`);
      }
      const moved = await this.store.transition({
        returnId, expectedVersion: rec.version,
        expectedStatus: ReturnStatus.APPROVED, toStatus: ReturnStatus.REFUNDING,
        patch: { nextAction: 'WAIT_REFUND' },
        audit: {
          eventId: `REFUND-START-${returnId}-${rec.version}`,
          operatorId: 'SYSTEM_REFUND_ORCHESTRATOR', businessAt: this._now(),
          fromStatus: ReturnStatus.APPROVED, toStatus: ReturnStatus.REFUNDING,
          reason: 'REFUND_INSTRUCTION_STARTED', requestId: `REFUND-${returnId}`,
          evidenceRef: null,
        },
      });
      if (!instruction) {
        instruction = await this.store.saveRefundUnlocked({
          returnId, amountFen: rec.amountFen, state: ReconcileState.IDLE,
          providerRef: null, attempts: 0, tempUnacceptedCount: 0,
          updatedAt: this._now(), evidenceRef: null, manualReason: null,
          version: moved.version,
        });
      }
    } else if (rec.status === ReturnStatus.REFUNDING) {
      if (!instruction) throw makeError(ErrorCode.INVALID_TRANSITION, 'no refund instruction');
    } else {
      throw makeError(ErrorCode.INVALID_TRANSITION, `status ${rec.status} not refundable`);
    }

    return this._drive(returnId, rec.amountFen);
  }

  /** 总提交尝试上限：attempts（渠道提交次数）与 maxAttempts 取小 */
  _canSubmit(instruction) {
    return (instruction.attempts || 0) < this.maxAttempts;
  }

  async _drive(returnId, amountFen) {
    let instruction = await this.store.getRefund(returnId);
    if (!instruction) throw makeError(ErrorCode.INVALID_TRANSITION, 'no refund instruction');

    if (!Object.values(ReconcileState).includes(instruction.state) ||
        !Number.isInteger(instruction.attempts) || instruction.attempts<0 || instruction.attempts>this.maxAttempts) {
      throw makeError(ErrorCode.INVALID_TRANSITION,'invalid refund recovery record');
    }
    if (instruction.state === ReconcileState.REQUESTED) {
      const probe = await this._safeLookup(returnId);
      if (probe?.state===ProviderRefundState.SUCCESS) return this._markSuccess(returnId,probe,instruction.attempts);
      if (probe?.state!==ProviderRefundState.TEMP_UNACCEPTED) {
        const permanent=probe?.state===ProviderRefundState.PERMANENT_FAILED;
        return this._markTerminalNonSuccess(returnId,permanent?ReconcileState.PERMANENT_FAILED:ReconcileState.UNKNOWN,
          permanent?'PERMANENT_FAILED':'UNKNOWN_RESULT',probe);
      }
      const stop = await this._recordTempUnaccepted(returnId);
      if (stop) return stop;
      instruction = await this.store.getRefund(returnId);
    }
    if (instruction.state===ReconcileState.SUCCESS) {
      // 旧单边成功须与渠道核对。T1 允许 REFUNDING → REFUNDED，不允许凭本地标志直接展示。
      const probe=await this._safeLookup(returnId);
      if (probe?.state===ProviderRefundState.SUCCESS && probe.providerRef===instruction.providerRef &&
          probe.amountFen===instruction.amountFen) return this._markSuccess(returnId,probe,instruction.attempts);
      await this._moveToReconcile(returnId,instruction,'UNVERIFIED_SUCCESS',instruction.evidenceRef);
      return this._result(returnId,instruction);
    }
    if (TERMINAL_REFUND_STATES.includes(instruction.state)) {
      await this._moveToReconcile(returnId,instruction,instruction.manualReason,instruction.evidenceRef);
      return this._result(returnId, instruction);
    }

    while (this._canSubmit(instruction)) {
      const attemptNo = (instruction.attempts || 0) + 1;
      const delayIdx = (instruction.attempts || 0) - 1;
      if ((instruction.attempts || 0) >= 1 && delayIdx >= 0 && delayIdx < this.retryDelaysMs.length) {
        await this.sleeper(this.retryDelaysMs[delayIdx]);
      }

      // 每次提交前先查询，避免在已成功或已受理时重复提交
      instruction = await this.store.saveRefundUnlocked({
        ...instruction, state: ReconcileState.REQUESTED, attempts: attemptNo,
        updatedAt: this._now(), version: (instruction.version || 0) + 1,
      });

      let resp;
      try {
        resp = await this.provider.refund(returnId, amountFen);
      } catch (err) {
        resp = { state: ProviderRefundState.UNKNOWN, providerRef: null };
      }

      if (resp && resp.state === ProviderRefundState.SUCCESS) {
        return this._markSuccess(returnId, resp, attemptNo);
      }

      if (resp && resp.state === ProviderRefundState.TEMP_UNACCEPTED) {
        const stopped = await this._recordTempUnaccepted(returnId);
        if (stopped) return stopped;
        instruction = await this.store.getRefund(returnId);
        continue;
      }

      if (resp && resp.state === ProviderRefundState.PERMANENT_FAILED) {
        return this._markTerminalNonSuccess(returnId, ReconcileState.PERMANENT_FAILED, 'PERMANENT_FAILED', resp);
      }

      // UNKNOWN / 超时：先查询恢复，再决定；不把 UNKNOWN 计入临时未受理
      const probed = await this._safeLookup(returnId);
      if (probed && probed.state === ProviderRefundState.SUCCESS) {
        return this._markSuccess(returnId, probed, attemptNo);
      }
      if (probed && probed.state === ProviderRefundState.TEMP_UNACCEPTED) {
        const stopped = await this._recordTempUnaccepted(returnId);
        if (stopped) return stopped;
        if (!this._canSubmit(await this.store.getRefund(returnId))) {
          return this._markManual(returnId, 'RETRY_EXHAUSTED');
        }
        instruction = await this.store.getRefund(returnId);
        continue;
      }
      if (probed && probed.state === ProviderRefundState.PERMANENT_FAILED) {
        return this._markTerminalNonSuccess(returnId, ReconcileState.PERMANENT_FAILED, 'PERMANENT_FAILED', probed);
      }
      return this._markTerminalNonSuccess(returnId, ReconcileState.UNKNOWN, 'UNKNOWN_RESULT', probed);
    }

    const current = await this.store.getRefund(returnId);
    if (current && current.state === ReconcileState.SUCCESS) return this._result(returnId, current);
    if (current && current.state === ReconcileState.MANUAL) return this._result(returnId, current);
    return this._markManual(returnId, 'RETRY_EXHAUSTED');
  }

  async _safeLookup(returnId) {
    try {
      return await this.provider.lookup(returnId);
    } catch (err) {
      return { state: ProviderRefundState.UNKNOWN, providerRef: null };
    }
  }

  /** 累计“明确临时未受理”次数；满 maxAttempts 转人工并禁止继续提交 */
  async _recordTempUnaccepted(returnId) {
    const instruction = await this.store.getRefund(returnId);
    const count = (instruction.tempUnacceptedCount || 0) + 1;
    const saved = await this.store.saveRefundUnlocked({
      ...instruction, state: ReconcileState.TEMP_UNACCEPTED,
      tempUnacceptedCount: count,
      updatedAt: this._now(), version: (instruction.version || 0) + 1,
    });
    if (count >= this.maxAttempts) {
      return this._markManual(returnId, 'TEMP_UNACCEPTED_EXHAUSTED');
    }
    return null;
  }

  async _markSuccess(returnId, receipt, attemptNo, review) {
    const instruction = await this.store.getRefund(returnId);
    const providerRef = typeof receipt.providerRef==='string' && receipt.providerRef.trim();
    // 只有流水的精简响应必须查原单补齐实付金额，查询缺失或冲突时挂起，绝不重提。
    if (providerRef && receipt.amountFen === undefined && !review) {
      const actual = await this._safeLookup(returnId);
      if (actual?.state === ProviderRefundState.SUCCESS && actual.providerRef === providerRef) receipt = actual;
    }
    if (!providerRef || receipt.amountFen!==instruction.amountFen) {
      return this._markManual(returnId,'INVALID_RECEIPT');
    }
    const nowIso = this._now();
    const saved = {
      ...instruction, state: ReconcileState.SUCCESS,
      providerRef,
      attempts: Math.max(attemptNo, instruction.attempts || 0),
      updatedAt: nowIso, version: (instruction.version || 0) + 1,
      evidenceRef: review?.evidenceRef || `provider:${providerRef}`,
    };
    const rec = await this.store.getReturnById(returnId);
    if (!rec || rec.status !== (review ? ReturnStatus.RECONCILE : ReturnStatus.REFUNDING)) {
      throw makeError(ErrorCode.INVALID_TRANSITION);
    }
    try {
      await this.store.transition({
        refundSuccess: saved,
        returnId, expectedVersion: rec.version, expectedStatus: rec.status,
        toStatus: ReturnStatus.REFUNDED,
        patch: { providerRef: saved.providerRef, refundConfirmed: true, nextAction: 'DONE' },
        audit: {
          eventId: `REFUND-SUCCESS-${returnId}-${saved.providerRef}`,
          operatorId: review?.operatorId || 'SYSTEM_REFUND_ORCHESTRATOR', businessAt: nowIso,
          fromStatus: rec.status, toStatus: ReturnStatus.REFUNDED,
          reason: 'REFUND_CONFIRMED', requestId: `REFUND-${returnId}`,
          evidenceRef: saved.evidenceRef,
        },
      });
    } catch (err) {
      if (err.code==='RECEIPT_CONFLICT') {
        if (review) return this._result(returnId,instruction);
        return this._markManual(returnId,'RECEIPT_CONFLICT');
      }
      throw err;
    }
    return this._result(returnId, await this.store.getRefund(returnId));
  }

  async _markManual(returnId, reason) {
    const instruction = await this.store.getRefund(returnId);
    const nowIso = this._now();
    const saved = await this.store.saveRefundUnlocked({
      ...instruction, state: ReconcileState.MANUAL, manualReason: reason,
      updatedAt: nowIso, version: (instruction.version || 0) + 1,
    });
    await this._moveToReconcile(returnId, saved, reason, `manual:${reason}`);
    return this._result(returnId, saved);
  }

  async _markTerminalNonSuccess(returnId, state, reason, probed) {
    const instruction = await this.store.getRefund(returnId);
    const nowIso = this._now();
    const saved = await this.store.saveRefundUnlocked({
      ...instruction, state, manualReason: reason,
      updatedAt: nowIso, version: (instruction.version || 0) + 1,
      evidenceRef: probed && probed.providerRef ? `provider:${probed.providerRef}` : instruction.evidenceRef || null,
    });
    await this._moveToReconcile(returnId, saved, reason, saved.evidenceRef);
    return this._result(returnId, saved);
  }

  async _moveToReconcile(returnId, saved, reason, evidenceRef) {
    const rec = await this.store.getReturnById(returnId);
    if (!rec || rec.status !== ReturnStatus.REFUNDING) return;
    await this.store.transition({
      returnId, expectedVersion: rec.version, expectedStatus: ReturnStatus.REFUNDING,
      toStatus: ReturnStatus.RECONCILE,
      patch: { nextAction: 'CONTACT_SUPPORT', manualReason: reason },
      audit: {
        eventId: `REFUND-RECONCILE-${returnId}-${saved.version}`,
        operatorId: 'SYSTEM_REFUND_ORCHESTRATOR', businessAt: this._now(),
        fromStatus: ReturnStatus.REFUNDING, toStatus: ReturnStatus.RECONCILE,
        reason, requestId: `REFUND-${returnId}`, evidenceRef: evidenceRef || null,
      },
    });
  }

  async _result(returnId, instruction) {
    const rec = await this.store.getReturnById(returnId);
    const confirmed = instruction.state === ReconcileState.SUCCESS && !!instruction.providerRef &&
      rec?.status === ReturnStatus.REFUNDED && rec.providerRef === instruction.providerRef &&
      rec.amountFen === instruction.amountFen && mayShowRefundSuccess(rec.status,rec.refundConfirmed === true);
    return {
      returnId,
      state: !confirmed && instruction.state === ReconcileState.SUCCESS ? ReconcileState.UNKNOWN : instruction.state,
      providerRef: instruction.providerRef || null,
      attempts: instruction.attempts || 0,
      tempUnacceptedCount: instruction.tempUnacceptedCount || 0,
      manualReason: instruction.manualReason || null,
      mayShowSuccess: confirmed,
    };
  }
}

module.exports = { RefundOrchestrator, REFUND_DISPLAY_POLICY };
