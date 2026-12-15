import assert from 'node:assert/strict';
import test from 'node:test';
import {validateInspection, inspectionAction, approvedHandoffs} from '../agents.mjs';
import {transition, validateRuntime} from '../interaction.mjs';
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
