'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {verify,inputs}=require('../../verify/verify.cjs');
const {session}=require('../../verify/session.cjs');
const {drill}=require('../../verify/rollback.cjs');

test('T24 全链路交付与回退复核',async t=>{
 // 已审核版本的任务清单只保留相对路径与检验结论。实际用例结果在下方单独校验。
 const before=require('../../verify/tasks.json');
 assert.equal(before.tasks.length,23);
 for(let n=1;n<=23;n++){
  const item=before.tasks.find(t=>t.id==='T'+n);
  assert.equal(item.status,'done',item.id);
  if(item.role==='评审')assert.equal(item.verdict,'pass',item.id);
  assert.equal(item.inspection,'pass',item.id);
  assert.ok(item.files.length,item.id);
  for(const file of item.files)assert.ok(fs.statSync(file).size>0,file);
 }
 const {report}=await session();
 assert.deepEqual(report.access,{otherBuyer:404,hidden:true,missing:401,wrongRole:403});
 assert.equal(report.applications,20);
 assert.equal(report.initial,1);
 assert.equal(report.calls.refund,1);
 assert.equal(report.calls.lookup,1);
 assert.equal(report.ledger[0].amountFen,12900);
 assert.equal(report.after.version,5);assert.equal(report.after.status,'REFUNDED');
 const s=inputs();
 const passed=new Set(s.tap.split(/\r?\n/).filter(line=>/^ok \d+ - /.test(line)).map(line=>line.replace(/^ok \d+ - /,'')));
 for(const name of [
  'T23 契约交接，校验金额、顺序、视图、角色、异常入参和未声明字段',
  'TC8 验货与客服批准进入退款，对账挂起后不再提交',
  'TC4-AC08-05 渠道未记账超时：查询得 UNKNOWN，进入 RECONCILE 且不自动发新指令',
  'REFUNDING 旧成功指令仅在渠道金额流水一致时恢复，未核实则挂起'
 ])assert.ok(passed.has(name),'缺少通过结果 '+name);
 assert.equal(s.load.users,20);assert.equal(s.load.seconds,600);
 assert.equal(s.load.count,12000);assert.ok(s.load.p95Ms<=500);
 for(const width of [390,1440]){
   const v=s.views.find(v=>v.width===width);
   for(const scope of [v.buyer,v.cs,v.wh]){
     assert.equal(scope.scrollWidth,width);
     assert.ok(scope.buttons.every(b=>b.hit));
   }
   assert.ok(v.beforeHidden&&v.amount.includes('¥129.00')&&v.staleBlocked&&v.rolesChecked);
   assert.equal(v.requestsBeforeRefresh,1);assert.equal(v.retrySameKey,true);
 }
 const checks={};
 for(const id of ['run-bad','only-M4-fixed','only-M5-fixed','missing','not-run','unauthorized','slow']){
   const r=verify(id);assert.equal(r.verdict,'不发布',id);checks[id]=r.issues;
 }
 const gate=verify('RET-001');
 assert.equal(gate.verdict,'可发布');assert.equal(gate.cases.length,12);
 for(const c of gate.cases){
   assert.ok(c.pass&&c.actual!=null&&c.evidenceRefs.length>0);
   for(const ref of c.evidenceRefs)assert.ok(fs.statSync('evidence/'+ref).size>0);
 }
 const d=await drill();
 assert.ok(d.paused&&d.blocked&&d.preserved&&d.verifiedBeforeResume&&d.resumed);
 assert.equal(d.refunds,1);
 t.diagnostic(JSON.stringify({checks,rollback:d,p95Ms:s.load.p95Ms,prior:before.tasks.length}));
});
