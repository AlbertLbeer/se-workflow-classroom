'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {inputs,evaluate}=require('../../verify/verify.cjs');
test('T19 删除证据的副本均不得放行',()=>{
 for(const key of ['ledger','audits','screens','views']){
   const x=inputs();
   if(key==='screens')x.screens=false;
   else if(key==='views')x.views=[];
   else x.chain[key]=[];
   const result=evaluate(x);
   assert.equal(result.verdict,'不发布',key);
   assert.ok(result.tickets.length>0);
 }
});
