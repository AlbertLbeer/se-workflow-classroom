const test=require('node:test'),assert=require('node:assert/strict');
const svc=require('../src/application/inspectionDecisionService');
const {InMemoryInspectionStore}=require('../src/infrastructure/inMemoryInspectionStore');
test('冲突审计不占用合法验货事件号',async()=>{
  const store=new InMemoryInspectionStore(),returnId='R';
  store.returnsById.set(returnId,{returnId,status:'WAIT_INSPECTION',version:3});
  const call=(eventId,version)=>svc.recordInspection({identity:{userId:'W',roles:['WAREHOUSE']},store,returnId,body:{eventId,version,result:'PASS'}});
  await assert.rejects(call('X',2),{http:409});
  assert.equal((await call('CONFLICT-X',3)).body.status,'APPROVED');
});
test('终态决定并发重放只写一次，旧版本一律冲突',async()=>{
  const store=new InMemoryInspectionStore(),returnId='R';
  store.returnsById.set(returnId,{returnId,status:'REFUNDED',version:7});
  const call=(eventId,version)=>svc.recordDecision({identity:{userId:'C',roles:['CUSTOMER_SERVICE']},store,returnId,body:{eventId,version,decision:'REJECT',reason:'证据不足'}});
  const outcomes=await Promise.all(Array.from({length:20},()=>call('D',7)));
  assert.equal(outcomes.filter(x=>x.body.duplicate).length,19);
  assert.ok(outcomes.every(x=>x.body.lateEvent&&x.body.version===7&&x.body.status==='REFUNDED'));
  for(let i=0;i<2;i++)await assert.rejects(call('E',6),{http:409});
  assert.equal((await store.listAudits(returnId)).length,1);
  assert.equal(store.conflicts.size,1);
  assert.equal((await call('E',7)).body.lateEvent,true);
  assert.equal((await store.listAudits(returnId)).length,2);
});
test('超时调度事件与外部同名事件相互隔离',async()=>{
  const store=new InMemoryInspectionStore(),returnId='R';
  store.returnsById.set(returnId,{returnId,status:'WAIT_INSPECTION',version:2,inspectionStartedAt:'2025-01-01T00:00:00.000Z'});
  const sweep=()=>svc.sweepInspectionTimeouts({store,clock:()=>new Date('2025-02-01T00:00:00.000Z')});
  await Promise.all([sweep(),sweep()]);
  assert.equal((await store.listAudits(returnId)).length,1);
  const result=await svc.recordDecision({store,returnId,identity:{userId:'C',roles:['CUSTOMER_SERVICE']},
    body:{eventId:'TIMEOUT-R-2',version:3,decision:'REJECT',reason:'已核实'}});
  assert.equal(result.body.status,'REJECTED');
  assert.equal(result.body.version,4);
});
