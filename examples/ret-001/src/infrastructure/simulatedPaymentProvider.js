/*
 * 模拟支付渠道 (T5, 修订2) — 仅测试/对账演练，不发起真实资金划转。
 * refund(returnId, amountFen) / lookup(returnId) -> {state, providerRef}。
 * 脚本化行为：
 *   { state, providerRef? }                    直接返回
 *   { state:'SUCCESS', loseResponse:true }     已记账但响应丢失（lookup 可恢复）
 *   { throw:'timeout', booked:true }           已记账但超时（lookup 可恢复 SUCCESS）
 *   { throw:'timeout' }                        未记账超时（lookup 返回 UNKNOWN，不计临时未受理）
 *   { state, lookupAfter: {...} }              自定义 lookup 首次结果
 * 同一 returnId 渠道只允许一笔成功退款（唯一流水号，幂等）。
 */
'use strict';

const path = require('node:path');
const { ProviderRefundState } = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

class SimulatedPaymentProvider {
  constructor({ script = {}, defaultState = ProviderRefundState.SUCCESS, clock } = {}) {
    this.script = script;
    this.defaultState = defaultState;
    this.submitted = new Map();
    this.lookupOverride = new Map();
    this.calls = { refund: 0, lookup: 0 };
    this.seq = 0;
    this.clock = clock || (() => new Date());
  }

  _next(returnId) {
    const list = this.script[returnId];
    if (!list || list.length === 0) return null;
    return list.shift();
  }

  _recordSuccess(returnId, amountFen, supplied) {
    const ledger = this.submitted.get(returnId) || [];
    const existing = ledger.find((e) => e.state === ProviderRefundState.SUCCESS);
    if (existing) return existing;
    this.seq += 1;
    const entry = {
      seq: this.seq, state: ProviderRefundState.SUCCESS,
      providerRef: supplied || `PR-${String(this.seq).padStart(6, '0')}-${returnId}`,
      amountFen, at: this.clock().toISOString(),
    };
    ledger.push(entry);
    this.submitted.set(returnId, ledger);
    return entry;
  }

  _pushLedger(returnId, entry) {
    const ledger = this.submitted.get(returnId) || [];
    ledger.push(entry);
    this.submitted.set(returnId, ledger);
  }

  async refund(returnId, amountFen) {
    this.calls.refund += 1;
    const done = this.submitted.get(returnId)?.find(x=>x.state===ProviderRefundState.SUCCESS);
    if (done && done.amountFen !== amountFen) throw Object.assign(new Error('amount mismatch'),{code:'AMOUNT_MISMATCH'});
    if (done) return {state:done.state,providerRef:done.providerRef,amountFen:done.amountFen};
    const behavior = this._next(returnId);

    if (behavior && behavior.throw) {
      if (behavior.booked) {
        // 已记账但响应未回：lookup 可恢复 SUCCESS
        this._recordSuccess(returnId, amountFen);
      }
      if (!behavior.booked) this._pushLedger(returnId,{state:ProviderRefundState.UNKNOWN,amountFen,at:this.clock().toISOString()});
      const e = new Error('provider timeout');
      e.code = 'PROVIDER_TIMEOUT';
      throw e;
    }

    if (behavior) {
      if (behavior.lookupAfter) {
        const q = this.lookupOverride.get(returnId) || [];
        q.push(...[].concat(behavior.lookupAfter));
        this.lookupOverride.set(returnId, q);
      }
      if (behavior.state === ProviderRefundState.SUCCESS) {
        const entry = this._recordSuccess(returnId, amountFen, behavior.providerRef);
        if (behavior.loseResponse) throw Object.assign(new Error('response lost'), { code: 'RESPONSE_LOST' });
        return { state: ProviderRefundState.SUCCESS, providerRef: entry.providerRef, amountFen:entry.amountFen };
      }
      this.seq += 1;
      this._pushLedger(returnId, {
        seq: this.seq, state: behavior.state, providerRef: behavior.providerRef || null,
        amountFen, at: this.clock().toISOString(),
      });
      return { state: behavior.state, providerRef: behavior.providerRef || null };
    }

    if (this.defaultState === ProviderRefundState.SUCCESS) {
      const entry = this._recordSuccess(returnId, amountFen);
      return { state: ProviderRefundState.SUCCESS, providerRef: entry.providerRef, amountFen:entry.amountFen };
    }
    return { state: this.defaultState, providerRef: null };
  }

  async lookup(returnId) {
    this.calls.lookup += 1;
    const q = this.lookupOverride.get(returnId);
    if (q && q.length > 0) return q.shift();
    const ledger = this.submitted.get(returnId) || [];
    const success = ledger.find((e) => e.state === ProviderRefundState.SUCCESS);
    if (success) return { state: ProviderRefundState.SUCCESS, providerRef: success.providerRef, amountFen:success.amountFen };
    const latest = ledger.at(-1);
    return { state: latest?.state ?? ProviderRefundState.UNKNOWN, providerRef: latest?.providerRef ?? null };
  }

  successCount(returnId) {
    const ledger = this.submitted.get(returnId) || [];
    return ledger.filter((e) => e.state === ProviderRefundState.SUCCESS).length;
  }

  submittedEntries(returnId) {
    return (this.submitted.get(returnId) || []).map((e) => ({ ...e }));
  }
}

module.exports = { SimulatedPaymentProvider };
