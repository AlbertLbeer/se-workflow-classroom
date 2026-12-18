'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {verify}=require('../../verify/verify.cjs');
test('AC-11 AC-12 发布门禁单测，真实证据在只读副本上逐项故障注入',()=>{
 const ok=verify('run-ok');
 assert.equal(ok.verdict,'可发布');assert.equal(ok.cases.length,12);
 assert.deepEqual(ok.cases.map(c=>c.id),Array.from({length:12},(_,i)=>'AC-'+String(i+1).padStart(2,'0')));
 assert.ok(ok.cases.every(c=>c.pass&&c.actual!=null&&c.evidenceRefs.length));
 const bad=verify('run-bad');
 assert.equal(bad.verdict,'不发布');
 assert.deepEqual(bad.cases.filter(c=>!c.pass).map(c=>[c.id,c.module]),[['AC-09','M5'],['AC-11','M4']]);
 for(const [name,issue] of [['only-M4-fixed','M5'],['only-M5-fixed','M4'],['not-run','M1'],['missing','M5'],['slow','PERFORMANCE'],['unauthorized','AUTH'],['not-found','EVIDENCE']]){
   const r=verify(name);assert.equal(r.verdict,'不发布');assert.ok(r.issues.includes(issue),name);
 }
 assert.equal(verify('slow').p95Ms,501);
});
