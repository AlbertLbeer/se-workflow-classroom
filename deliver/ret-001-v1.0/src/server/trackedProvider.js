'use strict';

const path = require('node:path');
const { SimulatedPaymentProvider } = require(path.join(__dirname, '..', 'infrastructure', 'simulatedPaymentProvider.js'));
const { ProviderRefundState } = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

/**
 * Thin wrapper around SimulatedPaymentProvider (leaving the original class untouched).
 * Tracks per-returnId call counts (`callsByReturn`) and adds `settleReceipt()`
 * for the `late-confirmation` demo scenario.
 */
class TrackedPaymentProvider {
  constructor(opts = {}) {
    this._inner = new SimulatedPaymentProvider(opts);
    /** returnId -> { refund: number, lookup: number } */
    this.callsByReturn = new Map();
  }

  get inner() { return this._inner; }
  get script() { return this._inner.script; }
  set script(val) { this._inner.script = val; }
  get defaultState() { return this._inner.defaultState; }
  set defaultState(val) { this._inner.defaultState = val; }
  get submitted() { return this._inner.submitted; }
  get lookupOverride() { return this._inner.lookupOverride; }
  get calls() { return this._inner.calls; }
  get seq() { return this._inner.seq; }
  set seq(val) { this._inner.seq = val; }
  get clock() { return this._inner.clock; }
  set clock(val) { this._inner.clock = val; }

  _ensureCalls(returnId) {
    let entry = this.callsByReturn.get(returnId);
    if (!entry) {
      entry = { refund: 0, lookup: 0 };
      this.callsByReturn.set(returnId, entry);
    }
    return entry;
  }

  async refund(returnId, amountFen) {
    this._ensureCalls(returnId).refund += 1;
    return this._inner.refund(returnId, amountFen);
  }

  async lookup(returnId) {
    this._ensureCalls(returnId).lookup += 1;
    return this._inner.lookup(returnId);
  }

  successCount(returnId) {
    return this._inner.successCount(returnId);
  }

  submittedEntries(returnId) {
    return this._inner.submittedEntries(returnId);
  }

  getCallsFor(returnId) {
    const entry = this.callsByReturn.get(returnId);
    return entry ? { refund: entry.refund, lookup: entry.lookup } : { refund: 0, lookup: 0 };
  }

  setScript(returnId, behaviors) {
    if (!returnId || typeof returnId !== 'string') {
      throw new TypeError('returnId is required');
    }
    if (!Array.isArray(behaviors)) {
      throw new TypeError('behaviors must be an array');
    }
    if (behaviors.length === 0) {
      delete this._inner.script[returnId];
      return;
    }
    this._inner.script[returnId] = behaviors.map((b) => ({ ...b }));
  }

  getScriptedReturnIds() {
    const out = [];
    for (const [returnId, list] of Object.entries(this._inner.script || {})) {
      if (Array.isArray(list) && list.length > 0) out.push(returnId);
    }
    return out;
  }

  clearScript(returnId) {
    delete this._inner.script[returnId];
  }

  /**
   * Append a genuine SUCCESS receipt into the simulated channel ledger so a
   * pending RECONCILE return can be verified via the formal reconciler endpoint
   * (`POST /v1/reconcile/:id/confirm`), which calls `lookup()`.
   */
  settleReceipt(returnId, amountFen, providerRef) {
    if (!returnId || typeof returnId !== 'string') {
      throw new TypeError('returnId is required');
    }
    if (typeof amountFen !== 'number' || !Number.isSafeInteger(amountFen) || amountFen < 1) {
      throw new RangeError('amountFen must be a positive safe integer');
    }
    const existing = (this._inner.submitted.get(returnId) || []).find(
      (e) => e.state === ProviderRefundState.SUCCESS
    );
    const entry = existing || this._inner._recordSuccess(returnId, amountFen, providerRef);
    return { ...entry };
  }

  snapshot() {
    const submitted = {};
    for (const [returnId, ledger] of this._inner.submitted.entries()) {
      submitted[returnId] = ledger.map((e) => ({ ...e }));
    }
    const callsByReturn = {};
    for (const [returnId, c] of this.callsByReturn.entries()) {
      callsByReturn[returnId] = { refund: c.refund, lookup: c.lookup };
    }
    const script = {};
    for (const [returnId, list] of Object.entries(this._inner.script || {})) {
      if (Array.isArray(list) && list.length > 0) script[returnId] = list.map((b) => ({ ...b }));
    }
    return {
      seq: this._inner.seq,
      calls: { refund: this._inner.calls.refund, lookup: this._inner.calls.lookup },
      defaultState: this._inner.defaultState,
      submitted,
      callsByReturn,
      script,
    };
  }

  restore(snap) {
    if (!snap || typeof snap !== 'object') return;
    if (Number.isInteger(snap.seq) && snap.seq >= 0) {
      this._inner.seq = snap.seq;
    }
    if (snap.calls && typeof snap.calls === 'object') {
      this._inner.calls = {
        refund: Number.isInteger(snap.calls.refund) ? snap.calls.refund : 0,
        lookup: Number.isInteger(snap.calls.lookup) ? snap.calls.lookup : 0,
      };
    }
    if (snap.defaultState) {
      this._inner.defaultState = snap.defaultState;
    }
    this._inner.submitted = new Map();
    if (snap.submitted && typeof snap.submitted === 'object') {
      for (const [returnId, ledger] of Object.entries(snap.submitted)) {
        if (Array.isArray(ledger)) {
          this._inner.submitted.set(returnId, ledger.map((e) => ({ ...e })));
        }
      }
    }
    this.callsByReturn = new Map();
    if (snap.callsByReturn && typeof snap.callsByReturn === 'object') {
      for (const [returnId, c] of Object.entries(snap.callsByReturn)) {
        if (c && typeof c === 'object') {
          this.callsByReturn.set(returnId, {
            refund: Number.isInteger(c.refund) ? c.refund : 0,
            lookup: Number.isInteger(c.lookup) ? c.lookup : 0,
          });
        }
      }
    }
    this._inner.script = {};
    if (snap.script && typeof snap.script === 'object') {
      for (const [returnId, list] of Object.entries(snap.script)) {
        if (Array.isArray(list) && list.length > 0) {
          this._inner.script[returnId] = list.map((b) => ({ ...b }));
        }
      }
    }
    // Never serialize/restore transient closures or lookupOverride
    this._inner.lookupOverride = new Map();
  }
}

module.exports = { TrackedPaymentProvider };
