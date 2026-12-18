import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, open, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createProjectRouter, beginModuleDispatch, finishModuleDispatch} from '../project-router.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const spec = JSON.parse(await readFile(new URL('../examples/ret-001-router-spec.json', import.meta.url)));

// 只替换外部 DeepSeek 提供方；本地 HTTP 入口、提示词/上下文组装和校验全部真实执行。
const providerStub = `
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (url !== 'https://api.deepseek.com/chat/completions') return originalFetch(url, options);
  const request = JSON.parse(options.body);
  const system = request.messages[0].content;
  const input = JSON.parse(request.messages[1].content);
  let result;
  if (system.includes('独立的交付检验 Agent')) {
    result = {verdict: 'pass', reason: '本地夹具逐文件核对通过',
      files: input.candidate.files.map(file => ({path: file.path, finding: '已核对 ' + file.path}))};
  } else if (system.includes('返修 Agent')) {
    result = {summary: '本地夹具返修',
      files: [{path: input.previous.files[0].path, content: input.previous.files[0].content + '\\n// fixture repair'}],
      acceptance: input.module.acceptance.map(criterion => ({criterion, result: 'passed', evidence: '本地夹具修复'}))};
  } else {
    result = {summary: '本地夹具生成',
      files: [{path: input.module.id + '/impl.js', content: 'export const fixture = true;'}],
      acceptance: input.module.acceptance.map(criterion => ({criterion, result: 'passed', evidence: '本地夹具自检'}))};
  }
  return Response.json({model: 'local-role3-fixture',
    choices: [{finish_reason: 'stop', message: {content: JSON.stringify(result)}}],
    usage: {prompt_tokens: 100, completion_tokens: 50, total_tokens: 150}});
};
`;

test('三号 HTTP 路由分角色传递输入、检验候选全文、返修并归因错误', {timeout: 30000}, async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'role3-api-'));
  const logPath = path.join(temp, 'server.log');
  const log = await open(logPath, 'w');
  const preload = 'data:text/javascript;base64,' + Buffer.from(providerStub).toString('base64');
  const child = spawn(process.execPath, ['--import', preload, 'server.mjs', '--no-open'], {
    cwd: repoRoot, windowsHide: true, stdio: ['ignore', log.fd, log.fd],
    env: {...process.env, SE_WORKFLOW_PORT: '0', DEEPSEEK_API_KEY: 'local-role3-fixture'},
  });
  t.after(async () => {
    child.kill();
    await log.close().catch(() => {});
    await rm(temp, {recursive: true, force: true}).catch(() => {});
  });
  let address;
  for (let attempt = 0; attempt < 160; attempt++) {
    const output = await readFile(logPath, 'utf8').catch(() => '');
    const match = output.match(/SE Workflow: (http:\/\/127\.0\.0\.1:\d+\/)/);
    if (match) { address = match[1]; break; }
    if (child.exitCode !== null) throw new Error('本地服务启动失败：' + output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(address, '本地服务未在超时内启动');
  const post = (route, payload) => fetch(address + route, {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload)});

  let state = createProjectRouter(spec, {mode: 'agent'});
  let job;
  let candidate;
  for (const id of ['M1', 'M2', 'M3']) {
    const started = beginModuleDispatch(state, id, {executor: 'agent'});
    job = started.job;
    const generated = await post('api/task-module', {job});
    const generatedData = await generated.json();
    assert.equal(generated.status, 200, JSON.stringify(generatedData));
    assert.deepEqual(generatedData.moduleDelivery.dispatch, job.dispatch);
    candidate = generatedData.moduleDelivery.result;
    assert.equal(candidate.files[0].path, id + '/impl.js');
    if (id === 'M2') assert.deepEqual(job.contractInputs.map(item => item.moduleId), ['M1']);
    if (id === 'M2') assert.equal(job.contractSourceFiles[0].path, 'M1/impl.js');
    if (id === 'M3') assert.equal(job.inputs.length, 2);
    state = finishModuleDispatch(started.state, job, {result: generatedData.moduleDelivery});
  }

  const checked = await post('api/task-module-check', {job, candidate});
  const checkedData = await checked.json();
  assert.equal(checked.status, 200, JSON.stringify(checkedData));
  assert.equal(checkedData.moduleInspection.verdict, 'pass');
  assert.deepEqual(checkedData.moduleInspection.files.map(file => file.path), candidate.files.map(file => file.path));

  const inspection = {verdict: 'changes_requested', reason: '夹具要求返修',
    files: candidate.files.map(file => ({path: file.path, finding: '夹具逐文件意见'}))};
  const repaired = await post('api/task-module-repair', {job, previous: candidate, inspection,
    failureEvidence: [{test: 'fixture', detail: 'fixture failure'}]});
  const repairedData = await repaired.json();
  assert.equal(repaired.status, 200, JSON.stringify(repairedData));
  assert.deepEqual(repairedData.moduleRepair.changedPaths, ['M3/impl.js']);
  assert.equal(repairedData.moduleRepair.files[0].content.endsWith('// fixture repair'), true);
  assert.equal(repairedData.moduleRepair.acceptance.length, job.module.acceptance.length);

  const missingContract = await post('api/task-module', {job: {...job, module: {...job.module, contract: ''}}});
  const missingContractData = await missingContract.json();
  assert.equal(missingContract.status, 422, JSON.stringify(missingContractData));
  assert.equal(missingContractData.category, 'MISSING_CONTRACT');
  assert.equal(missingContractData.taskId, 'M3');

  const stale = await post('api/task-module', {job: {...job, dispatch: {...job.dispatch, specVersion: 'v0.9'}}});
  const staleData = await stale.json();
  assert.equal(stale.status, 422, JSON.stringify(staleData));
  assert.equal(staleData.category, 'STALE_REVISION');
  assert.equal(staleData.taskId, 'M3');
});
