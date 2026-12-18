/*
 * T5 / M4 退款指令与对账 — 用例 (AC-07、AC-08, 修订2)
 * 运行: node --test checks/refundOrchestrator.TC4.case.js
 * 隔离: 内存存储 + 模拟渠道 + 可控时钟 + 注入 sleeper。
 * 注意: 尚未实测，需负责人执行后复核，不构成放行证据。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const { RefundOrchestrator } = require(path.join(ROOT, 'src', 'application', 'refundOrchestrator.js'));
const { InMemoryRefundStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryRefundStore.js'));
const { SimulatedPaymentProvider } = require(path.join(ROOT, 'src', 'infrastructure', 'simulatedPaymentProvider.js'));

const { ReturnStatus, ReconcileState, ProviderRefundState, ErrorCode } = contract;

const RETURN_ID = 'RET-900';
const AMOUNT = 12900;
const NOW = '2025-03-01T00:00:00.000Z';
const CLOCK = () => new Date(NOW);
const NO_WAIT = async () => {};

function seedApproved(store, overrides) {
  const rec = Object.assign({
    returnId: RETURN_ID, orderLineId: 'OL-900', buyerId: 'buyer-1',
    amountFen: AMOUNT, signedAt: '2025-02-01T00:00:00.000Z',
    submittedAt: '2025-02-10T00:00:00.000Z',
    status: ReturnStatus.APPROVED, version: 4, policyVersion: 'POL-1.0',
    updatedAt: '2025-02-20T00:00:00.000Z',
  }, overrides || {});
  store.base.returnsById.set(rec.returnId, rec);
  return {...rec}; // 保留调用前快照，避免被存储的原地更新覆盖
}

/* ---------------- AC-07 ---------------- */

test('AC-07 首次成功但响应丢失：lookup 恢复成功，渠道一笔退款且流水号唯一', async (t) => {
  const store = new InMemoryRefundStore();
  const rec = seedApproved(store);
  const provider = new SimulatedPaymentProvider({
    script: { [RETURN_ID]: [{ state: ProviderRefundState.SUCCESS, loseResponse: true }] },
  });
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  const res = await orch.handleApproved(RETURN_ID);

  assert.equal(res.state, ReconcileState.SUCCESS);
  assert.ok(res.providerRef, '成功后必须保存唯一渠道流水号');
  assert.equal(provider.successCount(RETURN_ID), 1, '渠道只能有一笔退款');
  assert.equal(provider.calls.refund, 1, '已成功不应再次提交 refund');
  assert.ok(provider.calls.lookup >= 1, '结果不明时必须先查询');

  const after = await store.getReturnById(RETURN_ID);
  assert.equal(after.status, ReturnStatus.REFUNDED);
  assert.equal(after.providerRef, res.providerRef);
  assert.equal(after.refundConfirmed, true);
  assert.equal(contract.mayShowRefundSuccess(after.status, after.refundConfirmed), true);
  assert.equal(after.version, rec.version + 2);
  t.diagnostic('AC-07 recovered ' + JSON.stringify({ providerRef: res.providerRef, refundCalls: provider.calls.refund }));
});

test('AC-07 渠道已记账但超时：lookup 恢复成功且不再提交', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider({
    script: { [RETURN_ID]: [{ throw: 'timeout', booked: true }] },
  });
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  const res = await orch.handleApproved(RETURN_ID);
  assert.equal(res.state, ReconcileState.SUCCESS);
  assert.equal(provider.calls.refund, 1);
  assert.equal(provider.successCount(RETURN_ID), 1);
});

/* ---------------- AC-08 ---------------- */

test('AC-08 连续三次明确临时未受理后转人工，不出现第四次自动提交', async (t) => {
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider({
    script: {
      [RETURN_ID]: [
        { state: ProviderRefundState.TEMP_UNACCEPTED },
        { state: ProviderRefundState.TEMP_UNACCEPTED },
        { state: ProviderRefundState.TEMP_UNACCEPTED },
        { state: ProviderRefundState.SUCCESS },
      ],
    },
  });
  const waits = [];
  const orch = new RefundOrchestrator({
    store, provider, clock: CLOCK,
    sleeper: async (ms) => { waits.push(ms); },
  });

  const res = await orch.handleApproved(RETURN_ID);

  assert.equal(res.state, ReconcileState.MANUAL, '三次临时未受理后转人工');
  assert.equal(res.manualReason, 'TEMP_UNACCEPTED_EXHAUSTED');
  assert.equal(res.tempUnacceptedCount, 3);
  assert.equal(provider.calls.refund, 3, '最多三次提交');
  assert.deepEqual(waits, [2000, 4000], '首次后等待 2s、4s');
  assert.equal(provider.successCount(RETURN_ID), 0);

  const after = await store.getReturnById(RETURN_ID);
  assert.equal(after.status, ReturnStatus.RECONCILE);
  assert.equal(after.nextAction, 'CONTACT_SUPPORT');

  const again = await orch.handleApproved(RETURN_ID);
  assert.equal(again.state, ReconcileState.MANUAL);
  assert.equal(provider.calls.refund, 3, 'MANUAL 后重放不得再提交');
  t.diagnostic('AC-08 manual ' + JSON.stringify({ refundCalls: provider.calls.refund, waits }));
});

test('AC-08 UNKNOWN 后查询得 TEMP_UNACCEPTED 计入累计，不出现第四次提交', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider({
    script: {
      [RETURN_ID]: [
        { state: ProviderRefundState.TEMP_UNACCEPTED },
        { state: ProviderRefundState.TEMP_UNACCEPTED },
        { state: ProviderRefundState.UNKNOWN, lookupAfter: { state: ProviderRefundState.TEMP_UNACCEPTED } },
        { state: ProviderRefundState.SUCCESS },
      ],
    },
  });
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  const res = await orch.handleApproved(RETURN_ID);
  assert.equal(res.state, ReconcileState.MANUAL);
  assert.equal(res.tempUnacceptedCount, 3);
  assert.equal(provider.calls.refund, 3);
  assert.equal(provider.successCount(RETURN_ID), 0);
  const after = await store.getReturnById(RETURN_ID);
  assert.equal(after.status, ReturnStatus.RECONCILE);
});

/* ---------------- 永久失败 / 未知结果 ---------------- */

test('永久失败进入 RECONCILE 且不自动重试，重放不再提交', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider({
    script: { [RETURN_ID]: [{ state: ProviderRefundState.PERMANENT_FAILED }, { state: ProviderRefundState.SUCCESS }] },
  });
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  const res = await orch.handleApproved(RETURN_ID);
  assert.equal(res.state, ReconcileState.PERMANENT_FAILED);
  assert.equal(res.manualReason, 'PERMANENT_FAILED');
  assert.equal(provider.calls.refund, 1);
  const after = await store.getReturnById(RETURN_ID);
  assert.equal(after.status, ReturnStatus.RECONCILE);

  const again = await orch.handleApproved(RETURN_ID);
  assert.equal(again.state, ReconcileState.PERMANENT_FAILED);
  assert.equal(provider.calls.refund, 1);
});

test('渠道未记账超时：查询得 UNKNOWN，进入 RECONCILE 且不计临时未受理', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider({
    script: { [RETURN_ID]: [{ throw: 'timeout' }] },
  });
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  const res = await orch.handleApproved(RETURN_ID);
  assert.equal(res.state, ReconcileState.UNKNOWN);
  assert.equal(res.providerRef, null);
  assert.equal(res.tempUnacceptedCount, 0, 'UNKNOWN 不得计入临时未受理次数');
  assert.equal(provider.calls.refund, 1, '未查询到结果不得继续重试');
  const after = await store.getReturnById(RETURN_ID);
  assert.equal(after.status, ReturnStatus.RECONCILE);
  const probe = await provider.lookup(RETURN_ID);
  assert.equal(probe.state, ProviderRefundState.UNKNOWN);
});

/* ---------------- 幂等与并发 ---------------- */

test('同一 returnId 重复驱动只产生一笔退款与唯一流水号', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider();
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  const first = await orch.handleApproved(RETURN_ID);
  const second = await orch.handleApproved(RETURN_ID);

  assert.equal(first.state, ReconcileState.SUCCESS);
  assert.equal(second.providerRef, first.providerRef);
  assert.equal(provider.successCount(RETURN_ID), 1);
  assert.equal(provider.calls.refund, 1);
});

test('并发驱动同一 returnId 只提交一次并产生唯一流水号', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider();
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  const [a, b] = await Promise.all([
    orch.handleApproved(RETURN_ID),
    orch.handleApproved(RETURN_ID),
  ]);
  assert.equal(a.state, ReconcileState.SUCCESS);
  assert.equal(b.state, ReconcileState.SUCCESS);
  assert.equal(a.providerRef, b.providerRef);
  assert.equal(provider.calls.refund, 1);
  assert.equal(provider.successCount(RETURN_ID), 1);
  assert.equal(store.getRefund(RETURN_ID).providerRef, a.providerRef);
});

test('外部直接 saveRefund 并发时仍只锁定唯一流水号', async () => {
  const store = new InMemoryRefundStore();
  const [x, y] = await Promise.all([
    store.saveRefund({ returnId: RETURN_ID, amountFen: AMOUNT, state: ReconcileState.SUCCESS, providerRef: 'PR-A', attempts: 1, updatedAt: NOW }),
    store.saveRefund({ returnId: RETURN_ID, amountFen: AMOUNT, state: ReconcileState.SUCCESS, providerRef: 'PR-B', attempts: 1, updatedAt: NOW }),
  ]);
  assert.equal(x.providerRef, y.providerRef, '并发写入只能保留一个流水号');
  assert.equal(store.getRefund(RETURN_ID).providerRef, x.providerRef);
});

/* ---------------- 只消费已批准退货 ---------------- */

test('非 APPROVED 退货不可发起退款，返回 409 INVALID_TRANSITION', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store, { status: ReturnStatus.REVIEW, version: 3 });
  const provider = new SimulatedPaymentProvider();
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  await assert.rejects(() => orch.handleApproved(RETURN_ID), (err) => {
    assert.equal(err.code, ErrorCode.INVALID_TRANSITION.code);
    return true;
  });
  assert.equal(provider.calls.refund, 0);
});

test('REFUNDING 缺少退款指令时拒绝续跑', async () => {
  const store = new InMemoryRefundStore();
  seedApproved(store, { status: ReturnStatus.REFUNDING, version: 5 });
  const provider = new SimulatedPaymentProvider();
  const orch = new RefundOrchestrator({ store, provider, clock: CLOCK, sleeper: NO_WAIT });

  await assert.rejects(() => orch.handleApproved(RETURN_ID), (err) => {
    assert.equal(err.code, ErrorCode.INVALID_TRANSITION.code);
    return true;
  });
  assert.equal(provider.calls.refund, 0);
});

test('退款确认前不得显示到账成功', async () => {
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.REFUNDING, false), false);
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.RECONCILE, false), false);
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.REFUNDED, false), false);
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.REFUNDED, true), true);
});

for (const manual of [true,false]) {
  test('退款提交失败保持一致，恢复后仅查单 ' + (manual?'对账确认':'自动退款'),async ()=>{
    const store = new InMemoryRefundStore();
    seedApproved(store);
    const provider = new SimulatedPaymentProvider({script:{[RETURN_ID]:[manual?{throw:'timeout'}:{state:'SUCCESS'}]}});
    const orch = new RefundOrchestrator({store,provider,clock:CLOCK,sleeper:NO_WAIT});
    const run = () => orch.handleApproved(RETURN_ID);
    if (manual) {
      await run();
      provider._recordSuccess(RETURN_ID,AMOUNT,'receipt1');
    }
    const confirm = () => orch.confirmReceipt({userId:'R',roles:['RECONCILER']},RETURN_ID,
      {amountFen:AMOUNT,providerRef:'receipt1',evidenceRef:'ref'});
    const attempt = manual ? confirm : run;
    const transition = store.transition.bind(store);
    store.transition = async opts => {
      if (opts.toStatus==='REFUNDED') throw Error('write failure');
      return transition(opts);
    };
    await assert.rejects(attempt,/write failure/);
    store.transition = transition;
    assert.notEqual(store.getRefund(RETURN_ID).state,'SUCCESS');
    assert.equal((await store.getReturnById(RETURN_ID)).status,manual?'RECONCILE':'REFUNDING');
    if (manual) assert.equal((await run()).mayShowSuccess,false);
    assert.equal((await attempt()).mayShowSuccess,true);
    assert.equal((await run()).mayShowSuccess,true);
    assert.equal((await store.getReturnById(RETURN_ID)).status,'REFUNDED');
    assert.equal(store.getRefund(RETURN_ID).state,'SUCCESS');
    assert.equal((await store.listAudits(RETURN_ID)).filter(a=>a.reason==='REFUND_CONFIRMED').length,1);
    assert.equal(provider.calls.refund,1);
  });
}
test('旧数据单边成功且申请仍待对账时不报成功',async ()=>{
  const store = new InMemoryRefundStore();
  seedApproved(store,{status:'RECONCILE'});
  await store.saveRefund({returnId:RETURN_ID,state:'SUCCESS',amountFen:AMOUNT,providerRef:'receipt1'});
  const orch=new RefundOrchestrator({store,provider:new SimulatedPaymentProvider()});
  assert.equal((await orch.handleApproved(RETURN_ID)).mayShowSuccess,false);
});

test('成功审计写入失败时不发布确认，重试通过查单恢复',async ()=>{
  const store = new InMemoryRefundStore();
  seedApproved(store);
  const provider = new SimulatedPaymentProvider({script:{[RETURN_ID]:[{state:'SUCCESS'}]}});
  const orch = new RefundOrchestrator({store,provider,clock:CLOCK,sleeper:NO_WAIT});
  const write = store._pushAudit.bind(store);
  store._pushAudit = (id,audit,...args) => {
    if (audit.reason==='REFUND_CONFIRMED') throw Error('audit failure');
    return write(id,audit,...args);
  };
  await assert.rejects(orch.handleApproved(RETURN_ID),/audit failure/);
  assert.equal((await store.getReturnById(RETURN_ID)).status,'REFUNDING');
  assert.notEqual(store.getRefund(RETURN_ID).state,'SUCCESS');
  store._pushAudit = write;
  assert.equal((await orch.handleApproved(RETURN_ID)).mayShowSuccess,true);
  assert.equal(provider.calls.refund,1);
  assert.equal((await store.listAudits(RETURN_ID)).filter(a=>a.reason==='REFUND_CONFIRMED').length,1);
});

test('缺金额且查单也无可核实金额时必须挂起，不得重复提交',async()=>{
  const store=new InMemoryRefundStore();seedApproved(store);
  let submits=0;
  const response={state:'SUCCESS',providerRef:'unverified'};
  const provider={refund:async()=>{submits++;return response},lookup:async()=>response};
  const orch=new RefundOrchestrator({store,provider,clock:CLOCK,sleeper:NO_WAIT});
  assert.equal((await orch.handleApproved(RETURN_ID)).mayShowSuccess,false);
  assert.equal((await store.getReturnById(RETURN_ID)).status,'RECONCILE');
  assert.equal((await orch.handleApproved(RETURN_ID)).mayShowSuccess,false);
  assert.equal(submits,1);
});

test('挂起后渠道迟到成功仅由对账员查原单恢复，自动重放不再发指令',async()=>{
  const store=new InMemoryRefundStore();seedApproved(store);
  const provider=new SimulatedPaymentProvider({script:{[RETURN_ID]:[{throw:'timeout'}]}});
  const orch=new RefundOrchestrator({store,provider,clock:CLOCK,sleeper:NO_WAIT});
  await orch.handleApproved(RETURN_ID);
  provider._recordSuccess(RETURN_ID,AMOUNT,'rc');
  assert.equal((await orch.handleApproved(RETURN_ID)).mayShowSuccess,false);
  const proof={providerRef:'rc',amountFen:AMOUNT,evidenceRef:'ticket'};
  await assert.rejects(orch.confirmReceipt({userId:'C',roles:['CUSTOMER_SERVICE']},RETURN_ID,proof),{http:403});
  const old=provider.calls.lookup;
  assert.equal((await orch.confirmReceipt({userId:'R',roles:['RECONCILER']},RETURN_ID,proof)).mayShowSuccess,true);
  assert.equal(provider.calls.lookup,old+1);
  assert.equal(provider.calls.refund,1);
});

test('REFUNDING 旧成功指令仅在渠道金额流水一致时恢复，未核实则挂起',async()=>{
 for(const valid of [false,true]){
  const store=new InMemoryRefundStore();seedApproved(store,{status:'REFUNDING'});
  await store.saveRefund({returnId:RETURN_ID,state:'SUCCESS',amountFen:AMOUNT,providerRef:'p',attempts:1});
  const provider=new SimulatedPaymentProvider();if(valid)provider._recordSuccess(RETURN_ID,AMOUNT,'p');
  const orch=new RefundOrchestrator({store,provider,clock:CLOCK,sleeper:NO_WAIT});
  assert.equal((await orch.handleApproved(RETURN_ID)).mayShowSuccess,valid);
  assert.equal((await store.getReturnById(RETURN_ID)).status,valid?'REFUNDED':'RECONCILE');
  assert.equal(provider.calls.refund,0);
 }
});
test('人工确认遇到占用流水保持原指令和挂起状态',async()=>{
 const store=new InMemoryRefundStore();seedApproved(store,{status:'RECONCILE'});
 await store.saveRefund({returnId:'other',state:'SUCCESS',amountFen:AMOUNT,providerRef:'taken',attempts:1});
 await store.saveRefund({returnId:RETURN_ID,state:'UNKNOWN',amountFen:AMOUNT,attempts:1});
 const provider=new SimulatedPaymentProvider();provider._recordSuccess(RETURN_ID,AMOUNT,'taken');
 const orch=new RefundOrchestrator({store,provider,clock:CLOCK,sleeper:NO_WAIT});
 const reply=await orch.confirmReceipt({userId:'R',roles:['RECONCILER']},RETURN_ID,{amountFen:AMOUNT,providerRef:'taken',evidenceRef:'proof'});
 assert.equal(reply.mayShowSuccess,false);
 assert.equal(store.getRefund(RETURN_ID).state,'UNKNOWN');
 assert.equal((await store.getReturnById(RETURN_ID)).status,'RECONCILE');
});
