'use strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const test=require('node:test'),assert=require('node:assert/strict');
const {recordDecision}=require('../../src/application/inspectionDecisionService');
const {RefundOrchestrator}=require('../../src/application/refundOrchestrator');
const {InMemoryRefundStore}=require('../../src/infrastructure/inMemoryRefundStore');
const {SimulatedPaymentProvider}=require('../../src/infrastructure/simulatedPaymentProvider');
const {getReturn}=require('../../src/api/returnView');
const clock=()=>new Date('2026-01-02T00:00:00Z');
test('TC8 验货与客服批准进入退款，对账挂起后不再提交',async t=>{
 const store=new InMemoryRefundStore();
 for(const id of [400,401,402,403,404])store.returnsById.set('R-'+id,{returnId:'R-'+id,buyerId:'B',version:3,amountFen:12900,status:id===401?'REVIEW':id===404?'REJECTED':'APPROVED'});
 const provider=new SimulatedPaymentProvider({clock,script:{
  'R-400':[{state:'SUCCESS',loseResponse:true}],
  'R-402':Array.from({length:3},()=>({state:'TEMP_UNACCEPTED'})),
  'R-403':[{throw:'timeout'}]
 }});
 const waits=[],engine=new RefundOrchestrator({store,provider,clock,sleeper:async ms=>waits.push(ms)});
 const run=id=>engine.handleApproved('R-'+id);
 await assert.rejects(run(404),{http:409});await assert.rejects(run(401),{http:409});
 assert.equal(provider.calls.refund,0);
 const recovered=await run(400);
 assert.equal(recovered.state,'SUCCESS');assert.equal(provider.calls.lookup,1);
 assert.equal((await store.getReturnById('R-400')).status,'REFUNDED');
 assert.equal(recovered.providerRef,store.getRefund('R-400').providerRef);
 assert.equal(provider.successCount('R-400'),1);
 await recordDecision({store,returnId:'R-401',identity:{roles:['CUSTOMER_SERVICE'],userId:'C'},body:{decision:'APPROVE',reason:'质检照片不足，重新核实',version:3},clock});
 await run(401);assert.equal(store.getRefund('R-401').amountFen,12900);
 assert.equal(provider.submittedEntries('R-401')[0].amountFen,12900);
 assert.equal((await store.getReturnById('R-401')).version,6);
 await run(402);await run(402);
 assert.deepEqual(waits,[2000,4000]);assert.equal(store.getRefund('R-402').attempts,3);
 assert.equal((await store.getReturnById('R-402')).status,'RECONCILE');
 await run(403);await run(403);
 assert.equal((await store.getReturnById('R-403')).status,'RECONCILE');
 assert.equal(store.getRefund('R-403').attempts,1);assert.equal(provider.calls.refund,6);
 for(const f of store.listRefunds()){
  assert.equal(f.amountFen,12900);
  const r=await store.getReturnById(f.returnId);assert.equal(r.returnId,f.returnId);
  const view=await getReturn({store,returnId:f.returnId,identity:{userId:'B',roles:['BUYER']}});
  assert.equal(view.body.version,r.version);assert.equal(view.body.amountFen,r.amountFen);
  assert.equal(view.body.refundConfirmed,r.status==='REFUNDED');
 }
 t.diagnostic(JSON.stringify({waits,calls:provider.calls,ids:store.listRefunds().map(f=>[f.returnId,f.state,f.attempts])}));
});
