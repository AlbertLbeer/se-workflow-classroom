const test=require('node:test'), assert=require('node:assert/strict');
const {createReturn}=require('../src/application/returnApplicationService');
const {processEligibilityEvents}=require('../src/application/eligibilityCheckConsumer');
const {recordInspection}=require('../src/application/inspectionDecisionService');
const {makeInspectionHandler}=require('../src/api/httpInspectionDecisionHandler');
const {RefundOrchestrator}=require('../src/application/refundOrchestrator');
const {InMemoryRefundStore}=require('../src/infrastructure/inMemoryRefundStore');
const {SimulatedPaymentProvider}=require('../src/infrastructure/simulatedPaymentProvider');
const {formatFen,refundDisplayStatus}=require('../src/ui/format');
const {mayShowRefundSuccess}=require('../src/contracts/returnDomainContract');
const clock=()=>new Date('2026-01-02T00:00:00.000Z');
const warehouse={userId:'wh',roles:['WAREHOUSE']};
test('离线串联 20 次同键申请、资格、验货、模拟退款响应丢失与重复驱动、展示格式',async t=>{
  const store=new InMemoryRefundStore({seedOrderLines:[{orderLineId:'L',buyerId:'B',amountFen:12900,returnable:true,signedAt:'2026-01-01T00:00:00.000Z'}]});
  const submit=()=>createReturn({store:store.base,identity:{userId:'B',roles:['BUYER']},clock,
    headers:{'Idempotency-Key':'K'},body:{orderLineId:'L',reasonCode:'QUALITY_ISSUE'}});
  const replies=await Promise.all(Array.from({length:20},submit));
  const returnId=replies[0].body.returnId;
  assert.ok(replies.every(r=>r.status===201 && r.body.returnId===returnId));
  assert.equal(store.events.length,1);
  const eligibility=await processEligibilityEvents({store,clock});
  assert.equal(eligibility.outcomes[0].status,'WAIT_INSPECTION');
  const inspect=()=>recordInspection({identity:warehouse,returnId,clock,store,body:{eventId:'E',result:'PASS',version:2}});
  const approvals=await Promise.all([inspect(),inspect()]);
  assert.equal(approvals.filter(x=>x.body.duplicate).length,1);
  assert.equal(refundDisplayStatus(await store.getReturnById(returnId),mayShowRefundSuccess).confirmed,false);
  const provider=new SimulatedPaymentProvider({script:{[returnId]:[{state:'SUCCESS',loseResponse:true}]},clock});
  const refund=()=>new RefundOrchestrator({provider,store,clock}).handleApproved(returnId);
  const results=await Promise.all(Array.from({length:20},refund));
  const view=await store.getReturnById(returnId);
  assert.ok(results.every(x=>x.providerRef===view.providerRef&&x.state==='SUCCESS'));
  assert.equal(view.status,'REFUNDED');
  assert.equal(view.version,5);
  assert.equal(provider.calls.refund,1);
  assert.equal(provider.calls.lookup,1);
  assert.equal(provider.successCount(returnId),1);
  assert.deepEqual(provider.submittedEntries(returnId).map(x=>x.amountFen),[12900]);
  assert.equal(refundDisplayStatus(view,mayShowRefundSuccess).confirmed,true);
  assert.equal(formatFen(view.amountFen),'¥129.00');
  const states=(await store.listAudits(returnId)).map(x=>x.toStatus);
  assert.deepEqual(states,['WAIT_INSPECTION','APPROVED','REFUNDING','REFUNDED']);
  t.diagnostic(JSON.stringify({applications:20,initialEvents:store.events.length,states,refundDrives:20,channel:provider.calls,ledger:provider.submittedEntries(returnId),display:formatFen(view.amountFen)}));
});
test('T16 退款中和对账中禁止再次验货，真实 HTTP 适配层返回 409 和错误代码',async()=>{
  for(const status of ['REFUNDING','RECONCILE']){
    const store=new InMemoryRefundStore();
    store.returnsById.set('R',{returnId:'R',status,version:4});
    const post=makeInspectionHandler({store,clock});
    const response=await post({identity:warehouse,params:{id:'R'},body:{eventId:'x',result:'PASS',version:4}});
    assert.equal(response.status,409);
    assert.equal(JSON.parse(response.body).error.code,'INVALID_TRANSITION');
    assert.equal((await store.getReturnById('R')).status,status);
    assert.equal((await store.getReturnById('R')).version,4);
  }
});
test('T18 退款提示在渠道确认前不显示到账',()=>{
  for(const status of ['APPROVED','REFUNDING','RECONCILE','REFUNDED']){
    const v=refundDisplayStatus({status,refundConfirmed:false},mayShowRefundSuccess);
    assert.equal(v.confirmed,false);
    assert.doesNotMatch(v.text,/已到账|已完成|退款成功/);
  }
});
