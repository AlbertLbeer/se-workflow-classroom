// 三号主入口：按 2 号 Router 派发 M1~M6，执行生成/检验/返修，
// 再把本轮文件按相对路径组装到 deliver/ret-001-v1.0，并写来源清单与脱敏记录。
import {createHash} from 'node:crypto';
import {mkdir, readFile, readdir, rm, stat, writeFile, copyFile} from 'node:fs/promises';
import path from 'node:path';
import {createProjectRouter, beginModuleDispatch, finishModuleDispatch} from '../../project-router.mjs';
import {CONTEXT_CHAR_LIMIT, planAssembly} from '../../module-handoff.mjs';
import {
  ROOT, EXAMPLE_DIR, DELIVER_DIR, RECORD_DIR, MODULE_FILES, MODULE_ORDER,
  REUSED_FILES, MANUAL_FILES, REQUIRED_FILES,
} from './source-map.mjs';
import {createLocalModuleAgent, injectM4Fault, M4_TARGET} from './local-agent.mjs';
import {parseTap} from './checks.mjs';

const startedAt = new Date().toISOString();
const handoffDir = path.join(RECORD_DIR, 'handoff');
const evidenceDir = path.join(RECORD_DIR, 'evidence');
const workRoot = path.join(RECORD_DIR, 'work');

for (const directory of [handoffDir, evidenceDir, workRoot, DELIVER_DIR]) {
  await rm(directory, {recursive: true, force: true});
}
for (const directory of [handoffDir, evidenceDir, workRoot, DELIVER_DIR]) {
  await mkdir(directory, {recursive: true});
}

const sha256 = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const relative = (root, file) => path.relative(root, file).split(path.sep).join('/');

async function walkFiles(directory, base = directory) {
  const files = [];
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walkFiles(full, base));
    else if (entry.isFile()) files.push(relative(base, full));
  }
  return files.sort();
}

async function snapshot(directory) {
  const map = new Map();
  for (const relativePath of await walkFiles(directory)) {
    const absolute = path.join(directory, relativePath);
    const content = await readFile(absolute);
    const info = await stat(absolute);
    map.set(relativePath, {sha256: sha256(content), bytes: content.length, mtimeMs: info.mtimeMs});
  }
  return map;
}

async function writeFiles(root, files) {
  for (const file of files) {
    const target = path.join(root, file.path);
    await mkdir(path.dirname(target), {recursive: true});
    await writeFile(target, file.content, 'utf8');
  }
}

const spec = JSON.parse(await readFile(path.join(ROOT, 'examples/ret-001-router-spec.json'), 'utf8'));
let state = createProjectRouter(spec, {mode: 'agent'});
const view = value => ({
  specVersion: value.specVersion,
  modules: value.modules.map(({id, status, revision, specVersion, attempts}) => ({
    id, status, revision, specVersion, attempts,
  })),
});

const record = {
  role: '3号', task: 'Agent 的输入、返修和工程组装', project: 'RET-001', specVersion: state.specVersion,
  runId: state.runId, startedAt, finishedAt: null, node: process.version,
  executor: {
    kind: 'local-deterministic', external: false, model: null,
    note: '本机未配置 DeepSeek 密钥；本轮按 2 号派发单结构物化 examples/ret-001 中已通过检查的实现，并真实执行生成阶段自检、检验、返修与重新检验。5 号仍需独立验收。',
  },
  limits: {contextChars: CONTEXT_CHAR_LIMIT},
  router: {initial: view(state), steps: [], final: null},
  modules: [], dispatches: [], assembly: null, m4: null, errors: [],
};

const agent = createLocalModuleAgent({
  recordDir: RECORD_DIR, workRoot, logDir: evidenceDir,
  onPhase: async (moduleRecord, phaseRecord) => {
    if (!phaseRecord) record.modules.push(moduleRecord);
  },
});
const moduleResults = {};

for (const moduleId of MODULE_ORDER) {
  const started = beginModuleDispatch(state, moduleId, {executor: 'agent'});
  const job = started.job;
  let result;
  try {
    result = await agent(job);
  } catch (error) {
    record.errors.push({moduleId, phase: 'local-agent', message: error.message});
    throw error;
  }
  state = finishModuleDispatch(started.state, job, {result});
  const module = state.modules.find(item => item.id === moduleId);
  moduleResults[moduleId] = result.result;
  const moduleRecord = record.modules.find(item => item.moduleId === moduleId);
  if (moduleRecord) {
    moduleRecord.status = module.status;
    moduleRecord.routerError = module.error;
    moduleRecord.evidence = module.evidence ? {
      executor: module.evidence.executor, provenance: module.evidence.provenance,
      revision: module.evidence.revision, specVersion: module.evidence.specVersion,
      files: module.evidence.files.map(file => file.path),
      acceptance: module.evidence.acceptance.map(item => ({criterion: item.criterion, result: item.result})),
    } : null;
  }
  record.dispatches.push({
    moduleId, attempt: job.attempt, dispatch: job.dispatch,
    inputs: job.inputs.map(input => ({moduleId: input.moduleId, revision: input.revision,
      contract: input.contract, files: input.evidence.files.map(file => file.path)})),
    contractInputs: job.contractInputs.map(input => ({moduleId: input.moduleId, revision: input.revision,
      contract: input.contract})),
    contractSourceFiles: (job.contractSourceFiles ?? []).map(file => ({moduleId: file.moduleId,
      revision: file.revision, path: file.path})),
    policyRules: (job.policyRules ?? []).map(rule => ({moduleId: rule.moduleId, id: rule.id,
      value: rule.value, unit: rule.unit, acceptanceId: rule.acceptanceId})),
    status: module.status, error: module.error,
  });
  record.router.steps.push({step: record.dispatches.length, moduleId, ...view(state)});
  if (module.status !== 'completed') {
    throw new Error(`${moduleId} 未完成：${module.error}`);
  }
}
record.router.final = view(state);

// 组装：基础交付用 M4 首轮缺陷版，再用返修增量只覆盖目标文件，验证未改动文件仍在。
const generatedDeliveries = [];
for (const moduleId of MODULE_ORDER) {
  if (moduleId === 'M4') {
    const files = await Promise.all(MODULE_FILES.M4.map(async relativePath => ({
      path: relativePath, content: await readFile(path.join(EXAMPLE_DIR, relativePath), 'utf8'),
    })));
    generatedDeliveries.push({taskId: moduleId, revision: 1, files: files.map(file =>
      file.path === M4_TARGET ? {...file, content: injectM4Fault(file.content)} : file)});
  } else {
    generatedDeliveries.push({taskId: moduleId, revision: 1, files: moduleResults[moduleId].files});
  }
}
const requiredModuleFiles = Object.entries(MODULE_FILES).flatMap(([taskId, files]) =>
  files.map(relativePath => ({path: relativePath, taskId})));
const initialPlan = planAssembly(generatedDeliveries, {required: requiredModuleFiles});
const m4Record = record.modules.find(item => item.moduleId === 'M4');
if (!m4Record?.repair?.changedPaths?.length) throw new Error('M4 没有记录返修文件，无法演示增量覆盖');
const repairDeltaFiles = moduleResults.M4.files.filter(file => m4Record.repair.changedPaths.includes(file.path));
const finalPlan = planAssembly(generatedDeliveries, {
  repairs: [{taskId: 'M4', revision: 1, files: repairDeltaFiles}],
  required: requiredModuleFiles,
});

await writeFiles(DELIVER_DIR, initialPlan.files.map(file => ({path: file.path, content: file.content})));
for (const relativePath of REUSED_FILES) {
  const target = path.join(DELIVER_DIR, relativePath);
  await mkdir(path.dirname(target), {recursive: true});
  await copyFile(path.join(EXAMPLE_DIR, relativePath), target);
}

const packageJson = JSON.parse(await readFile(path.join(EXAMPLE_DIR, 'package.json'), 'utf8'));
packageJson.scripts = {...packageJson.scripts, start: 'node start.mjs'};

const startMjs = `import {build} from 'esbuild';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';

const port = Number(process.env.RET_PORT || 8799);
const js = (await build({
  entryPoints: [fileURLToPath(new URL('start-page.jsx', import.meta.url))],
  bundle: true, write: false, minify: true,
})).outputFiles[0].text;
const html = \`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:15px/1.5 system-ui;color:#15314c;background:#f4f7fb}header{max-width:1100px;margin:0 auto;padding:12px 16px;display:flex;gap:8px;flex-wrap:wrap}button{font:inherit;min-height:44px;border:1px solid #b9ceda;border-radius:7px;background:#185f85;color:white;cursor:pointer}#root{max-width:1100px;margin:auto;background:white}</style><header><button onclick="show('buyer','RET-1003')">买家进度 RET-1003</button><button onclick="show('cs')">客服工作台</button><button onclick="show('wh')">仓库验货</button></header><div id="root"></div><script src="/page.js"></script></html>\`;
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/page.js') return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8'}).end(js);
  if (req.url === '/') return res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(html);
  res.writeHead(404).end('Not found');
});
server.listen(port, '127.0.0.1', () => console.log('RET-001 演示页: http://127.0.0.1:' + port + '/'));
`;

const startPageJsx = `import React from 'react';
import {createRoot} from 'react-dom/client';
import Buyer from './src/ui/BuyerProgressPage';
import Agent from './src/ui/AgentWorkbench';

const buyer = {id: 'BUYER-1', role: 'BUYER'};
const cs = {id: 'C', role: 'CUSTOMER_SERVICE'};
const wh = {id: 'W', role: 'WAREHOUSE'};
const root = createRoot(document.querySelector('#root'));
window.show = (kind, id = 'RET-1003') => {
  root.render(kind === 'buyer'
    ? <Buyer key={id} user={buyer} returnId={id}/>
    : <Agent key={kind} user={kind === 'cs' ? cs : wh}/>);
};
window.show('buyer');
`;

const startAppCmd = `@echo off
setlocal
cd /d "%~dp0"
if not exist node_modules (
  echo 请先在本目录运行 npm ci 安装依赖。
  pause
  exit /b 1
)
node start.mjs
if errorlevel 1 pause
`;

const readme = `# RET-001 三号交付 v1.0

- 轮次运行：${state.runId}
- 生成模式：本机确定性执行器（未调用 DeepSeek；5 号仍须独立验收）
- 文件来源：PROVENANCE.json（generated / reused-example / manual / handoff）
- 改动记录：M4 首轮注入缺陷后仅返修 \`${m4Record.repair.changedPaths.join('、')}\`，其余文件保持原字节。

## 启动当前演示页

需要 Node.js 24+。在仓库保留完整目录的前提下：

\`\`\`powershell
cd deliver/ret-001-v1.0
npm ci
npm start
\`\`\`

浏览器打开 http://127.0.0.1:8799/。这是 3 号交付的 mock 数据预览入口；4 号在此基础上接入本地服务、模拟支付和角色联调。

## 5 号独立验收入口

\`\`\`powershell
cd deliver/ret-001-v1.0
npm test
\`\`\`

当前目录已包含 checks/、verify/ 与 review/：verify/ 是 M6 本轮交付；checks/ 与 review/ 未在本轮改写，来源记为 reused-example。首次完整验收会运行 10 分钟压测，或按 5 号脚本复用已有原始样本。

## 3 号生成阶段自检

\`\`\`powershell
node --test-isolation=none --test checks/refundOrchestrator.AC07.case.js checks/refundOrchestrator.AC08.case.js
\`\`\`

记录位于仓库 \`docs/ret001-3号/\`：handoff/ 为生成、检验、返修三端的脱敏输入输出；evidence/ 为 TAP 原始输出；role3-run.json 为总记录。
`;

const manualFiles = [
  {path: 'start.mjs', content: startMjs},
  {path: 'start-page.jsx', content: startPageJsx},
  {path: 'Start-App.cmd', content: startAppCmd},
  {path: 'README-3号交付.md', content: readme},
  {path: 'package.json', content: JSON.stringify(packageJson, null, 2) + '\n'},
];
await writeFiles(DELIVER_DIR, manualFiles);

const before = await snapshot(DELIVER_DIR);
await writeFiles(DELIVER_DIR, repairDeltaFiles);
const after = await snapshot(DELIVER_DIR);
const changed = [...after.keys()].filter(key => !before.has(key) || before.get(key).sha256 !== after.get(key).sha256);
const missing = [...before.keys()].filter(key => !after.has(key));
const unchanged = [...before.keys()].filter(key => after.has(key) && before.get(key).sha256 === after.get(key).sha256);
if (missing.length) throw new Error('返修后文件丢失：' + missing.join('、'));
const expectedChanged = repairDeltaFiles.map(file => file.path).sort();
if (JSON.stringify([...changed].sort()) !== JSON.stringify(expectedChanged)) {
  throw new Error('返修覆盖范围异常：' + JSON.stringify({changed, expectedChanged}));
}
const mtimeChanged = unchanged.filter(key => before.get(key).mtimeMs !== after.get(key).mtimeMs);

const expectedFiles = new Set(REQUIRED_FILES);
const actualFiles = await walkFiles(DELIVER_DIR);
const unexpected = actualFiles.filter(file => !expectedFiles.has(file));
const absent = [...expectedFiles].filter(file => !actualFiles.includes(file));
if (unexpected.length || absent.length) {
  throw new Error('交付文件清单不一致：' + JSON.stringify({unexpected, absent}));
}

const moduleOf = relativePath => Object.entries(MODULE_FILES)
  .find(([, files]) => files.includes(relativePath))?.[0] ?? null;
const entries = [];
for (const relativePath of actualFiles.filter(file => file !== 'PROVENANCE.json')) {
  const content = await readFile(path.join(DELIVER_DIR, relativePath));
  const moduleId = moduleOf(relativePath);
  const source = moduleId ? 'generated' : REUSED_FILES.includes(relativePath) ? 'reused-example' :
    MANUAL_FILES.includes(relativePath) ? 'manual' : 'handoff';
  entries.push({path: relativePath, sha256: sha256(content), bytes: content.length, source,
    ...(moduleId ? {moduleId, revision: 1} : {})});
}
const m4InitialTap = await readFile(path.join(evidenceDir, 'M4-initial-checks.tap'), 'utf8');
const m4RepairedTap = await readFile(path.join(evidenceDir, 'M4-repaired-checks.tap'), 'utf8');
const m4Initial = parseTap(m4InitialTap);
const m4Repaired = parseTap(m4RepairedTap);
const m4Diagnostics = [...m4RepairedTap.matchAll(/^# (AC-07 .*)$/gm)].map(match => match[1]);
const finalM4File = moduleResults.M4.files.find(file => file.path === m4Record.repair.changedPaths[0]);
const beforeM4File = generatedDeliveries.find(item => item.taskId === 'M4').files
  .find(file => file.path === m4Record.repair.changedPaths[0]);
record.m4 = {
  taskId: 'M4', initialFailed: m4Initial.failedNames, repairedPassed: m4Repaired.ok,
  repairedTests: m4Repaired.names, diagnostics: m4Diagnostics,
  changedPaths: m4Record.repair.changedPaths,
  beforeSha256: beforeM4File ? sha256(beforeM4File.content) : null,
  afterSha256: finalM4File ? sha256(finalM4File.content) : null,
  providerRefundCallsExpected: 1,
  note: 'AC-07 要求首次成功但响应丢失后先 lookup 原文，不得再次 refund；修复后 TAP 与诊断如下。',
};
record.assembly = {
  directory: relative(ROOT, DELIVER_DIR), version: state.specVersion, runId: state.runId,
  fileCount: actualFiles.length + 1,
  sourceCounts: entries.reduce((counts, entry) => ({...counts, [entry.source]: (counts[entry.source] ?? 0) + 1}), {}),
  repair: {changed, expectedChanged, unchangedCount: unchanged.length, mtimeChangedCount: mtimeChanged.length},
  preservationPassed: missing.length === 0 && changed.length === expectedChanged.length && mtimeChanged.length === 0,
  planRepairChanges: finalPlan.repairChanges,
  requiredModuleFiles: requiredModuleFiles.length,
};
const moduleSummaries = record.modules.map(module => ({
  moduleId: module.moduleId, title: module.title, revision: module.revision, attempt: module.attempt,
  status: module.status, executor: module.executor, generatedFiles: module.generatedFiles,
  inspection: module.inspection, repair: module.repair, finalFiles: module.finalFiles,
  acceptance: module.acceptance.map(item => ({criterion: item.criterion, result: item.result})),
  phases: module.phases.map(item => ({phase: item.phase, file: item.file, digest: item.digest,
    inputChars: item.inputChars, changedPaths: item.changedPaths})),
}));
const provenance = {
  project: 'RET-001 电商退货与退款', version: state.specVersion, runId: state.runId,
  generatedAt: new Date().toISOString(),
  executor: record.executor,
  source: {spec: 'examples/ret-001-router-spec.json', example: 'examples/ret-001',
    specVersion: state.specVersion, sourceDigest: spec.source?.digest ?? null},
  delivery: {entry: 'start.mjs', startCommand: 'npm start', verifyCommand: 'npm test',
    node: '>=24', previewUrl: 'http://127.0.0.1:8799/'},
  sourceCategories: {
    generated: '本轮模块 Agent 交付的产品/验证文件（本机确定性物化）',
    'reused-example': '从 examples/ret-001 原样沿用的检查、评审与依赖锁文件',
    manual: '三号手工补充的启动入口、交付说明和 package.json 启动脚本',
    handoff: '本清单自身的来源标记',
  },
  entries,
  tasks: moduleSummaries,
  repair: {
    moduleId: 'M4', changedPaths: m4Record.repair.changedPaths,
    returnedPaths: m4Record.repair.returnedPaths, addedPaths: m4Record.repair.addedPaths,
    unchangedReturned: m4Record.repair.unchangedReturned,
    beforeSha256: record.m4.beforeSha256, afterSha256: record.m4.afterSha256,
    preservation: record.assembly.repair,
  },
  manifestSelf: 'PROVENANCE.json 由组装器生成，不列入 entries，避免自引用。',
};
await writeFile(path.join(DELIVER_DIR, 'PROVENANCE.json'), JSON.stringify(provenance, null, 2) + '\n');

const m4RecordInRun = record.modules.find(item => item.moduleId === 'M4');
record.m4.initialCheck = {
  failedNames: m4Initial.failedNames, tests: m4Initial.tests, tapFile: 'evidence/M4-initial-checks.tap',
};
record.m4.repairedCheck = {tests: m4Repaired.tests, failedNames: m4Repaired.failedNames,
  tapFile: 'evidence/M4-repaired-checks.tap'};
record.m4.changedPaths = m4RecordInRun.repair.changedPaths;
record.finishedAt = new Date().toISOString();
await writeFile(path.join(RECORD_DIR, 'role3-run.json'), JSON.stringify(record, null, 2) + '\n');
await writeFile(path.join(evidenceDir, 'm4-verification.json'), JSON.stringify({
  moduleId: 'M4', acceptance: ['AC-07', 'AC-08'], initialFailed: m4Initial.failedNames,
  repairedPassed: m4Repaired.ok, repairedTests: m4Repaired.names, diagnostics: m4Diagnostics,
  changedPaths: m4Record.repair.changedPaths, beforeSha256: record.m4.beforeSha256,
  afterSha256: record.m4.afterSha256,
  providerCountsNote: 'AC-07 用例断言 provider.calls.refund=1、lookup>=1、successCount=1；修复后 TAP 通过。',
}, null, 2) + '\n');

console.log('三号生成与组装完成：' + state.specVersion + ' / ' + state.runId);
console.log('交付目录：' + DELIVER_DIR);
console.log('模块：' + record.modules.map(item => item.moduleId + ':' + item.status).join(' '));
console.log('M4 首轮失败：' + m4Initial.failedNames.join('；'));
console.log('M4 返修文件：' + m4Record.repair.changedPaths.join('、') + '；未改动文件 ' + unchanged.length + ' 个');
console.log('文件来源：' + JSON.stringify(record.assembly.sourceCounts) + '；总文件 ' + actualFiles.length);
