/*
 * T11 / TC4 单元测试 — AC-08 明确临时未受理三次后转人工；未知结果与重试耗尽进入 RECONCILE。
 * 运行: node --test checks/refundOrchestrator.AC08.case.js
 * 说明: 未实际执行，需负责人运行复核。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const { RefundOrchestrator } = require(path.join(ROOT, 'src', 'application', 'refundOrchestrator.js'));
const { SimulatedPaymentProvider } = require(path.join(ROOT, 'src', 'infrastructure', 'simulatedPaymentProvider.js'));
const {
  AMOUNT_FEN, fixedClock, recordingSleeper, RefundStoreDouble,
} = require(path.join(__dirname, 'refundOrchestrator.helpers.js'));

const { ErrorCode, ReturnStatus, ReconcileState, ProviderRefundState, MAX_REFUND_ATTEMPTS, REFUND_RETRY_DELAYS_MS } = contract;
const R301 = 'R-301';
const R302 = 'R-302';

function build(returnId, script) {
  const store = new RefundStoreDouble();
  store.seedReturn({ returnId });
  const provider = new SimulatedPaymentProvider({ script: script ? { [returnId]: script } : {}, clock: fixedClock() });
  const { sleeper, waits } = recordingSleeper();
  const orch = new RefundOrchestrator({ store, provider, clock: fixedClock(), sleeper });
  return { store, provider, orch, waits };
}

/* ---------- AC-08 主场景 ---------- */

test('TC4-AC08-01 连续三次明确临时未受理后转人工，无第四次自动提交', async (t) => {
  const { store, provider, orch, waits } = build(R301, [
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.SUCCESS }, // 诱饵：若出现第四次提交则被消费
  ]);

  const res = await orch.handleApproved(R301);

  assert.equal(res.state, ReconcileState.MANUAL, '三次临时未受理后转人工');
  assert.equal(res.manualReason, 'TEMP_UNACCEPTED_EXHAUSTED');
  assert.equal(res.tempUnacceptedCount, 3);
  assert.equal(res.attempts, MAX_REFUND_ATTEMPTS);
  assert.equal(provider.calls.refund, 3, '最多三次提交，不出现第四次');
  assert.deepEqual(waits, REFUND_RETRY_DELAYS_MS, '首次后等待 2s、4s');
  assert.deepEqual(waits, [2000, 4000]);
  assert.equal(provider.successCount(R301), 0);

  const after = await store.getReturnById(R301);
  assert.equal(after.status, ReturnStatus.RECONCILE, '耗尽后进入对账');
  assert.equal(after.nextAction, 'CONTACT_SUPPORT');
  assert.equal(after.manualReason, 'TEMP_UNACCEPTED_EXHAUSTED');
  assert.equal(after.providerRef, null);
  assert.equal(contract.canTransition(ReturnStatus.REFUNDING, ReturnStatus.REFUNDED), true);

  const inst = store.getRefund(R301);
  assert.equal(inst.state, ReconcileState.MANUAL);
  assert.equal(inst.amountFen, AMOUNT_FEN);
  t.diagnostic('AC-08 manual ' + JSON.stringify({ refundCalls: provider.calls.refund, waits }));
});

test('TC4-AC08-02 MANUAL 后重放与推进时钟均不再自动提交', async () => {
  const { store, provider, orch } = build(R301, [
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.SUCCESS },
  ]);
  const first = await orch.handleApproved(R301);
  assert.equal(first.state, ReconcileState.MANUAL);

  const again = await orch.handleApproved(R301);
  const third = await orch.handleApproved(R301);

  assert.equal(again.state, ReconcileState.MANUAL);
  assert.equal(third.state, ReconcileState.MANUAL);
  assert.equal(provider.calls.refund, 3, 'MANUAL 后重放不得再提交');
  assert.equal(provider.successCount(R301), 0);
  assert.equal((await store.getReturnById(R301)).status, ReturnStatus.RECONCILE);
});

test('TC4-AC08-03 UNKNOWN 后查询得 TEMP_UNACCEPTED 计入累计，累计满三次转人工', async () => {
  const { store, provider, orch } = build(R301, [
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.UNKNOWN, lookupAfter: { state: ProviderRefundState.TEMP_UNACCEPTED } },
    { state: ProviderRefundState.SUCCESS },
  ]);
  const res = await orch.handleApproved(R301);
  assert.equal(res.state, ReconcileState.MANUAL);
  assert.equal(res.tempUnacceptedCount, 3, '未知后查询到的临时未受理计入累计');
  assert.equal(res.manualReason, 'TEMP_UNACCEPTED_EXHAUSTED');
  assert.equal(provider.calls.refund, 3, '不出现第四次提交');
  assert.equal(provider.successCount(R301), 0);
  assert.equal((await store.getReturnById(R301)).status, ReturnStatus.RECONCILE);
});

test('TC4-AC08-04 两次临时未受理后成功：按 2s/4s 等待并保存唯一流水号', async () => {
  const { store, provider, orch, waits } = build(R301, [
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.SUCCESS },
  ]);
  const res = await orch.handleApproved(R301);
  assert.equal(res.state, ReconcileState.SUCCESS);
  assert.equal(res.tempUnacceptedCount, 2);
  assert.equal(res.attempts, 3);
  assert.ok(res.providerRef);
  assert.deepEqual(waits, [2000, 4000]);
  assert.equal(provider.successCount(R301), 1);
  const after = await store.getReturnById(R301);
  assert.equal(after.status, ReturnStatus.REFUNDED);
  assert.equal(after.providerRef, res.providerRef);
  assert.equal(store.getRefund(R301).providerRef, res.providerRef);
});

/* ---------- 未知结果 / 永久失败 ---------- */

test('TC4-AC08-05 渠道未记账超时：查询得 UNKNOWN，进入 RECONCILE 且不自动发新指令', async () => {
  const { store, provider, orch } = build(R302, [{ throw: 'timeout' }]);
  const res = await orch.handleApproved(R302);

  assert.equal(res.state, ReconcileState.UNKNOWN);
  assert.equal(res.providerRef, null);
  assert.equal(res.tempUnacceptedCount, 0, 'UNKNOWN 不得计入临时未受理次数');
  assert.equal(provider.calls.refund, 1, '未查询到结果不得继续重试');
  const after = await store.getReturnById(R302);
  assert.equal(after.status, ReturnStatus.RECONCILE);
  assert.equal(after.manualReason, 'UNKNOWN_RESULT');
  assert.equal(await provider.lookup(R302).then((p) => p.state), ProviderRefundState.UNKNOWN);

  const replay = await orch.handleApproved(R302);
  assert.equal(replay.state, ReconcileState.UNKNOWN, 'RECONCILE 重放不得新发指令');
  assert.equal(provider.calls.refund, 1, '重放后提交次数不变');
});

test('TC4-AC08-06 lookup 自身异常按未知结果处理，进入 RECONCILE', async () => {
  const store = new RefundStoreDouble();
  store.seedReturn({ returnId: R302 });
  const provider = {
    calls: { refund: 0, lookup: 0 },
    async refund() { this.calls.refund += 1; const e = new Error('response lost'); e.code = 'RESPONSE_LOST'; throw e; },
    async lookup() { this.calls.lookup += 1; const e = new Error('lookup down'); e.code = 'PROVIDER_UNAVAILABLE'; throw e; },
  };
  const orch = new RefundOrchestrator({ store, provider, clock: fixedClock(), sleeper: async () => {} });

  const res = await orch.handleApproved(R302);
  assert.equal(res.state, ReconcileState.UNKNOWN);
  assert.equal(provider.calls.refund, 1, '查询失败不得自动重试提交');
  assert.equal(provider.calls.lookup >= 1, true);
  assert.equal((await store.getReturnById(R302)).status, ReturnStatus.RECONCILE);
});

test('TC4-AC08-07 永久失败进入 RECONCILE 且不自动重试，重放不再提交', async () => {
  const { store, provider, orch } = build(R302, [
    { state: ProviderRefundState.PERMANENT_FAILED },
    { state: ProviderRefundState.SUCCESS },
  ]);
  const res = await orch.handleApproved(R302);
  assert.equal(res.state, ReconcileState.PERMANENT_FAILED);
  assert.equal(res.manualReason, 'PERMANENT_FAILED');
  assert.equal(provider.calls.refund, 1);
  assert.equal((await store.getReturnById(R302)).status, ReturnStatus.RECONCILE);

  const again = await orch.handleApproved(R302);
  assert.equal(again.state, ReconcileState.PERMANENT_FAILED);
  assert.equal(provider.calls.refund, 1);
  assert.equal(provider.successCount(R302), 0);
});

test('TC4-AC08-08 重试耗尽且查询仍为 UNKNOWN 时转人工，仍无第四次提交', async () => {
  const { store, provider, orch } = build(R301, [
    { throw: 'timeout' },
    { state: ProviderRefundState.TEMP_UNACCEPTED, lookupAfter: { state: ProviderRefundState.TEMP_UNACCEPTED } },
    { state: ProviderRefundState.TEMP_UNACCEPTED, lookupAfter: { state: ProviderRefundState.TEMP_UNACCEPTED } },
    { state: ProviderRefundState.SUCCESS },
  ]);
  const res = await orch.handleApproved(R301);

  assert.ok(provider.calls.refund <= MAX_REFUND_ATTEMPTS, `提交次数 ${provider.calls.refund} 不得超过 ${MAX_REFUND_ATTEMPTS}`);
  assert.ok([ReconcileState.MANUAL, ReconcileState.UNKNOWN].includes(res.state), `unexpected ${res.state}`);
  assert.equal((await store.getReturnById(R301)).status, ReturnStatus.RECONCILE);
  assert.equal(provider.successCount(R301), 0, '诱饵成功项不得被消费');

  const replay = await orch.handleApproved(R301);
  assert.equal(provider.calls.refund <= MAX_REFUND_ATTEMPTS, true, '重放不得新增第 4 次提交');
  assert.equal(replay.state, res.state);
});

test('TC4-AC08-09 挂起后迟到成功仅对账员查原单恢复，自动重放不再发指令', async () => {
  const { store, provider, orch } = build(R302, [{ throw: 'timeout' }]);
  await orch.handleApproved(R302);
  assert.equal((await store.getReturnById(R302)).status, ReturnStatus.RECONCILE);

  provider._recordSuccess(R302, AMOUNT_FEN, 'late-ref-1');
  const replay = await orch.handleApproved(R302);
  assert.equal(replay.mayShowSuccess, false, '自动重放不得把挂起单标为成功');
  assert.equal(provider.calls.refund, 1, '挂起后不得自动提交');

  const proof = { providerRef: 'late-ref-1', amountFen: AMOUNT_FEN, evidenceRef: 'ticket-1' };
  await assert.rejects(
    orch.confirmReceipt({ userId: 'C', roles: ['CUSTOMER_SERVICE'] }, R302, proof),
    (err) => { assert.equal(err.http, ErrorCode.FORBIDDEN_ROLE.http); return true; },
  );
  const before = provider.calls.lookup;
  const confirmed = await orch.confirmReceipt({ userId: 'R', roles: ['RECONCILER'] }, R302, proof);
  assert.equal(confirmed.mayShowSuccess, true);
  assert.equal(provider.calls.lookup, before + 1, '确认前必须查原指令');
  assert.equal(provider.calls.refund, 1, '对账确认不得发新退款');

  const after = await store.getReturnById(R302);
  assert.equal(after.status, ReturnStatus.REFUNDED);
  assert.equal(after.providerRef, 'late-ref-1');
  assert.equal(after.refundConfirmed, true);
  assert.equal(provider.successCount(R302), 1);
});
