const test=require('node:test'),assert=require('node:assert/strict');
const {RefundOrchestrator}=require('../src/application/refundOrchestrator');
const {InMemoryRefundStore}=require('../src/infrastructure/inMemoryRefundStore');
const {SimulatedPaymentProvider}=require('../src/infrastructure/simulatedPaymentProvider');
const mock=require('../src/ui/mockApi');
const make=(provider,rec={})=>{
  const store=new InMemoryRefundStore();
  store.returnsById.set('A',{returnId:'A',status:'APPROVED',amountFen:12900,version:3,...rec});
  const orch=new RefundOrchestrator({store,provider,sleeper:async()=>{}});
  return {store,orch,go:()=>orch.handleApproved('A')};
};
test('重启时先查原指令，未知时不再提交', async()=>{
  const p=new SimulatedPaymentProvider();
  const {store,go}=make(p,{status:'REFUNDING'});
  await store.saveRefund({returnId:'A',state:'REQUESTED',amountFen:12900,attempts:1});
  await go();await go();
  assert.equal(p.calls.refund,0);assert.equal(p.calls.lookup,1);
  assert.equal((await store.getReturnById('A')).status,'RECONCILE');
});
test('临时未受理后发生新超时，旧结果不能触发第三次提交',async()=>{
  const p=new SimulatedPaymentProvider({script:{A:[{state:'TEMP_UNACCEPTED'},{throw:'timeout'}]}});
  const {go}=make(p);
  assert.equal((await go()).state,'UNKNOWN');
  assert.equal(p.calls.refund,2);
});
test('成功响应缺流水或金额不符，一律挂起',async()=>{
  for(const r of [{providerRef:null},{providerRef:'X',amountFen:900}]) {
    const {go,store}=make({refund:async()=>({state:'SUCCESS',...r})});
    assert.equal((await go()).mayShowSuccess,false);
    assert.equal((await store.getReturnById('A')).status,'RECONCILE');
  }
});
test('同一渠道流水不允许绑定两张申请',async()=>{
  const {go,store}=make({refund:async()=>({state:'SUCCESS',providerRef:'X',amountFen:12900})});
  await store.saveRefund({returnId:'B',state:'SUCCESS',providerRef:'X',amountFen:12900});
  assert.equal((await go()).manualReason,'RECEIPT_CONFLICT');
  assert.equal((await store.getReturnById('A')).status,'RECONCILE');
});
test('客服无对账权限，核对金额、流水与渠道回执后由对账员确认，不补发',async()=>{
  const p=new SimulatedPaymentProvider({script:{A:[{throw:'timeout'}]}});
  const {go,store,orch}=make(p);
  await go();
  const u={userId:'finance',roles:['RECONCILER']};
  const proof={providerRef:'RC1',amountFen:12900,evidenceRef:'evidence-1'};
  await assert.rejects(orch.confirmReceipt({userId:'C',roles:['CUSTOMER_SERVICE']},'A',proof),{http:403});
  await orch.confirmReceipt(u,'A',proof);
  assert.equal((await store.getReturnById('A')).status,'RECONCILE');
  p._recordSuccess('A',12900,'RC1');
  for(const missing of [{amountFen:10},{providerRef:'bad'},{evidenceRef:''}]) {
    await orch.confirmReceipt(u,'A',{...proof,...missing});
    assert.equal((await store.getReturnById('A')).status,'RECONCILE');
  }
  await orch.confirmReceipt(u,'A',proof);
  assert.equal((await store.getReturnById('A')).status,'REFUNDED');
  assert.equal((await store.listAudits('A')).at(-1).operatorId,u.userId);
  assert.equal(p.calls.refund,1);
});
test('客服可查看争议证据，仓库队列没有争议证据和退款金额',async()=>{
  const w={id:'W',role:'WAREHOUSE'},cs={id:'C',role:'CUSTOMER_SERVICE'};
  const {items}=await mock.listInspections(w);
  assert.ok(items.length && items.every(x=>x.status==='WAIT_INSPECTION'&&!('amountFen'in x)&&!('evidenceRef'in x)));
  const result=await mock.listExceptions(cs,'INSPECTION_DISPUTE');
  assert.ok(result.items.some(x=>x.status==='REVIEW'&&x.evidenceRef));
  await assert.rejects(mock.listInspections(cs),{http:403});
});
