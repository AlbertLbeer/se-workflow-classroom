import test from 'node:test';
import assert from 'node:assert/strict';
import api from '../../src/ui/mockApi.js';
import C from '../../src/contracts/returnDomainContract.js';
import {session} from '../../verify/session.cjs';
import {InMemoryRefundStore} from '../../src/infrastructure/inMemoryRefundStore.js';
import {makeCreateReturnHandler} from '../../src/api/httpReturnApplicationHandler.js';
import {makeInspectionHandler,makeDecisionHandler} from '../../src/api/httpInspectionDecisionHandler.js';
import eligibility from '../../src/return_eligibility_evaluator.js';
test('T23 契约交接，校验金额、顺序、视图、角色、异常入参和未声明字段',async t=>{
 const {report:r}=await session();
 const {before,after,audits,disputeAudits,ledger}=r;
 assert.equal(before.status,'APPROVED');assert.equal(before.refundConfirmed,false);
 assert.equal(after.status,'REFUNDED');assert.equal(after.refundConfirmed,true);
 assert.equal(before.version,3);assert.equal(after.version,5);
 for(const view of [before,after]){
  assert.equal(view.amountFen,12900);assert.ok(Number.isInteger(view.amountFen));
  for(const key of Object.keys(C.ReturnQueryViewSchema)) assert.ok(Object.hasOwn(view,key));
  assert.equal(typeof view.refundConfirmed,'boolean');assert.ok(C.RETURN_STATUS_VALUES.includes(view.status));
  assert.equal(typeof view.nextAction,'string');assert.equal(new Date(view.updatedAt).toISOString(),view.updatedAt);
 }
 assert.equal(ledger.length,1);assert.equal(ledger[0].amountFen,after.amountFen);
 for(const rows of [audits,disputeAudits]){
  assert.ok(rows.length);let last='CHECKING';
  for(const a of rows){
   assert.equal(a.returnId,rows[0].returnId);assert.equal(a.fromStatus,last);
   assert.ok(C.canTransition(a.fromStatus,a.toStatus));
   assert.ok(a.requestId&&a.operatorId&&a.reason&&a.businessAt);
   last=a.toStatus;
  }
 }
 assert.equal(audits[0].returnId,r.id);
 assert.equal(disputeAudits.at(-1).operatorId,'C');
 assert.equal(disputeAudits.at(-1).toStatus,'APPROVED');
 // session.view 是 T1 getOwnReturn 买家专用视图。另经 T6 的角色 API 验证客服及仓库。
 const cs={id:'C',role:'CUSTOMER_SERVICE'},worker={id:'W',role:'WAREHOUSE'};
 const exceptions=await api.listExceptions(cs);
 assert.ok(exceptions.items.some(x=>x.evidenceRef));
 const exceptionView=await api.getReturn(cs,exceptions.items[0].returnId);
 assert.equal(exceptionView.status,exceptions.items[0].status);
 const warehouseList=await api.listInspections(worker);
 assert.ok(warehouseList.items.length>0);
 assert.ok(warehouseList.items.every(x=>!('amountFen' in x)&&!('evidenceRef' in x)));
 await assert.rejects(api.listExceptions(worker),{http:403,code:'FORBIDDEN_ROLE'});
 await assert.rejects(api.getReturn({id:'OTHER',role:'BUYER'},'RET-1001'),{http:404,code:'NOT_FOUND'});
 await assert.rejects(api.getReturn(null,'RET-1001'),{http:401,code:'UNAUTHORIZED'});
 const store=new InMemoryRefundStore({seedOrderLines:[{orderLineId:'L',buyerId:'B',amountFen:12900,returnable:true,signedAt:'2026-01-01T00:00:00.000Z'}]});
 const clock=()=>new Date('2026-01-02T00:00:00.000Z'),errors=[];
 const create=makeCreateReturnHandler({store:store.base,clock}),inspect=makeInspectionHandler({store,clock}),decide=makeDecisionHandler({store,clock});
 const id=(role)=>({userId:'B',roles:[role]});
 const bad=async(location,handler,req,expected)=>{
   const res=await handler(req);assert.ok(expected.includes(res.status),location+' '+res.status);
   const body=JSON.parse(res.body);
   assert.ok(body.error&&typeof body.error.code==='string');
   const code=body.error.code;
   const expectedCode={'M1/undeclared':C.ErrorCode.AMOUNT_NOT_ALLOWED,'M3/version':C.ErrorCode.VERSION_CONFLICT,'M3/state':C.ErrorCode.INVALID_TRANSITION}[location]||{http:400,code:'INVALID_INPUT'};
   assert.equal(code,expectedCode.code);assert.equal(res.status,expectedCode.http);errors.push({location,status:res.status,code});
 };
 for(const [key,body] of [['missing',{reasonCode:'QUALITY_ISSUE'}],['type',{orderLineId:3,reasonCode:'QUALITY_ISSUE'}],['undeclared',{orderLineId:'L',reasonCode:'QUALITY_ISSUE',amountFen:1}]]){
  await bad('M1/'+key,create,{body,identity:id('BUYER'),headers:{'Idempotency-Key':key}},[400,422]);
 }
 assert.equal(store.events.length,0);
 assert.equal(eligibility.evaluate({signedAt:null,returnable:true},clock().toISOString()).eligible,false);
 store.returnsById.set('A',{returnId:'A',status:'APPROVED',amountFen:12900,version:3});
 const params={id:'A'},wh=id('WAREHOUSE');
 await bad('M3/missing',inspect,{params,identity:wh,body:{result:'PASS',version:3}},[400,422]);
 await bad('M3/type',inspect,{params,identity:wh,body:{eventId:'e',result:'PASS',version:'3'}},[400,422]);
 await bad('M3/version',inspect,{params,identity:wh,body:{eventId:'e',result:'PASS',version:2}},[409]);
 await bad('M3/state',decide,{params,identity:id('CUSTOMER_SERVICE'),body:{decision:'REJECT',version:3,reason:'复核'}},[409]);
 assert.equal((await store.getReturnById('A')).version,3);
 assert.equal((await store.listAudits('A')).length,0);
 assert.equal(errors.length,7);
 assert.equal(new Set(errors.map(e=>e.location)).size,7);
 t.diagnostic(JSON.stringify({count:errors.length,errors}));
});
import {RefundOrchestrator} from '../../src/application/refundOrchestrator.js';
import {SimulatedPaymentProvider} from '../../src/infrastructure/simulatedPaymentProvider.js';
// T7 的服务端处理函数返回 {status,body}，T6 api.getReturn(user,id) 直接返回视图。两者分别断言。
import {getReturn as handleBuyerQuery} from '../../src/api/returnView.js';
test('T23 资格快照与退款请求、回执和读取视图的异常边界',async t=>{
 const snapshot={orderLineId:'L',buyerId:'B',returnable:true,amountFen:12900,signedAt:'2026-01-01T00:00:00.000Z'};
 const when='2026-01-02T00:00:00.000Z',checks=[];
 const result=eligibility.evaluate(snapshot,when);
 assert.equal(result.eligible,true);assert.equal(result.reasonCode,'ELIGIBLE');assert.ok(result.policyVersion);
 assert.equal(eligibility.evaluate({...snapshot,orderLineId:null},when).eligible,false);checks.push('M2/missing');
 assert.throws(()=>eligibility.evaluate({...snapshot,returnable:'true'},when),TypeError);checks.push('M2/type');
 const extra=eligibility.evaluate({...snapshot,returnable:false,eligible:true},when);
 assert.equal(extra.eligible,false);checks.push('M2/extra cannot override');
 const store=new InMemoryRefundStore(),provider=new SimulatedPaymentProvider({script:{A:[{throw:'timeout'}]}});
 const engine=new RefundOrchestrator({store,provider,clock:()=>new Date(when),sleeper:async()=>{}});
 for(const [id,amountFen,status] of [['X',undefined,'APPROVED'],['Y','12900','APPROVED'],['Z',12900,'REJECTED'],['A',12900,'APPROVED']]){
  store.returnsById.set(id,{returnId:id,version:3,status,amountFen,buyerId:'B'});
 }
 for(const [id,http,code] of [['X',400,'INVALID_AMOUNT'],['Y',400,'INVALID_AMOUNT'],['Z',409,'INVALID_TRANSITION'],['absent',404,'NOT_FOUND']]){
   await assert.rejects(engine.handleApproved(id),{http,code});assert.equal(store.getRefund(id),null);
   checks.push('M4/'+id+'/'+code);
 }
 assert.equal(provider.calls.refund,0);
 const query=()=>handleBuyerQuery({store,returnId:'A',identity:{userId:'B',roles:['BUYER']}});
 await engine.handleApproved('A');const hold=await query(),pending=store.getRefund('A');
 assert.equal(hold.body.status,'RECONCILE');assert.equal(hold.body.version,5);
 assert.equal(hold.body.refundConfirmed,false);assert.equal(pending.state,'UNKNOWN');
 // confirmReceipt 在缺证据时返回原指令的未确认视图，额外字段不能充当证据。
 const confirm=x=>engine.confirmReceipt({userId:'F',roles:['RECONCILER']},'A',x);
 const proof={providerRef:'ref',amountFen:12900,evidenceRef:'voucher'};
 for(const bad of [{...proof,providerRef:''},{...proof,amountFen:'12900'},{...proof,evidenceRef:'',refundConfirmed:true}]){
   assert.equal((await confirm(bad)).mayShowSuccess,false);
   assert.deepEqual(store.getRefund('A'),pending);assert.deepEqual(await query(),hold);
   checks.push('M4/receipt/'+checks.length);
 }
 provider._recordSuccess('A',12900,'ref');
 const reply=await confirm(proof),f=store.getRefund('A'),current=(await query()).body;
 assert.equal(reply.returnId,'A');assert.equal(f.returnId,'A');
 assert.equal(f.state,C.ReconcileState.SUCCESS);assert.equal(f.providerRef,proof.providerRef);
 assert.equal(f.amountFen,proof.amountFen);assert.equal(f.amountFen,current.amountFen);
 assert.equal(current.version,hold.body.version+1);assert.equal(current.status,C.ReturnStatus.REFUNDED);
 assert.equal(current.refundConfirmed,true);assert.equal(provider.calls.refund,1);
 assert.equal(checks.length,10);assert.equal(new Set(checks).size,10);t.diagnostic(JSON.stringify(checks));
});
