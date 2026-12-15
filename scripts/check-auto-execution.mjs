// 本地浏览器回归。仅替换子进程的模型响应，实际通过工作台 UI、HTTP 和服务端校验。
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {findBrowserExecutable, launchHeadlessBrowser} from '../case/verify/browser.mjs';

function simulatedModel() {
  let balanceRejected = false, invalidChecks = 0, slowDone = false;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  globalThis.fetch = async (url, options) => {
    if (url !== 'https://api.deepseek.com/chat/completions') throw Error('意外请求');
    const {messages} = JSON.parse(options.body);
    const {task, candidate, previous, predecessors, note, design} = JSON.parse(messages[1].content);
    const id = task.id, path = task.review ? 'review/' + id + '.md' : id + '.js';
    const mode = design.split('。')[0];
    const source = predecessors.find(p => p.id === 'T12')?.artifacts[0]?.content;
    const fixed = 'export const valid = n => n >= 0;';
    const original = 'export const valid = n => n > 0;';
    if (mode === '禁止付费') throw Error('请求不应到达供应商');
    if (mode === '余额不足' && id === 'T12' && candidate && !balanceRejected) {
      balanceRejected = true;
      return new Response(null,{status:402});
    }
    if (mode === '暂停演练') await wait(350);
    if (mode === '分支隔离') {
      if (id === 'T4' && !candidate) { await wait(1500); slowDone = true; }
      if (id === 'T5') return new Response(null,{status:503});
      if (id === 'T1' && !candidate && slowDone) throw Error('等待了慢分支');
    }
    if (mode === '评审退回' && id === 'T1' && source === original) await wait(450);
    let output;
    if (candidate) {
      const needsFix = candidate.artifacts[0].content.startsWith('TODO');
      output = {
        verdict:mode === '缺证据' ? 'needs_evidence' : needsFix ? 'changes_requested' : 'pass',
        reason:needsFix ? '补充校验' : '已核对零值边界',
        files:[{path,finding:'检查负数时长和零值'}],
      };
      if (mode === '计量重试' && id === 'T12') delete output.reason;
      if (mode === '检验重试' && id === 'T1' && invalidChecks++ < 3) {
        delete output.reason;
        if (messages.length > 2 && !messages.at(-1).content.includes('reason')) throw Error('未提示具体字段');
      }
    } else {
      let content = fixed;
      if (id === 'T12') {
        if (mode === '评审退回' || mode === '评审超限') {
          if (previous && !note.includes('零值被误拒')) throw Error('缺少评审原文');
          content = !previous ? original : previous.artifacts[0].content === original ? fixed : original;
        } else if (mode === '返修成功' || mode === '重复失败' || mode === '暂停演练') {
          if (previous && !note.includes('补充校验')) throw Error('缺少检验意见');
          if (!previous || mode === '重复失败') content = 'TODO' + (previous?.artifacts[0].content || '');
        }
      }
      if (id === 'T1') content = source === original ? 'stale' : 'test-zero';
      if (id === 'T3') {
        const unit = predecessors.find(p => p.id === 'T1');
        if (!unit.provisional || !unit.note.includes('尚未实测')) throw Error('脚本被误报为实测通过');
        content = 'draft-only';
      }
      const reject = task.review && (mode === '评审超限' || (mode === '评审退回' && source === original));
      if (task.review) content = '已核对 T12.js，零值校验符合约定';
      if (reject) content = 'T12.js 零值被误拒，请允许零值';
      output = {summary:'模拟候选文件', artifacts:[{path,content}],
        ...(task.review ? {verdict:reject ? 'changes_requested' : 'pass'} : {})};
    }
    if (mode === '局部替换' && id === 'T12' && !candidate) {
      output = previous ? {summary:'替换条件',edits:[{path,find:'TODO',replace:'fixed'}]} :
        {summary:'首版',artifacts:[{path,content:'TODO;'}]};
    }
    return Response.json({usage:{prompt_tokens:1000,prompt_cache_hit_tokens:500,completion_tokens:500},model:'mock',choices:[{message:{content:JSON.stringify(output)}}]});
  };
}

const scratch = await mkdtemp(join(tmpdir(),'auto-verify-'));
const server = spawn(process.execPath, ['--input-type=module','-e',
  '('+simulatedModel.toString()+')();await import("./server.mjs")'], {
  windowsHide:true, env:{...process.env, DEEPSEEK_MODEL:'deepseek-flash', SE_WORKFLOW_PORT:'0', DEEPSEEK_API_KEY:'local-fixture'},
  stdio:['ignore','pipe','inherit'],
});
const closed = once(server,'close');
let browser;
try {
  const [banner] = await once(server.stdout,'data',{signal:AbortSignal.timeout(10000)});
  const url = banner.toString().match(/http:\/\/127\.0\.0\.1:\d+\//)[0];
  const {plan:base} = JSON.parse(await readFile('test/fixtures/rollback-case.json','utf8'));
  browser = await launchHeadlessBrowser({executable:findBrowserExecutable().executable,profileDir:join(scratch,'profile')});
  for (const mode of ['返修成功','缺证据','重复失败','暂停演练','检验重试','评审退回','评审超限','分支隔离','实测失败','余额不足','禁止付费','限次续跑','局部替换','计量重试','省钱等待']) {
    const plan = structuredClone(base);
    if (mode === '分支隔离') {
      for (const id of ['T4','T5']) plan.tasks.push({...plan.tasks[0],id,output:id+'.js'});
    }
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
      assert.equal(await e('document.querySelector("#budget-economy").checked'),true);
      const setLimit = (id,value)=>e('(()=>{const el=document.querySelector("#budget-'+id+'");el.value="'+value+'";el.dispatchEvent(new Event("input"));})()');
      if (mode !== '省钱等待') await e('document.querySelector("#budget-drafts").click()');
      if (mode === '评审退回' || mode === '评审超限') await setLimit('calls','32');
      if (mode === '禁止付费') await setLimit('fen','0.01');
      if (mode === '限次续跑') await setLimit('calls','1');
      if (mode === '检验重试') await e('document.querySelector("#budget-economy").click()');
      await e(click);
      if (mode==='暂停演练') {
        await waitFor(message+'.includes("自动执行中")');
        await e(click);
        await waitFor(message+'.includes("已暂停")');
        assert.equal(await e('document.querySelectorAll(".exec-inspection").length'),0);
        await e(click);
      }
      const stopped = message+'.includes("本轮已停") || '+message+'.includes("全部任务已交付")';
      await waitFor(stopped,15000);
      const text=id=>e('document.querySelector("#execution-'+id+'").innerText');
      const code=id=>e('document.querySelector("#execution-'+id+' pre")?.textContent');
      const count=endpoint=>page.getTelemetry().requests.filter(r=>r.url.endsWith('/api/'+endpoint)).length;
      const submit=async (id, label) => e(`(() => {
        const card = document.querySelector('#execution-${id}');
        const note = card.querySelector('textarea');
        note.value = '模拟人工输入：零值用例已核查';
        note.dispatchEvent(new Event('input'));
        [...card.querySelectorAll('button')].find(b=>b.textContent==='${label}').click();
      })()`);
      const usage=()=>e('document.querySelector(".exec-spend").textContent');
      if (mode==='禁止付费') {
        assert.match(await e(message),/预算不足/);
        assert.match(await usage(),/0 次请求/);
        assert.equal(await code('T12'),undefined);
      } else if (mode==='计量重试') {
        assert.match(await usage(),/3 次请求.*0\.0151/);
        assert.equal(count('task-agent'),1);
        assert.equal(count('task-check'),1);
        assert.match(await e(message),/调用失败/);
      } else if (mode==='省钱等待') {
        assert.equal(count('task-agent'),3);
        assert.equal(count('task-check'),3);
        assert.equal(await code('T3'),undefined);
        assert.match(await usage(),/6 次请求/);
      } else if (mode==='缺证据' || mode==='重复失败') {
        assert.match(await text('T12'),/失败待处理/);
        assert.match(await text('T1'),/等待前置/);
        assert.equal(count('task-agent'),mode==='缺证据'?1:3);
      } else if (mode==='评审超限') {
        assert.match(await text('T2'),/失败待处理/);
        assert.match(await text('T12'),/2 \/ 2 轮/);
        assert.match(await text('T3'),/等待前置/);
      } else {
        if (mode==='限次续跑') {
          assert.match(await e(message),/次数上限/);
          assert.match(await usage(),/1 次请求.*0\.0050/);
          const preserved = await code('T12');
          assert.ok(preserved);
          await setLimit('calls','12');
          await e(click);
          await waitFor(stopped);
          assert.equal(await code('T12'),preserved);
          assert.equal(count('task-agent'),4);
        }
        if (mode==='局部替换') assert.equal(await code('T12'),'fixed;');
        if (mode==='余额不足') {
          assert.match(await e(message),/余额不足/);
          assert.equal(count('task-agent'),1);
          assert.equal(count('task-check'),1);
          const preserved = await code('T12');
          assert.ok(preserved);
          await e(click);
          await waitFor(stopped);
          assert.equal(await code('T12'),preserved);
          assert.equal(count('task-agent'),4,'恢复后直接检验已有产物');
        }
        if (mode==='检验重试') {
          assert.match(await text('T1'),/reason/);
          assert.equal(await code('T1'),'test-zero');
          assert.equal(count('task-agent'),3);
          await e(click);
          await waitFor(stopped);
          assert.equal(count('task-agent'),4,'重试不应重新生成 T1');
        }
        if (mode==='分支隔离') {
          assert.match(await text('T4'),/已确认完成/);
          assert.match(await text('T5'),/无法|服务|失败|请求/);
        } else assert.doesNotMatch(await e(message),/调用失败/);
        assert.match(await text('T12'),/已确认完成/);
        assert.match(await text('T2'),/已确认完成/);
        assert.match(await text('T1'),/待实测/);
        assert.equal(await code('T1'),'test-zero');
        assert.match(await text('T3'),/草稿待复核/);
        assert.equal(await code('T3'),'draft-only');
        if (mode==='评审退回') {
          assert.match(await code('T12'),/n >= 0/);
          assert.match(await text('T12'),/1 \/ 2 轮/);
        }
        if (mode==='返修成功') {
          assert.equal(count('task-agent'),5);
          assert.equal(count('task-check'),5);
          await submit('T1','记录实测通过');
          await e(click);
          await waitFor(stopped);
          assert.equal(count('task-agent'),5);
          assert.equal(count('task-check'),6);
          assert.match(await text('T3'),/待实测/);
          await submit('T3','记录实测通过');
          assert.match(await text('T3'),/已记录实测结果/);
        }
        if (mode==='实测失败') {
          await submit('T1','报告失败');
          assert.match(await text('T3'),/等待前置/);
          assert.equal(await code('T3'),undefined);
        }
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
