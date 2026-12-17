import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewReportIssue, contextIds, mergeRevision, testContractIssues, validateInspection, validateAgentOutput} from '../agents.mjs';

const frontend = {role:'前端'};
const file = (path,content) => ({path,content});
const batch = sizes => ({summary:'页面',artifacts:sizes.map((size,i)=>file('page'+i+'.jsx','x'.repeat(size)))});

test('长检验报告完整保留证据，缺失、超长或多列前置文件仍拒绝', () => {
  const output = batch([2]);
  const check = {verdict:'pass',reason:'验'.repeat(1300),files:[{path:'page0.jsx',finding:'据'.repeat(968)}]};
  assert.deepEqual(validateInspection(check,output),check);
  for (const finding of ['   ',null, 'x'.repeat(2001)]) {
    assert.throws(()=>validateInspection({...check,files:[{path:'page0.jsx',finding}]},output),/finding/);
  }
  assert.throws(()=>validateInspection({...check,files:[...check.files,{path:'input.txt',finding:'前置'}]},output),/files/);
});

test('前端交付支持本次四文件规模，仍限制单文件及总量', () => {
  for (const sizes of [[24000,24000],[17915],[2108,9271,7358,10530],[1855,7232,7004,10020],[2043,8245,6761,9650]]) {
    assert.deepEqual(validateAgentOutput(batch(sizes),frontend),batch(sizes));
  }
  assert.throws(()=>validateAgentOutput(batch([24001]),frontend),/24001/);
  assert.throws(()=>validateAgentOutput(batch([16000,16000,16000,1]),frontend),/48001/);
});

test('局部返修按原路径合并，不能丢文件、重复路径或规避合并上限', () => {
  const before = batch([10000,10000,10000,10000]);
  const update = {summary:'修复',artifacts:[file('page2.jsx','new')]};
  const result = mergeRevision(update,frontend,before);
  assert.deepEqual(result.artifacts.map(f=>f.content.length),[10000,10000,3,10000]);
  assert.equal(before.artifacts[2].content.length,10000);
  assert.throws(()=>mergeRevision({...update,artifacts:[...update.artifacts,...update.artifacts]},frontend));
  assert.throws(()=>mergeRevision({...update,artifacts:[file('new.jsx','a')]},frontend,before),/1 至 4/);
  assert.throws(()=>mergeRevision(batch([16000,16000]),frontend,before),/52000/);
});

test('只交接直接依赖和可达契约，测试与评审不改变调度关系', () => {
  const plan = {tasks:[{id:'A',kind:'contract'},{id:'B',role:'后端'},{id:'C',role:'前端'},
    {id:'D',role:'测试'},{id:'E',role:'评审'},{id:'F',role:'产品设计'}]};
  const order = {dependencies:{A:[],B:['A'],C:['B'],D:['C'],E:['B','A'],F:[]}};
  assert.deepEqual(contextIds('D',plan,order),['C','A']);
  assert.deepEqual(contextIds('E',plan,order),['B','A']);
  assert.deepEqual(order.dependencies.D,['C']);
});

test('旧版脚本的角色、原因和 node:test 诊断错误逐一定位，禁止执行契约源码', () => {
  const task = {role:'测试'};
  const contracts = [file('contract.js',`
    throw Error("禁止执行");
    const RoleCapabilities = Object.freeze({BUYER:['apply'],CUSTOMER_SERVICE:[]});
    const ReturnReasonCode = Object.freeze({QUALITY_ISSUE:'QUALITY_ISSUE',OTHER:'OTHER'});`)];
  const issues = content => testContractIssues(task,{artifacts:[file('test.js',content)]},contracts);
  const bad = issues("const test = require('node:test'); test.diagnostic('x'); const u = {roles:['buyer'],reasonCode:'QUALITY'};");
  assert.equal(bad.length,3);
  assert.match(bad.join(' '),/BUYER/);
  assert.match(bad.join(' '),/QUALITY_ISSUE/);
  assert.deepEqual(issues("const test = require('node:test'); test('case',t=>t.diagnostic('x')); const u={roles:['BUYER'],reasonCode:'QUALITY_ISSUE'};"),[]);
  assert.deepEqual(issues("const invalid={roles:['unknown'],reasonCode:'BOGUS'};"),[]);
});

test('评审单独交付报告，避免从旧断点带入源码、同名文件和改名副本', () => {
  const task = {id:'T16',role:'评审'};
  const sources = [{artifacts:[file('test/case.js','const x = 1;'),file('notes.md','约定')]}];
  const issue = (...artifacts) => reviewReportIssue(task,{artifacts},sources);
  assert.equal(issue(file('review/T16.md','test/case.js 缺少空值校验')),'');
  assert.equal(reviewReportIssue(task,undefined,sources),'');
  assert.equal(reviewReportIssue(frontend,sources[0],sources),'');
  for (const copy of [file('NOTES.md','新内容'),file('review/case.js','other'),file('review/T16.md',' const x = 1;\n')]) {
    assert.match(issue(copy),/评审必须单独交付报告/);
    assert.ok(issue(file('ok.md','独立报告'),copy));
  }
});
