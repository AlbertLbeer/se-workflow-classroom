import assert from 'node:assert/strict';
import test from 'node:test';
import {validateInspection, inspectionAction, approvedHandoffs} from '../agents.mjs';
import {transition, validateRuntime, taskState, invalidateDependents} from '../interaction.mjs';
import {takeStructuredEvents} from '../observability.mjs';

const task = {id:'T1', role:'后端'};
const arrangement = {dependencies:{T1:[]}, rounds:[['T1']]};
const files = ['a.js','b.js'].map(path => ({path, finding:'已检查 ' + path}));
const inspection = {verdict:'pass',reason:'满足约定',files};
const output = {summary:'代码',attempt:1,model:'fixture',inspection,
  artifacts:files.map(({path}) => ({path,content:'export {}'}))};
const runtime = {T1:{status:'running', attempts:1, notes:[], agentOutput:output}};

test('只接受覆盖全部文件的检验，拒绝缺项、重复、无理由或未知结论', () => {
  assert.deepEqual(validateInspection(inspection, output),inspection);
  for (const invalid of [{files:[]},{files:[files[0],files[0]]},{files:[files[0],null]},
    {reason:' '},{verdict:'ok'}, {files:[files[0],{path:'b.js',finding:''}]}]) {
    assert.throws(() => validateInspection({...inspection,...invalid}, output));
  }
});
test('自动交付有 Agent 记录，文件能交给下游，支持回放', () => {
  takeStructuredEvents();
  const done = {T1:transition('T1','complete','自动验收',runtime,arrangement,task)};
  assert.equal(done.T1.status,'done');
  assert.equal(takeStructuredEvents().find(e=>e.event_type==='DELIVERY_CONFIRMED').actor,'agent');
  assert.deepEqual(approvedHandoffs(['T1'],done)[0].artifacts,output.artifacts);
  validateRuntime(done,{tasks:[task]},arrangement);
  const bad = structuredClone(done);
  bad.T1.agentOutput.inspection.files.pop();
  assert.throws(()=>validateRuntime(bad,{tasks:[task]},arrangement));
});
test('脚本静态检查不能确认测试，未通过的评审和缺证据禁止自动通过', () => {
  assert.equal(inspectionAction({...task,role:'测试'},output,inspection),'test');
  assert.throws(()=>transition('T1','complete','静态检验',runtime,arrangement,{...task,role:'测试'}));
  assert.equal(inspectionAction({...task,role:'评审'},{verdict:'changes_requested'},inspection),'block');
  for (const verdict of ['needs_evidence','changes_requested']) {
    const check = {...inspection,verdict};
    assert.equal(inspectionAction(task,output,check),verdict==='needs_evidence'?'block':'repair');
    assert.equal(inspectionAction(task,output,check,true),'block');
    const bad = structuredClone(runtime);
    bad.T1.agentOutput.inspection = check;
    assert.throws(()=>transition('T1','complete','自动验收',bad,arrangement,task));
  }
});

test('检验格式错误指出具体字段和原路径', () => {
  for (const [patch, expected] of [
    [{verdict:'ok'}, /verdict/], [{reason:' '}, /reason/], [{files:[]}, /files.*a.js.*b.js/],
    [{files:[files[0],files[0]]}, /b.js/],
    [{files:[files[0],{path:'b.js'}]}, /b.js.*finding/],
  ]) assert.throws(() => validateInspection({...inspection,...patch}, output), expected);
});

const chain = {dependencies:{T1:[],T2:['T1'],T3:['T2'],T4:[]},rounds:[['T1','T4'],['T2'],['T3']]};
const plan = {tasks:[{id:'T1',role:'测试'}, ...['T2','T3','T4'].map(id=>({id,role:'后端'}))]};
const staged = stage => ({...runtime.T1, agentOutput:{...output,stage}});

test('脚本与多层草稿能回放，实测前不得自动或手动交付，实测后须重新检验', () => {
  const records = {T1:staged('script'),T2:staged('draft')};
  validateRuntime(JSON.parse(JSON.stringify(records)),plan,chain);
  assert.equal(taskState('T3',records,chain),'ready');
  assert.equal(approvedHandoffs(['T2'],records)[0].provisional,true);
  for (const verifier of [undefined,plan.tasks[1]]) {
    assert.throws(()=>transition('T2','complete','交付',records,chain,verifier),/前置实测/);
  }
  records.T1 = transition('T1','complete','实测记录 #1',records,chain);
  assert.throws(()=>transition('T2','complete','交付',records,chain),/重新检验/);
  records.T2 = transition('T2','complete','已复核',records,chain,plan.tasks[1]);
  assert.equal(approvedHandoffs(['T2'],records)[0].provisional,undefined);
  validateRuntime(records,plan,chain);
});

test('报告失败使草稿及运行中的子任务失效，保留独立分支', () => {
  const before = {T1:staged('script'),T2:staged('draft'),T3:runtime.T1,T4:runtime.T1};
  const {runtime:after} = invalidateDependents('T1','实际结果不符',before,chain);
  after.T1 = transition('T1','fail','实际结果不符',before,chain);
  assert.equal(after.T2.agentOutput,undefined);
  assert.notEqual(after.T3,before.T3);
  assert.equal(after.T4,before.T4);
  assert.equal(taskState('T3',after,chain),'pending');
  validateRuntime(after,plan,chain);
});

test('拒绝伪造已交付状态、无依据的脚本审批和超额返修记录', () => {
  const records = {T1:staged('script'),T2:staged('draft')};
  for (const patch of [
    {status:'done',agentOutput:output},{agentOutput:{...output,stage:'script'}},
    {agentOutput:{...output,stage:'draft',inspection:undefined}}, {repairs:3}, {repairPending:'x'},
  ]) assert.throws(()=>validateRuntime({...records,T2:{...records.T2,...patch}},plan,chain));
});
