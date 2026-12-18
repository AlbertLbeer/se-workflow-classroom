import {readFile,writeFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {createProjectRouter,beginModuleDispatch,finishModuleDispatch,mockModuleRunner,pauseModule,resumeModule,
  requestModuleChange,resolveModuleChange} from '../project-router.mjs';

const spec=JSON.parse(await readFile(new URL('../examples/ret-001-router-spec.json',import.meta.url)));
const target=new URL('../docs/ret001-2号/',import.meta.url);
await mkdir(target,{recursive:true});
const save=(name,value)=>writeFile(new URL(name,target),JSON.stringify(value,null,2)+'\n');
const view=state=>({version:state.specVersion,modules:state.modules.map(({id,status,revision,specVersion})=>({id,status,revision,specVersion}))});
const steps=[];
const jobs=[];
let state=createProjectRouter(spec,{mode:'mock'});
function snapshot(label){steps.push({label,...view(state)});}
function dispatch(id){
  const started=beginModuleDispatch(state,id,{executor:'mock'});
  jobs.push(started.job);
  state=finishModuleDispatch(started.state,started.job,{result:mockModuleRunner(started.job)});
}
snapshot('v1.0 初始集合 M1、M2、M5');
state=pauseModule(state,'M1');
dispatch('M2');dispatch('M5');
snapshot('M1 暂停，M2/M5 交付，M3 等待');
assert.equal(state.modules.find(item=>item.id==='M3').status,'waiting');
state=resumeModule(state,'M1');
for(const id of ['M1','M3','M4','M6'])dispatch(id);
snapshot('v1.0 六模块模拟交付');
const baseline=state;
const proposal={moduleId:'M2',ruleId:'returnWindowHours',value:240,summary:'CR-01：仅新申请延长至 240 小时'};
state=requestModuleChange(state,proposal);
snapshot('第一次提案待审');
state=resolveModuleChange(state,'CR1',false,{reason:'演示驳回：保留 168 小时基线'});
assert.deepEqual(state.modules,baseline.modules);
snapshot('驳回恢复原状态和 168 小时');
state=requestModuleChange(state,proposal);
state=resolveModuleChange(state,'CR2',true,{reason:'批准新申请 240 小时，旧申请沿用受理时策略'});
snapshot('批准至 v1.1，M2/M3/M4/M6 重新排队');
for(const id of ['M2','M3','M4','M6'])dispatch(id);
snapshot('受影响模块重新交付，独立分支保留 v1');
await save('派发日志-模拟演练.json',{mode:'mock',note:'由真实 Router 状态机执行；Worker 使用模拟交付。',runId:state.runId,steps,events:state.events});
await save('给3号-派发单样例.json',{mode:'mock',note:'真实运行使用相同 job 结构与 agent 模式；此样例文件为模拟证据。',jobs});
await save('给6号-审批决定.json',{mode:'mock',runId:state.runId,baselineVersion:'v1.0',currentVersion:state.specVersion,
  proposals:state.changes.map(({id,status,summary,rule,affectedModuleIds,decision,previousSpecVersion,resultingSpecVersion,invalidated})=>
    ({id,status,summary,rule,affectedModuleIds,decision,previousSpecVersion,resultingSpecVersion,invalidated:invalidated.map(({moduleId,revision})=>({moduleId,revision}))})),
  finalModules:view(state).modules});
console.log('RET-001 模拟流程：初始集合、暂停、驳回、批准、受影响模块重跑全部通过。');
