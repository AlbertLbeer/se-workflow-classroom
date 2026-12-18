import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createProjectRouter, beginModuleDispatch, finishModuleDispatch} from '../project-router.mjs';

const spec=JSON.parse(await readFile(new URL('../examples/ret-001-router-spec.json',import.meta.url)));

// Stub the external provider only. The actual local HTTP endpoint, prompt construction,
// response validation and Router state machine are exercised without an API key or cost.
const providerStub = `
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (url !== 'https://api.deepseek.com/chat/completions') return originalFetch(url, options);
  const request=JSON.parse(options.body);
  const job=JSON.parse(request.messages[1].content);
  if (job.module.id === 'M3' && (job.inputs.length !== 2 || !job.inputs.every(input=>input.evidence.files.length))) {
    throw Error('missing required actual handoffs');
  }
  const result={
    summary:'LOCAL_API_CONTRACT_FIXTURE',
    files:[{path:job.module.id+'/fixture.js',content:'export const protocolFixture = true;'}],
    acceptance:job.module.acceptance.map(criterion=>({criterion,result:'passed',evidence:'HTTP protocol fixture'}))
  };
  return Response.json({model:'local-router-contract-fixture',choices:[{finish_reason:'stop',
    message:{content:JSON.stringify(result)}}],usage:{prompt_tokens:100,completion_tokens:50,total_tokens:150}});
};
`;

test('真实派发 HTTP 路由接收当前 AC、冻结契约和真实模式前置文件，并验证回包标识', {timeout:20000}, async t => {
  const preload='data:text/javascript;base64,'+Buffer.from(providerStub).toString('base64');
  const child=spawn(process.execPath,['--import',preload,'server.mjs','--no-open'],{
    cwd:fileURLToPath(new URL('..',import.meta.url)), windowsHide:true,
    env:{...process.env,SE_WORKFLOW_PORT:'0',DEEPSEEK_API_KEY:'local-contract-fixture'},
    stdio:['ignore','pipe','pipe']
  });
  t.after(()=>child.kill());
  const address=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Router HTTP service start timed out')),8000);
    child.once('error',reject);
    child.once('exit',code=>reject(Error('Router server exited: '+code)));
    let output='';
    child.stdout.on('data',data=>{
      output += data;
      const match=output.match(/SE Workflow: (http:\/\/127\.0\.0\.1:\d+\/)/);
      if(match){clearTimeout(timer);resolve(match[1]);}
    });
  });
  const post=job=>fetch(address+'api/task-module',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({job})});
  let state=createProjectRouter(spec,{mode:'agent'});
  for(const id of ['M1','M2','M3']){
    const {state:running,job}=beginModuleDispatch(state,id,{executor:'agent'});
    const response=await post(job);
    const data=await response.json();
    assert.equal(response.status,200,JSON.stringify(data));
    assert.equal(data.model,'local-router-contract-fixture');
    assert.deepEqual(data.moduleDelivery.dispatch,job.dispatch);
    state=finishModuleDispatch(running,job,{result:data.moduleDelivery});
    assert.equal(state.modules.find(item=>item.id===id).status,'completed');
    if(id==='M2') assert.deepEqual(job.contractInputs.map(item=>item.moduleId),['M1']);
  }
  const {job}=beginModuleDispatch(state,'M5',{executor:'agent'});
  const invalid=await post({...job,dispatch:{...job.dispatch,specVersion:'v0.9'}});
  assert.equal(invalid.status,422);
  assert.match((await invalid.json()).error,/编号、版本/);
});
