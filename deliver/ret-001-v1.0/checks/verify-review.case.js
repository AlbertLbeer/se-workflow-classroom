'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {createHash}=require('node:crypto');
const text=readFileSync('src/ui/AgentWorkbench.jsx','utf8');
const source=text.slice(text.indexOf('function eventDigest'),text.indexOf('export default function AgentWorkbench')).replace('export async','async');
function load(){return new Function(source+';return {eventDigest,eventIdFor}')()}
test('T6 事件摘要逐字节对比 Node SHA-256，覆盖 UTF-8、填充边界和多块消息',()=>{
  const {eventDigest}=load();
  const vectors=['','abc','退款🔍'.repeat(55),'a'.repeat(1000000)];
  for(let n=0;n<=512;n++) vectors.push('z'.repeat(n));
  for(const value of vectors)assert.equal(eventDigest(value),createHash('sha256').update(value).digest('hex'));
});
test('T6 相同客服操作重载后事件号不变，操作或操作者变化产生新事件号',async ()=>{
  const user={id:'C1',role:'CUSTOMER_SERVICE'},rec={returnId:'A',version:3};
  const id=(actor,action)=>load().eventIdFor(actor,rec,'DEC',action,'核实凭据');
  const a=await id(user,'APPROVE');
  assert.equal(a,await id(user,'APPROVE'));
  assert.notEqual(a,await id(user,'REJECT'));
  assert.notEqual(a,await id({...user,id:'C2'},'APPROVE'));
});
test('T16 显式事件号被复用且版本仍有效时阻止异参、跨事件类型重放',async()=>{
  const {InMemoryInspectionStore}=require('../src/infrastructure/inMemoryInspectionStore');
  const svc=require('../src/application/inspectionDecisionService');
  const store=new InMemoryInspectionStore(), returnId='A';
  store.returnsById.set(returnId,{returnId,status:'REJECTED',version:4});
  const decide=decision=>svc.recordDecision({store,returnId,identity:{userId:'A',roles:['CUSTOMER_SERVICE']},
    body:{decision,eventId:'e1',reason:'已核实',version:4}});
  assert.equal((await decide('REJECT')).body.lateEvent,true);
  await assert.rejects(decide('APPROVE'),err=>err.http===409&&err.code==='IDEMPOTENCY_CONFLICT');
  await assert.rejects(svc.recordInspection({store,returnId,identity:{userId:'W',roles:['WAREHOUSE']},
    body:{eventId:'e1',version:4,result:'PASS'}}),err=>err.http===409);
  assert.equal((await store.listAudits(returnId)).length,1);
});

test('T16 客服过期决定保留独立冲突证据，重复请求不重复记账',async()=>{
  const {InMemoryInspectionStore}=require('../src/infrastructure/inMemoryInspectionStore');
  const svc=require('../src/application/inspectionDecisionService');
  const store=new InMemoryInspectionStore(),returnId='A';
  store.returnsById.set(returnId,{returnId,status:'APPROVED',version:4});
  for(const userId of ['A','A','B']) await assert.rejects(svc.recordDecision({
    store,returnId,identity:{userId,roles:['CUSTOMER_SERVICE']},
    body:{decision:'REJECT',reason:'异议',version:3}
  }),err=>err.http===409&&err.code==='VERSION_CONFLICT');
  assert.deepEqual([...store.conflicts.values()].map(x=>x.operatorId),['A','B']);
  assert.equal((await store.listAudits(returnId)).length,0);
});
test('T16 内部超时号与同名外部事件互不消费，重复调度不重复推进',async()=>{
  const {InMemoryInspectionStore}=require('../src/infrastructure/inMemoryInspectionStore');
  const svc=require('../src/application/inspectionDecisionService');
  const store=new InMemoryInspectionStore(),returnId='A',clock=()=>new Date('2026-11-15T00:00:00Z');
  store.returnsById.set(returnId,{returnId,status:'WAIT_INSPECTION',version:2,inspectionStartedAt:'2026-11-01T00:00:00Z'});
  await Promise.all([svc.sweepInspectionTimeouts({store,clock}),svc.sweepInspectionTimeouts({store,clock})]);
  assert.equal((await store.listAudits(returnId)).length,1);
  assert.deepEqual(await store.listAuditEventIds(returnId),[]);
  const action=()=>svc.recordDecision({store,returnId,identity:{userId:'C',roles:['CUSTOMER_SERVICE']},
    body:{eventId:'TIMEOUT-A-2',decision:'APPROVE',reason:'已核实',version:3}});
  assert.equal((await action()).body.status,'APPROVED');
  assert.equal((await action()).body.duplicate,true);
  assert.equal((await store.listAudits(returnId)).length,2);
});
