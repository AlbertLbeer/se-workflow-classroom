import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createProjectRouter, beginModuleDispatch, finishModuleDispatch, mockModuleRunner,
  pauseModule, resumeModule, requestModuleChange, resolveModuleChange} from '../project-router.mjs';

const spec = JSON.parse(await readFile(new URL('../examples/ret-001-router-spec.json', import.meta.url)));
const find = (state,id) => state.modules.find(m => m.id === id);
const ready = state => state.modules.filter(m => m.status === 'ready').map(m => m.id);
const reply = job => ({dispatch:job.dispatch, result:{
  summary:'Router 自动化测试夹具，未调用外部 Agent',
  files:[{path:job.module.id + '/implementation.js',content:'export const fixture = true;'}],
  acceptance:job.module.acceptance.map(criterion => ({criterion,result:'passed',evidence:'路由协议测试夹具'}))
}});
const deliver = (state,id) => {
  const started = beginModuleDispatch(state,id,{executor:'agent'});
  return finishModuleDispatch(started.state,started.job,{result:reply(started.job)});
};
const proposal = {moduleId:'M2', ruleId:'returnWindowHours', value:240, summary:'CR-01：仅新申请延长期限'};

test('RET-001 初始三模块并行，M1 暂停仍可派 M2、M5，M3 等真实交付', () => {
  let state = createProjectRouter(spec,{mode:'agent'});
  assert.deepEqual(ready(state),['M1','M2','M5']);
  state = pauseModule(state,'M1');
  assert.deepEqual(ready(state),['M2','M5']);
  const started = beginModuleDispatch(state,'M2',{executor:'agent'});
  assert.deepEqual(started.job.inputs,[]);
  assert.deepEqual(started.job.contractInputs.map(item=>item.moduleId),['M1']);
  assert.equal(started.job.dispatch.specVersion,'v1.0');
  assert.match(started.job.module.acceptance[0],/AC-03/);
  state=finishModuleDispatch(started.state,started.job,{result:reply(started.job)});
  state=deliver(state,'M5');
  assert.equal(find(state,'M3').status,'waiting');
  state=resumeModule(state,'M1');
  state=deliver(state,'M1');
  const m3=beginModuleDispatch(state,'M3',{executor:'agent'});
  assert.deepEqual(m3.job.inputs.map(i=>i.moduleId),['M1','M2']);
  assert.equal(m3.job.inputs[0].evidence.files[0].path,'M1/implementation.js');
});

test('真实运行隔离 Mock 和过期回包；空文件不能解锁 M3', () => {
  const initial=createProjectRouter(spec,{mode:'agent'});
  assert.throws(()=>beginModuleDispatch(initial,'M1',{executor:'mock'}),/运行执行方式不匹配/);
  let started=beginModuleDispatch(initial,'M1',{executor:'agent'});
  let state=finishModuleDispatch(started.state,started.job,{result:mockModuleRunner(started.job)});
  assert.equal(find(state,'M1').status,'failed');
  assert.equal(find(state,'M3').status,'waiting');
  started=beginModuleDispatch(state,'M1',{executor:'agent'});
  const invalid=reply(started.job);invalid.dispatch={...invalid.dispatch,specVersion:'v0.9'};
  state=finishModuleDispatch(started.state,started.job,{result:invalid});
  assert.equal(find(state,'M1').status,'failed');
  assert.match(find(state,'M1').error,/回包/);
  started=beginModuleDispatch(state,'M1',{executor:'agent'});
  const noFiles=reply(started.job);noFiles.result.files=[];
  state=finishModuleDispatch(started.state,started.job,{result:noFiles});
  assert.equal(find(state,'M1').status,'failed');
  assert.match(find(state,'M1').error,/交付文件/);
});

test('CR-01 驳回恢复 v1.0，批准只重派受影响模块且旧回包不能覆盖新版', () => {
  let state=createProjectRouter(spec,{mode:'agent'});
  for(const id of ['M1','M2','M5','M3','M4','M6'])state=deliver(state,id);
  const baseline=state;
  let pending=requestModuleChange(state,proposal);
  assert.deepEqual(pending.changes[0].affectedModuleIds,['M2','M3','M4','M6']);
  const rejected=resolveModuleChange(pending,'CR1',false,{reason:'保留 168 小时'});
  assert.deepEqual(rejected.modules,baseline.modules);
  assert.equal(rejected.specVersion,'v1.0');
  pending=requestModuleChange(rejected,proposal);
  state=resolveModuleChange(pending,'CR2',true,{reason:'批准新申请使用 240 小时'});
  assert.equal(state.specVersion,'v1.1');
  assert.equal(find(state,'M1'),find(baseline,'M1'));
  assert.equal(find(state,'M5'),find(baseline,'M5'));
  assert.equal(find(state,'M2').rules[0].value,240);
  assert.equal(find(state,'M2').contract,find(baseline,'M2').contract);
  assert.match(find(state,'M2').acceptance[0],/240 小时/);
  assert.deepEqual(state.changes[1].invalidated.map(i=>i.moduleId),['M2','M3','M4','M6']);
  assert.deepEqual(ready(state),['M2']);
  const current=beginModuleDispatch(state,'M2',{executor:'agent'});
  const stale=reply(current.job);stale.dispatch={...stale.dispatch,revision:1,specVersion:'v1.0'};
  state=finishModuleDispatch(current.state,current.job,{result:stale});
  assert.equal(find(state,'M2').status,'failed');
  for(const id of ['M2','M3','M4','M6'])state=deliver(state,id);
  assert.deepEqual(state.modules.map(m=>m.revision),[1,2,2,2,1,2]);
  assert.ok(state.modules.every(m=>m.status==='completed'));
});
