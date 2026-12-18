// T22 运行入口在项目根目录执行 node verify/run.cjs --full。
// 编排顺序为业务 TAP、20 用户 600 秒申请压测、真实浏览器生成 chain.json、views.json 与截图、
// 退款回退、门禁，最后才执行本脚本。默认 node verify/run.cjs 只复用之前完整原始压测样本，
// 其他步骤均重新执行。只读测试进程绝不向自己正在判定的证据中写入数据。
// 本文件再次运行 session 独立核对申请、审核、渠道、展示，并对磁盘实际证据注入故障副本。
'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {session}=require('../../verify/session.cjs');
const {verify,inputs}=require('../../verify/verify.cjs');
test('T22 申请、资格、验货、争议、模拟退款、进度视图与双故障归因',async t=>{
 const {report,view}=await session();
 const result=await view();
 assert.equal(result.status,200);assert.equal(result.body.amountFen,12900);
 assert.equal(result.body.refundConfirmed,true);
 assert.equal(report.ledger.length,1);assert.equal(report.ledger[0].amountFen,12900);
 assert.equal(report.calls.refund,1);assert.equal(report.calls.lookup,1);
 assert.equal(report.disputeAudits.at(-1).fromStatus,'REVIEW');
 assert.equal(report.disputeAudits.at(-1).toStatus,'APPROVED');
 const data=inputs(),ok=verify('run-ok');
 assert.equal(ok.verdict,'可发布');assert.equal(ok.cases.length,12);
 for(const c of ok.cases) {
   assert.ok(c.id&&c.pass&&c.actual!=null&&c.evidenceRefs.length);
   for(const f of c.evidenceRefs)assert.ok(fs.statSync('evidence/'+f).size>0);
 }
 assert.ok(data.views.every(v=>v.amount.includes('¥129.00')&&v.occluded));
 assert.deepEqual(data.views.map(v=>v.width),[390,1440]);
 assert.equal(data.load.users,20);assert.equal(data.load.seconds,600);
 assert.equal(data.load.count,12000);assert.ok(data.load.p95Ms<=500);
 const cases=[];
 for (const [scenario,issues] of [['run-bad',['M4','M5']],['only-M4-fixed',['M5']],['only-M5-fixed',['M4']],['unauthorized',['M1','AUTH']],['slow',['PERFORMANCE']]]){
   const v=verify(scenario);assert.equal(v.verdict,'不发布');assert.deepEqual(v.issues.sort(),issues.sort());
   cases.push({scenario,verdict:v.verdict,issues:v.issues});
 }
 t.diagnostic(JSON.stringify({cases,confirmed:result.body,refunds:report.calls.refund,p95Ms:data.load.p95Ms}));
});
