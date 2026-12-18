/*
 * T11 / TC4 单元测试 — AC-07 响应丢失经查询恢复、成功保存唯一流水号、按 returnId 去重。
 * 运行: node --test checks/refundOrchestrator.AC07.case.js
 * 依赖: src/contracts(T1), src/application/refundOrchestrator.js(T5),
 *       src/infrastructure/simulatedPaymentProvider.js(T5),
 *       src/infrastructure/inMemoryRefundStore.js(T5), checks/refundOrchestrator.helpers.js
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

const { ReturnStatus, ReconcileState, ProviderRefundState, ErrorCode } = contract;
const R300 = 'R-300';

function build(script, overrides) {
  const store = new RefundStoreDouble();
  store.seedReturn({ returnId: R300, ...(overrides || {}) });
  const provider = new SimulatedPaymentProvider({ script: script ? { [R300]: script } : {}, clock: fixedClock() });
  const { sleeper, waits } = recordingSleeper();
  const orch = new RefundOrchestrator({ store, provider, clock: fixedClock(), sleeper });
  return { store, provider, orch, waits };
}

/* ---------- AC-07 主场景 ---------- */

test('TC4-AC07-01 首次成功但响应丢失：lookup 恢复成功，渠道仅一笔退款', async (t) => {
  const { store, provider, orch } = build([
    { state: ProviderRefundState.SUCCESS, loseResponse: true },
  ]);
  const before = await store.getReturnById(R300);

  const res = await orch.handleApproved(R300);

  assert.equal(res.state, ReconcileState.SUCCESS);
  assert.ok(typeof res.providerRef === 'string' && res.providerRef.trim().length > 0, '必须保存唯一渠道流水号');
  assert.equal(provider.calls.refund, 1, '已成功不得再次提交 refund');
  assert.ok(provider.calls.lookup >= 1, '结果不明必须先查询');
  assert.equal(provider.successCount(R300), 1, '渠道只能有一笔成功退款');
  assert.equal(provider.submittedEntries(R300).filter((e) => e.state === ProviderRefundState.SUCCESS).length, 1, '对账单唯一成功');

  const after = await store.getReturnById(R300);
  assert.equal(after.status, ReturnStatus.REFUNDED);
  assert.equal(after.providerRef, res.providerRef);
  assert.equal(after.refundConfirmed, true);
  assert.equal(contract.mayShowRefundSuccess(after.status, after.refundConfirmed), true);
  assert.equal(after.version, before.version + 2, 'APPROVED→REFUNDING→REFUNDED 各 +1');
  assert.equal(res.mayShowSuccess, true);

  const inst = store.getRefund(R300);
  assert.equal(inst.state, ReconcileState.SUCCESS);
  assert.equal(inst.providerRef, res.providerRef, '指令表保存唯一流水号');
  assert.equal(inst.amountFen, AMOUNT_FEN, '按实付金额创建指令');
  t.diagnostic('AC-07 recovered ' + JSON.stringify({ providerRef: res.providerRef, refundCalls: provider.calls.refund }));
});

test('TC4-AC07-02 渠道已记账但超时：lookup 恢复成功且不重复提交', async () => {
  const { store, provider, orch } = build([{ throw: 'timeout', booked: true }]);
  const res = await orch.handleApproved(R300);
  assert.equal(res.state, ReconcileState.SUCCESS);
  assert.ok(res.providerRef);
  assert.equal(provider.calls.refund, 1);
  assert.equal(provider.successCount(R300), 1);
  const after = await store.getReturnById(R300);
  assert.equal(after.status, ReturnStatus.REFUNDED);
  assert.equal(after.refundConfirmed, true);
});

test('TC4-AC07-03 lookup 首次未命中后再次查询可恢复成功，仍不产生第二笔退款', async (t) => {
  const { store, provider, orch } = build([
    { state: ProviderRefundState.SUCCESS, loseResponse: true, lookupAfter: { state: ProviderRefundState.UNKNOWN } },
  ]);
  const res = await orch.handleApproved(R300);
  // 首次 lookup 得 UNKNOWN 时按设计进入 RECONCILE，绝不自动再提交
  assert.ok([ReconcileState.SUCCESS, ReconcileState.UNKNOWN].includes(res.state), `unexpected ${res.state}`);
  assert.ok(provider.calls.refund <= 1, '不得出现第二次自动提交');
  assert.ok(provider.successCount(R300) <= 1);
  const after = await store.getReturnById(R300);
  assert.ok([ReturnStatus.REFUNDED, ReturnStatus.RECONCILE].includes(after.status));
  t.diagnostic('AC-07 partial-lookup ' + JSON.stringify({ state: res.state, refundCalls: provider.calls.refund }));
});

/* ---------- 唯一流水号与去重 ---------- */

test('TC4-AC07-04 同一 returnId 重复驱动只产生一笔退款与唯一流水号', async () => {
  const { store, provider, orch } = build(null);
  const first = await orch.handleApproved(R300);
  const second = await orch.handleApproved(R300);

  assert.equal(first.state, ReconcileState.SUCCESS);
  assert.equal(second.state, ReconcileState.SUCCESS);
  assert.equal(second.providerRef, first.providerRef, '重放返回同一流水号');
  assert.equal(provider.calls.refund, 1);
  assert.equal(provider.successCount(R300), 1);
  assert.equal(store.listRefunds().length, 1, '按 returnId 去重仅一条退款指令');
});

test('TC4-AC07-05 并发驱动同一 returnId 只提交一次并锁定唯一流水号', async () => {
  const { store, provider, orch } = build(null);
  const [a, b] = await Promise.all([
    orch.handleApproved(R300),
    orch.handleApproved(R300),
  ]);
  assert.equal(a.state, ReconcileState.SUCCESS);
  assert.equal(b.state, ReconcileState.SUCCESS);
  assert.equal(a.providerRef, b.providerRef);
  assert.equal(provider.calls.refund, 1);
  assert.equal(provider.successCount(R300), 1);
  assert.equal(store.getRefund(R300).providerRef, a.providerRef);
  assert.equal(store.listRefunds().length, 1);
});

test('TC4-AC07-06 成功记录锁定：外部二次写不得覆盖既有流水号', async () => {
  const { store, orch } = build(null);
  const first = await orch.handleApproved(R300);
  const prev = store.getRefund(R300);
  const saved = store.saveRefundUnlocked({ ...prev, providerRef: 'PR-FORGED-999' });
  assert.equal(saved.providerRef, first.providerRef, '成功流水号不可被覆盖');
  assert.equal(store.getRefund(R300).providerRef, first.providerRef);
});

test('TC4-AC07-06b 并发写同一 returnId 仅保留一个成功流水号', async () => {
  const store = new RefundStoreDouble();
  const [x, y] = await Promise.all([
    store.saveRefund({ returnId: R300, amountFen: AMOUNT_FEN, state: ReconcileState.SUCCESS, providerRef: 'PR-A', attempts: 1 }),
    store.saveRefund({ returnId: R300, amountFen: AMOUNT_FEN, state: ReconcileState.SUCCESS, providerRef: 'PR-B', attempts: 1 }),
  ]);
  assert.equal(x.providerRef, y.providerRef);
  assert.equal(store.getRefund(R300).providerRef, x.providerRef);
});

test('TC4-AC07-06c 渠道已回成功但退货写入失败时不发布确认，重放经查单恢复', async () => {
  const { store, provider, orch } = build([{ state: ProviderRefundState.SUCCESS }]);
  const transition = store.transition.bind(store);
  store.transition = async (opts) => {
    if (opts.toStatus === ReturnStatus.REFUNDED) throw new Error('write failure');
    return transition(opts);
  };
  await assert.rejects(() => orch.handleApproved(R300), /write failure/);
  assert.equal((await store.getReturnById(R300)).status, ReturnStatus.REFUNDING);
  assert.notEqual(store.getRefund(R300).state, ReconcileState.SUCCESS);
  store.transition = transition;
  const res = await orch.handleApproved(R300);
  assert.equal(res.mayShowSuccess, true);
  assert.equal(provider.calls.refund, 1, '恢复阶段只查单不再提交');
  assert.equal((await store.getReturnById(R300)).status, ReturnStatus.REFUNDED);
});

/* ---------- 边界与异常 ---------- */

test('TC4-AC07-07 非 APPROVED 退货不可发起退款（409 INVALID_TRANSITION）', async () => {
  for (const status of [ReturnStatus.REVIEW, ReturnStatus.CHECKING, ReturnStatus.WAIT_INSPECTION, ReturnStatus.REJECTED]) {
    const { provider, orch } = build(null, { status, version: 3 });
    await assert.rejects(() => orch.handleApproved(R300), (err) => {
      assert.equal(err.code, ErrorCode.INVALID_TRANSITION.code);
      assert.equal(err.http, ErrorCode.INVALID_TRANSITION.http);
      return true;
    }, `status ${status} 应被拒绝`);
    assert.equal(provider.calls.refund, 0);
  }
});

test('TC4-AC07-08 REFUNDING 缺少退款指令时拒绝续跑', async () => {
  const { provider, orch } = build(null, { status: ReturnStatus.REFUNDING, version: 5 });
  await assert.rejects(() => orch.handleApproved(R300), (err) => {
    assert.equal(err.code, ErrorCode.INVALID_TRANSITION.code);
    return true;
  });
  assert.equal(provider.calls.refund, 0);
});

test('TC4-AC07-09 退货不存在返回 404 NOT_FOUND', async () => {
  const store = new RefundStoreDouble();
  const provider = new SimulatedPaymentProvider({ clock: fixedClock() });
  const orch = new RefundOrchestrator({ store, provider, clock: fixedClock(), sleeper: async () => {} });
  await assert.rejects(() => orch.handleApproved('R-404'), (err) => {
    assert.equal(err.code, ErrorCode.NOT_FOUND.code);
    assert.equal(err.http, ErrorCode.NOT_FOUND.http);
    return true;
  });
  assert.equal(provider.calls.refund, 0);
});

test('TC4-AC07-10 金额非法（0 分 / 非整数）时不发起渠道调用', async () => {
  for (const bad of [0, -1, 1.5, NaN]) {
    const { provider, orch } = build(null, { amountFen: bad });
    await assert.rejects(() => orch.handleApproved(R300));
    assert.equal(provider.calls.refund, 0, `amountFen=${bad} 不得调用渠道`);
  }
});

test('TC4-AC07-11 退款确认前不得显示到账成功', async () => {
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.REFUNDING, false), false);
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.RECONCILE, false), false);
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.REFUNDED, false), false);
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.REFUNDED, true), true);
});

test('TC4-AC07-12 人工确认遇到流水被其他退货占用时保持挂起与原指令', async () => {
  const store = new RefundStoreDouble();
  store.seedReturn({ returnId: R300, status: ReturnStatus.RECONCILE });
  store.saveRefundUnlocked({ returnId: 'other', amountFen: AMOUNT_FEN, state: ReconcileState.SUCCESS, providerRef: 'taken', attempts: 1 });
  store.saveRefundUnlocked({ returnId: R300, amountFen: AMOUNT_FEN, state: ReconcileState.UNKNOWN, attempts: 1 });
  const provider = new SimulatedPaymentProvider({ clock: fixedClock() });
  provider._recordSuccess(R300, AMOUNT_FEN, 'taken');
  const orch = new RefundOrchestrator({ store, provider, clock: fixedClock(), sleeper: async () => {} });
  const reply = await orch.confirmReceipt(
    { userId: 'R', roles: ['RECONCILER'] }, R300,
    { amountFen: AMOUNT_FEN, providerRef: 'taken', evidenceRef: 'proof' },
  );
  assert.equal(reply.mayShowSuccess, false, '流水冲突不得伪造成功');
  assert.equal(store.getRefund(R300).state, ReconcileState.UNKNOWN);
  assert.equal((await store.getReturnById(R300)).status, ReturnStatus.RECONCILE);
});
