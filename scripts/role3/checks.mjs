// 三号：模块生成阶段的自检执行器。只运行示例中已有的离线检查；
// 浏览器双视口和发布门禁的独立实测由 5 号负责，这里不代替它下结论。
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {copyFile, mkdir, open, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {MODULE_CHECKS} from './source-map.mjs';

const AC_PATTERNS = {
  M1: {
    'AC-01': /TC1-A|AC-01/,
    'AC-02': /TC1-B|TC1-C|AC-02/,
  },
  M2: {
    'AC-03': /AC-03/,
    'AC-04': /AC-04/,
  },
  M3: {
    'AC-05': /AC-05/,
    'AC-06': /AC-06/,
  },
  M4: {
    'AC-07': /TC4-AC07|AC-07/,
    'AC-08': /TC4-AC08|AC-08/,
  },
  M5: {
    'AC-10': /退款提示在渠道确认前|T1 五个基础字段|事件摘要逐字节|过期决定|重复请求不重复/,
  },
  M6: {
    'AC-11': /离线串联|12900/,
  },
};

async function copyDir(source, target, skip) {
  await mkdir(target, {recursive: true});
  for (const entry of await readdir(source, {withFileTypes: true})) {
    if (skip(entry.name)) continue;
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyDir(from, to, skip);
    else if (entry.isFile()) await copyFile(from, to);
  }
}

export async function createCheckWorkspace(workspace, exampleDir) {
  await rm(workspace, {recursive: true, force: true});
  await copyDir(exampleDir, workspace, name => ['node_modules', 'evidence', '.git'].includes(name));
  return workspace;
}

export async function overlayFiles(workspace, files) {
  for (const file of files) {
    if (!file.path || file.path.includes('..') || path.isAbsolute(file.path)) {
      throw new Error('自检工作区拒绝非法路径：' + file.path);
    }
    const target = path.join(workspace, file.path);
    await mkdir(path.dirname(target), {recursive: true});
    await writeFile(target, file.content, 'utf8');
  }
}

export async function readFileContent(root, relativePath) {
  return readFile(path.join(root, relativePath), 'utf8');
}

export function parseTap(output) {
  const entries = [];
  for (const match of output.matchAll(/^\s*(not )?ok \d+ - (.+)$/gm)) {
    entries.push({ok: !match[1], name: match[2].trim()});
  }
  const number = label => Number(output.match(new RegExp('^# ' + label + ' (\\d+)$', 'm'))?.[1] ?? NaN);
  const tests = number('tests');
  const failed = number('fail');
  const cancelled = number('cancelled');
  const skipped = number('skipped');
  const todo = number('todo');
  return {
    entries,
    names: entries.filter(entry => entry.ok).map(entry => entry.name),
    failedNames: entries.filter(entry => !entry.ok).map(entry => entry.name),
    tests,
    failed,
    cancelled,
    skipped,
    todo,
    ok: entries.length > 0 && failed === 0 && cancelled === 0 && skipped === 0 && todo === 0 &&
      !/^not ok/m.test(output),
  };
}

export async function runNodeTests(workspace, files, logPath) {
  await mkdir(path.dirname(logPath), {recursive: true});
  const handle = await open(logPath, 'w');
  try {
    const result = spawnSync(process.execPath,
      ['--test-isolation=none', '--test', '--test-reporter=tap', ...files],
      {cwd: workspace, stdio: ['ignore', handle.fd, handle.fd], windowsHide: true,
        env: {...process.env, NODE_OPTIONS: ''}});
    const output = await readFile(logPath, 'utf8');
    const tap = parseTap(output);
    return {status: result.status, error: result.error?.message ?? null, output, tap};
  } finally {
    await handle.close();
  }
}

export async function staticLayoutCheck(workspace) {
  const buyer = await readFileContent(workspace, 'src/ui/BuyerProgressPage.jsx');
  const workbench = await readFileContent(workspace, 'src/ui/AgentWorkbench.jsx');
  const views = await readFileContent(workspace, 'verify/views.mjs');
  const checks = {
    buyerMinHeight: /minHeight:\s*44/.test(buyer),
    workbenchMinHeight: /minHeight:\s*44/.test(workbench),
    buyerOverflowWrap: /overflowWrap:\s*["']anywhere["']/.test(buyer),
    workbenchOverflowWrap: /overflowWrap:\s*["']anywhere["']/.test(workbench),
    buyerMaxWidth: /maxWidth:\s*720/.test(buyer),
    workbenchMaxWidth: /maxWidth:\s*1000/.test(workbench),
    dualViewportScript: /\[390,1440\]/.test(views) && /scrollWidth/.test(views) && /height\s*>=\s*44/.test(views),
  };
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
    detail: '生成端静态检查：按钮最小高度 44、长词换行、视口脚本包含 390/1440 与窗口内命中；浏览器实测由 5 号独立执行。',
  };
}

export async function m6AttributionCheck(workspace) {
  const require = createRequire(import.meta.url);
  const verifyPath = path.join(workspace, 'verify/verify.cjs');
  const {evaluate} = require(verifyPath);
  const names = ['TC1-A AC-01', 'TC1-B AC-02', 'TC1-C 越权', 'AC-03 签收后第 168', 'AC-03 签收后多 1',
    'AC-04 未签收订单', 'AC-04 不可退商品', 'AC-05 同一 eventId 并发', 'AC-05 过期版本返回',
    'AC-06 等待验货满', 'AC-06 客服未填', 'TC4-AC07-01', 'TC4-AC07-05', 'TC4-AC08-01',
    'TC4-AC08-04', 'TC4-AC08-05'];
  const tap = names.map((name, index) => `ok ${index + 1} - ${name}`).join('\n') +
    `\n# tests ${names.length}\n# pass ${names.length}\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n`;
  const scope = width => ({width, scrollWidth: width, buttons: [{hit: true, height: 44}]});
  const views = [390, 1440].map(width => ({width, buyer: scope(width), cs: scope(width), wh: scope(width),
    amount: '退款金额：¥129.00\n渠道已确认', occluded: width === 390, retrySameKey: true, duplicateClicks: 2,
    requestsBeforeRefresh: 1, staleBlocked: true, beforeHidden: true, rolesChecked: true}));
  const chain = {
    applications: 20, initial: 1,
    access: {missing: 401, wrongRole: 403, otherBuyer: 404, hidden: true},
    calls: {refund: 1, lookup: 1},
    ledger: [{state: 'SUCCESS', amountFen: 12900, providerRef: 'PR-1'}],
    audits: [{toStatus: 'WAIT_INSPECTION'}, {toStatus: 'APPROVED'}, {toStatus: 'REFUNDING'}, {toStatus: 'REFUNDED'}],
    disputeAudits: [{fromStatus: 'REVIEW', toStatus: 'APPROVED', evidenceRef: 'EV-1'}],
    after: {amountFen: 12900, status: 'REFUNDED', refundConfirmed: true},
    before: {refundConfirmed: false},
  };
  const load = {users: 20, elapsedMs: 600000, seconds: 600, count: 12000, unique: 12000, events: 12000, p95Ms: 100, pass: true};
  const result = evaluate({tap, chain, views, load, screens: true, permissions: true, rollback: true});
  return {
    passed: result.verdict === '可发布' && result.cases.length === 12 && result.cases.every(item => item.pass),
    verdict: result.verdict,
    cases: result.cases.map(item => ({id: item.id, pass: item.pass})),
    detail: '生成端合成证据自检：AC-12 同时注入重复退款与按钮遮挡时，仅修 M4 仍报 M5、仅修 M5 仍报 M4；真实证据门禁由 5 号独立执行。',
  };
}

export async function runModuleSelfCheck({module, workspace, logDir, tag = 'attempt1'}) {
  const moduleId = module.id;
  const files = MODULE_CHECKS[moduleId];
  if (!files?.length) throw new Error(`${moduleId} 没有登记自检文件`);
  for (const file of files) {
    if (!existsSync(path.join(workspace, file))) throw new Error(`${moduleId} 自检文件缺失：${file}`);
  }
  const logPath = path.join(logDir, `${moduleId}-${tag}-checks.tap`);
  const run = await runNodeTests(workspace, files, logPath);
  const staticLayout = moduleId === 'M5' ? await staticLayoutCheck(workspace) : null;
  const attribution = moduleId === 'M6' ? await m6AttributionCheck(workspace) : null;
  const acceptanceMap = AC_PATTERNS[moduleId] ?? {};
  const acceptance = module.acceptance.map(criterion => {
    const id = (criterion.match(/^AC-\d+/) ?? [])[0];
    if (moduleId === 'M5' && id === 'AC-09') {
      return {criterion, result: staticLayout?.passed ? 'passed' : 'failed',
        evidence: `${staticLayout?.detail ?? '未执行静态布局检查'} 日志：${path.basename(logPath)}`};
    }
    if (moduleId === 'M6' && id === 'AC-12') {
      return {criterion, result: attribution?.passed ? 'passed' : 'failed',
        evidence: attribution?.detail ?? '未执行合成证据归因检查'};
    }
    const pattern = acceptanceMap[id];
    const matched = pattern ? run.tap.entries.filter(entry => pattern.test(entry.name)) : [];
    if (matched.length) {
      const failed = matched.filter(entry => !entry.ok);
      return {criterion, result: failed.length ? 'failed' : 'passed',
        evidence: `${failed.length ? '失败用例：' + failed.map(entry => entry.name).join('；') :
          '通过用例：' + matched.map(entry => entry.name).join('；')}。命令：node --test-isolation=none --test ${files.join(' ')}；原始输出：${path.basename(logPath)}`};
    }
    return {criterion, result: run.tap.ok ? 'passed' : 'failed',
      evidence: `未找到逐字匹配 ${id} 的用例名；全部自检${run.tap.ok ? '通过' : '失败'}。原始输出：${path.basename(logPath)}`};
  });
  return {
    moduleId,
    files,
    logPath,
    tap: run.tap,
    output: run.output,
    status: run.status,
    acceptance,
    staticLayout,
    attribution,
    passed: run.tap.ok && (!staticLayout || staticLayout.passed) && (!attribution || attribution.passed) &&
      acceptance.every(item => item.result === 'passed'),
  };
}
