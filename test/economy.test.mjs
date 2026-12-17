import assert from 'node:assert/strict';
import test from 'node:test';
import {estimate,meterFor} from '../spending.mjs';
import {compactHandoffs,expandEdits,checkSyntax} from '../economy.mjs';
import {mergeRevision} from '../agents.mjs';
const model='deepseek-flash';
const tokens={prompt_tokens:1000,completion_tokens:500,prompt_cache_hit_tokens:500};
const options=(n,fen=100,calls=12)=>({id:'local-fixture-id-'+n,fen,calls});

test('按模型区分命中和未命中，缺失的命中数不享受折扣',()=>{
  assert.equal(estimate(model,tokens).micros,5020);
  assert.equal(estimate('deepseek-v4-pro',tokens).micros,18150);
  assert.equal(estimate(model,{...tokens,prompt_cache_hit_tokens:-1}).micros,6000);
  assert.equal(estimate('other',tokens).micros,null);
  assert.equal(estimate(model,null),null);
});

test('并发预留共享同一预算，结算退还多余预留且拒绝途中加价',()=>{
  const a=meterFor(model,options(1,15)), b=meterFor(model,options(1,15));
  const pay=a.reserve([],12000);
  assert.throws(()=>b.reserve([],12000),/预算/);
  assert.equal(b.usage.calls,0);
  pay(tokens);
  b.reserve([],12000)(tokens);
  assert.equal(a.usage.reserved,0);
  assert.equal(b.usage.micros,5020);
  assert.throws(()=>meterFor(model,options(1,90)),/修改预算/);
});

test('格式重试、供应商拒绝和无回执请求都占次数，缺回执继续保留额度',()=>{
  const a=meterFor(model,options(2,100,3));
  a.reserve([],4200)(tokens);
  a.reserve([],4200)(null,true);
  a.reserve([],4200)(undefined);
  assert.equal(a.usage.calls,3);
  assert.equal(a.usage.unknown,1);
  assert.ok(a.usage.reserved>0);
  assert.equal(a.usage.micros,5020);
  assert.throws(()=>meterFor(model,options(2,100,3)).reserve([],4200),/次数/);
  assert.throws(()=>meterFor('unsupported',options(3)).reserve([],1),/单价/);
  assert.throws(()=>meterFor(model,options(4,0)),/预算/);
});

test('省钱模式保留契约、业务源码、实测说明、目标和评审上下文，不截断测试依赖',()=>{
  const file={path:'tests/input.test.js',content:"test('正常提交',()=>{});".repeat(120)};
  const source={path:'src/index.js',content:'export const x = 1;'};
  const delivered=['T1','T2','T3'].map(id=>({id,note:'未实测',provisional:true,artifacts:[file,source]}));
  const compact=compactHandoffs(delivered,{test:{targets:['T2']}},['T1']);
  assert.deepEqual(compact.slice(0,2),delivered.slice(0,2));
  assert.deepEqual(compact[2].artifacts,[source]);
  assert.equal(compact[2].note,'未实测');
  assert.equal(compact[2].testIndex[0].cases[0],'正常提交');
  assert.equal(delivered[2].artifacts.length,2);
  for(const task of [{role:'评审'},{test:{level:'e2e'}}]) assert.deepEqual(compactHandoffs(delivered,task,[]),delivered);
});

test('局部返修唯一匹配、逐项合并，拒绝重复匹配、未知路径和超限结果',()=>{
  const task={role:'后端'};
  const prior={summary:'初版',artifacts:[{path:'a.js',content:'const a = 1; const b = 2;'},{path:'b.js',content:'keep'}]};
  const patch=(find,replace,path='a.js')=>({summary:'修订',edits:[{path,find,replace}]});
  const value=expandEdits(patch('a = 1',"a = '$&'"),prior);
  const merged=mergeRevision(value,task,prior);
  assert.equal(merged.artifacts[0].content,"const a = '$&'; const b = 2;");
  assert.equal(merged.artifacts[1].content,'keep');
  for (const p of [patch('const','x'),patch('a','b','other.js'),patch('','z'),patch('x','bad')]) {
    assert.throws(()=>expandEdits(p,prior));
  }
  assert.throws(()=>mergeRevision(expandEdits(patch('a = 1','x'.repeat(24000)),prior),task,prior),/上限/);
});

test('静态语法检查不运行候选文件',()=>{
  const check=content=>checkSyntax({artifacts:[{path:'candidate.js',content}]});
  check("throw new Error('不得执行');");
  assert.throws(()=>check('const = ;'),/本地语法检查失败/);
});
