'use strict';
// 本地验收读取受控目录中本次产生的原始证据。无测试结果、缺文件或未确认时禁止发布。
const fs=require('node:fs'),path=require('node:path');
const dir=path.join(__dirname,'../evidence');
const read=name=>fs.readFileSync(path.join(dir,name),'utf8');
const json=name=>JSON.parse(read(name));
const ids=Array.from({length:12},(_,i)=>'AC-'+String(i+1).padStart(2,'0'));
function evaluate({tap,chain,views,load,screens,permissions,rollback}) {
 const cases=[];
 // AC-12 单独验证派单规则，AC-11 始终检查真实输入的全部流水，绝不去重后判成功。
 function record(id,module,pass,actual,...evidenceRefs){
  cases.push({id,module,pass:pass===true,actual,evidenceRefs});
 }
 const lines=tap.split(/\r?\n/).filter(x=>/^ok \d+ - /.test(x));
 const suite=/^# fail 0$/m.test(tap)&&/^# skipped 0$/m.test(tap)&&/^# cancelled 0$/m.test(tap)&&
   /^# todo 0$/m.test(tap)&&Number(tap.match(/^# tests (\d+)$/m)?.[1])===lines.length&&!/^not ok/m.test(tap);
 const matches=re=>lines.filter(x=>re.test(x));
 const tests=[
  [/TC1-A AC-01/], [/TC1-B AC-02/,/TC1-C 越权/],
  [/AC-03 签收后第 168/,/AC-03 签收后多 1/], [/AC-04 未签收订单/,/AC-04 不可退商品/],
  [/AC-05 同一 eventId 并发/,/AC-05 过期版本返回/],
  [/AC-06 等待验货满/,/AC-06 客服未填/],
  [/TC4-AC07-01/,/TC4-AC07-05/], [/TC4-AC08-01/,/TC4-AC08-04/,/TC4-AC08-05/]
 ];
 tests.forEach((patterns,i)=>{
  const actual=patterns.flatMap(matches);
  let ok=suite&&patterns.every(re=>matches(re).length>0);
  if(i===0)ok=ok&&chain.applications===20&&chain.initial===1;
  if(i===6)ok=ok&&chain.calls.lookup>=1&&chain.calls.refund===1;
  if(i===1){ok=ok&&permissions;actual.push(chain.access);}
  record(ids[i],'M'+(1+Math.floor(i/2)),ok,actual,'results.tap',...([0,1,6].includes(i)?['chain.json']:[]));
 });
 const both=views.length===2&&[390,1440].every(w=>views.some(v=>v.width===w));
 const ui=both&&screens&&views.every(v=>['buyer','cs','wh'].every(k=>{
   const m=v[k];return m.width===v.width&&m.scrollWidth===v.width&&m.buttons.length>0&&m.buttons.every(b=>b.hit&&b.height>=44);
 }));
 record(ids[8],'M5',ui,views.map(v=>({width:v.width,scroll:v.cs.scrollWidth,allHit:['buyer','cs','wh'].every(k=>v[k].buttons.every(b=>b.hit))})),'views.json','buyer390.png','buyer1440.png','service390.png','service1440.png');
 record(ids[9],'M5',both&&chain.before.refundConfirmed===false&&views.every(v=>v.retrySameKey&&v.duplicateClicks===2&&v.requestsBeforeRefresh===1&&v.staleBlocked&&v.beforeHidden),views.map(v=>[v.width,v.requestsBeforeRefresh,v.retrySameKey]),'views.json','chain.json');
 const paid=chain.ledger.filter(x=>x.state==='SUCCESS');
 const once=chain.audits.map(a=>a.toStatus).join(',')==='WAIT_INSPECTION,APPROVED,REFUNDING,REFUNDED'&&chain.disputeAudits.some(a=>a.fromStatus==='REVIEW'&&a.toStatus==='APPROVED'&&a.evidenceRef)&&paid.length===1&&paid[0].amountFen===12900&&!!paid[0].providerRef&&chain.after.amountFen===12900&&chain.after.status==='REFUNDED'&&chain.after.refundConfirmed===true;
 const display=both&&views.every(v=>/^退款金额：(?:¥129\.00|129\.00 元)$/m.test(v.amount)&&v.amount.includes('渠道已确认'));
 record(ids[10],once?'M5':'M4',once&&display,{count:paid.length,amounts:paid.map(x=>x.amountFen),display},'chain.json','views.json');
 const failures=(ledger,blocked)=>{
   const problems=[];
   if(ledger.filter(x=>x.state==='SUCCESS').length!==1)problems.push('M4');
   if(blocked)problems.push('M5');
   return problems;
 };
 const original=paid.slice(0,1),broken=original.concat(original),blocked=views.some(v=>v.width===390&&v.occluded);
 const injected=[failures(broken,blocked),failures(original,blocked),failures(broken,false),failures(original,false)];
 record(ids[11],'M6',JSON.stringify(injected)==='[["M4","M5"],["M5"],["M4"],[]]',injected,'chain.json','views.json');
 const tickets=cases.filter(c=>!c.pass).map(({id,module,actual,evidenceRefs})=>({id,module,actual,evidenceRefs,action:'修复后复验并全量回归'}));
 const issues=[...new Set(tickets.map(t=>t.module))];
 const performance=load.users===20&&load.elapsedMs>=599999&&load.seconds===600&&load.count===12000&&load.unique===load.count&&load.events===load.count&&Number.isFinite(load.p95Ms)&&load.p95Ms>=0&&load.p95Ms<=500&&load.pass;
 if(!performance)issues.push('PERFORMANCE');
 if(!permissions)issues.push('AUTH');
 if(!rollback)issues.push('ROLLBACK');
 if(!suite)issues.push('TESTS');
 return {verdict:issues.length?'不发布':'可发布',issues,tickets,cases,performance,p95Ms:load.p95Ms,evidenceRefs:[...new Set([...cases.flatMap(x=>x.evidenceRefs),'load.json','load-samples.json','rollback.json'])]};
}
function inputs(){
 const views=json('views.json'),load=json('load.json'),samples=json('load-samples.json'),tap=read('results.tap');
 const times=samples.map(s=>s.ms).sort((a,b)=>a-b);
 if(samples.length!==load.count||times[Math.ceil(.95*times.length)-1]!==load.p95Ms||
    samples.some(s=>s.status!==201||!s.id||!Number.isFinite(s.ms)||s.ms<0||!Number.isInteger(s.user)||s.user<0||s.user>=20||!Number.isInteger(s.second)||s.second<0||s.second>=600)||
    new Set(samples.map(s=>s.id)).size!==12000||new Set(samples.map(s=>s.second+'-'+s.user)).size!==12000)throw Error('压测样本不匹配');
 const screens=['buyer390','buyer1440','service390','service1440'].every(f=>{
  const b=fs.readFileSync(path.join(dir,f+'.png'));
  return b.length>1000&&b.readUInt32BE(0)===0x89504e47&&b.readUInt32BE(16)===Number(f.match(/\d+/)[0]);
 });
 const rb=json('rollback.json'),chain=json('chain.json');
 return {tap,views,load,chain,screens,
 permissions:chain.access?.missing===401&&chain.access?.wrongRole===403&&chain.access?.otherBuyer===404&&chain.access.hidden===true&&/^ok \d+ - TC1-C 越权/m.test(tap)&&/^ok \d+ - T18 对账员/m.test(tap)&&views.every(v=>v.rolesChecked),
 rollback:rb.paused&&rb.blocked&&rb.preserved&&rb.verifiedBeforeResume&&rb.resumed};
}
function verify(runId){
 try{
   if(!['RET-001','run-ok','run-bad','only-M4-fixed','only-M5-fixed','missing','not-run','slow','unauthorized'].includes(runId))throw Error('未知运行标识');
   const input=inputs();
   // 预置故障仅注入内存副本，原始流水和截图不修改。
   if(runId==='run-bad'||runId==='only-M5-fixed')input.chain.ledger.push({...input.chain.ledger[0],providerRef:'injected'});
   if(runId==='run-bad'||runId==='only-M4-fixed')input.views.find(v=>v.width===390).buyer.buttons[0].hit=false;
   if(runId==='missing')input.screens=false;
   if(runId==='not-run')input.tap=input.tap.replaceAll('TC1-A AC-01','未执行');
   if(runId==='slow')input.load.p95Ms=501;
   if(runId==='unauthorized'){input.permissions=false;input.chain.access.otherBuyer=200;input.chain.access.hidden=false;}
   return {runId,...evaluate(input)}
 }
 catch(e){return {runId,verdict:'不发布',issues:['EVIDENCE'],reason:e.message,cases:ids.map(id=>({id,pass:false,actual:null,evidenceRefs:[]})),evidenceRefs:[]}}
}
module.exports={verify,evaluate,inputs};
if(require.main===module){
 const r=verify(process.argv[2]||'RET-001');fs.writeFileSync(path.join(dir,'release.json'),JSON.stringify(r,null,2));
 console.log(r.verdict,r.issues,r.reason,r.cases.filter(c=>!c.pass).map(c=>c.id));if(r.verdict!=='可发布')process.exitCode=1;
}
