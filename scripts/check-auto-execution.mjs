// 本地浏览器回归。仅替换子进程的模型响应，实际通过工作台 UI、HTTP 和服务端校验。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {findBrowserExecutable, launchHeadlessBrowser} from '../case/verify/browser.mjs';

function simulatedModel() {
  globalThis.fetch = async (url, options) => {
    if (url !== 'https://api.deepseek.com/chat/completions') throw Error('意外请求');
    const {messages} = JSON.parse(options.body);
    const {task, candidate, previous, predecessors, note, design} = JSON.parse(messages[1].content);
    const path = task.id+'.js';
    const file = {path,content:'export const valid = n => n >= 0;'};
    if (task.id !== 'T12' && !predecessors.some(p => p.id==='T12' && p.artifacts[0]?.content===file.content)) {
      throw Error('下游没有收到修订后的文件');
    }
    const needsFix = candidate?.artifacts[0].content === 'TODO';
    if (previous && !note.includes('补充校验')) throw Error('返修缺少检验意见');
    const output = candidate ? {
      verdict:design.includes('缺证据') ? 'needs_evidence' : needsFix ? 'changes_requested' : 'pass',
      reason:needsFix ? '补充校验' : '检查输入边界',
      files:[{path,finding:'检查负数时长'}],
    } : {
      summary:'生成测试样本',artifacts:[task.id==='T12' && (!previous || design.includes('重复失败')) ?
        {path,content:'TODO'} : file], ...(task.review?{verdict:'pass'}:{}),
    };
    if (design.includes('暂停演练')) await new Promise(resolve=>setTimeout(resolve,350));
    return Response.json({model:'mock',choices:[{message:{content:JSON.stringify(output)}}]});
  };
}

const scratch = await mkdtemp(join(tmpdir(),'auto-verify-'));
const server = spawn(process.execPath, ['--input-type=module','-e',
  '('+simulatedModel.toString()+')();await import("./server.mjs")'], {
  windowsHide:true, env:{...process.env, SE_WORKFLOW_PORT:'0', DEEPSEEK_API_KEY:'local-fixture'},
  stdio:['ignore','pipe','inherit'],
});
const closed = once(server,'close');
let browser;
try {
  const [banner] = await once(server.stdout,'data',{signal:AbortSignal.timeout(10000)});
  const url = banner.toString().match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const {plan} = JSON.parse(await readFile('test/fixtures/rollback-case.json','utf8'));
  browser = await launchHeadlessBrowser({executable:findBrowserExecutable().executable,profileDir:join(scratch,'profile')});
  for (const mode of ['返修成功','缺证据','重复失败','暂停演练']) {
    const file = join(scratch,'replay.json');
    await writeFile(file,JSON.stringify({plan,provider:'deepseek',model:'mock',spec:mode+'。行程校验应拒绝负数时长并允许正数。'}));
    await browser.withPage({url,waitForSelector:'#replay',downloadPath:scratch},async page=>{
      const {evaluate:e,waitFor,sessionId,browserConn}=page;
      const send=(method,params)=>browserConn.send(method,params,sessionId);
      const {root}=await send('DOM.getDocument',{});
      const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector:'#replay'});
      await send('DOM.setFileInputFiles',{files:[file],nodeId});
      await waitFor('!document.querySelector("#results").hidden');
      await e('document.querySelector("[data-view=execution]").click()');
      const click='document.querySelector("#auto-execute").click()';
      const message='document.querySelector(".exec-auto strong").textContent';
      await e(click);
      if (mode==='暂停演练') {
        await waitFor(message+'.includes("自动执行中")');
        await e(click);
        await waitFor(message+'.includes("已暂停")');
        assert.equal(await e('document.querySelectorAll(".exec-inspection").length'),0);
        await e(click);
      }
      await waitFor(message+'.includes("本轮已停") || '+message+'.includes("调用失败")');
      assert.doesNotMatch(await e(message),/调用失败/);
      const text=id=>e('document.querySelector("#execution-'+id+'").innerText');
      if (mode==='缺证据' || mode==='重复失败') {
        assert.match(await text('T12'),/失败待处理/);
        assert.match(await text('T1'),/等待前置/);
        assert.equal(page.getTelemetry().requests.filter(r=>r.url.endsWith('/api/task-agent')).length,mode==='缺证据'?1:2);
      } else {
        assert.match(await text('T12'),/已确认完成/);
        assert.match(await text('T2'),/已确认完成/);
        assert.match(await text('T1'),/待实测/);
        assert.match(await text('T3'),/等待前置/);
        assert.equal(page.getTelemetry().requests.filter(r=>r.url.endsWith('/api/task-agent')).length,4);
        assert.equal(page.getTelemetry().requests.filter(r=>r.url.endsWith('/api/task-check')).length,4);
      }
      assert.deepEqual(page.getTelemetry().pageErrors,[]);
      console.log(mode,'通过');
    });
  }
} finally {
  server.kill();
  await closed;
  await browser?.close();
  await rm(scratch,{recursive:true,force:true});
}
