// Run against the extracted distribution. All new evidence goes into a fresh directory.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowserExecutable, launchHeadlessBrowser } from '../case/verify/browser.mjs';
import { createRunId, runVerification } from '../case/verify/runner.mjs';
import { runMode } from '../case/dev/run-modes.mjs';
import { renderSummary } from '../case/dev/records.mjs';
import { digest } from '../case/dev/workspace.mjs';
import { measuredReview } from '../case/review/measured.mjs';
import { briefing } from '../case/review/briefing.mjs';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const runId = createRunId();
const output = join('case', 'records', 'verification', runId);
await mkdir(output, {recursive: true});
console.log('本轮输出', output);
const report = {runId, node: process.version, platform: process.platform, steps: []};

async function save(name, data) {
  await writeFile(join(output, name), JSON.stringify(data, null, 2) + '\n');
}

async function command(name, ...args) {
  console.log('执行', name);
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024,
  });
  await writeFile(join(output, name), result.stdout + result.stderr);
  if (result.error) throw result.error;
  assert.equal(result.status, 0, '检查失败，请查看 '+join(output, name));
  report.steps.push(name);
  return result.stdout;
}

async function withServer(script, address, fn) {
  const child = spawn(process.execPath, [script], {
    windowsHide: true, env: {...process.env, PORT: '8787'},
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const stopped = once(child, 'close');
  try {
    const timer = AbortSignal.timeout(15000);
    let log = '';
    while (!log.includes(address)) {
      const [data] = await Promise.race([
        once(child.stdout, 'data', {signal: timer}),
        stopped.then(() => { throw new Error('启动失败，请检查端口 '+address); }),
      ]);
      log += data.toString();
    }
    assert.equal((await fetch(address, {signal: timer})).status, 200);
    await fn(address);
  } finally {
    child.kill();
    await stopped;
  }
}

async function checkRouter({evaluate, waitFor, captureScreenshot, getTelemetry}) {
  const available = 'Array.from(document.querySelector("#router-dispatch-module").options, o => o.value).filter(Boolean)';
  const summary = 'document.querySelector("#router-modules-summary").textContent';
  await waitFor('!document.querySelector("#router-example").disabled');
  await evaluate('document.querySelector("#workspace-router").click()');
  await evaluate('document.querySelector("#router-example").click()');
  await waitFor('!document.querySelector("#router-workspace").hidden');
  assert.deepEqual(await evaluate(available), ['MOD-1','MOD-2']);
  const states = [];
  async function snapshot(label) {
    states.push({label, available: await evaluate(available), summary: await evaluate(summary),
      modules: await evaluate('Array.from(document.querySelectorAll(".router-module"), m => m.innerText)')});
    await captureScreenshot(join(output, label+'.png'));
  }
  async function dispatch(id, count) {
    await waitFor('!document.querySelector("#router-step").disabled');
    assert.ok((await evaluate(available)).includes(id));
    await evaluate('document.querySelector("#router-dispatch-module").value = '+JSON.stringify(id));
    await evaluate('document.querySelector("#router-step").click()');
    await waitFor(summary+'.startsWith("'+count+' / 4")');
  }
  await snapshot('01-waiting');
  for (const [index, id] of ['MOD-2','MOD-1','MOD-3','MOD-4'].entries()) {
    await dispatch(id, index + 1);
  }
  await evaluate(`(() => {
    const field = id => document.getElementById('router-change-'+id);
    field('module').value = 'MOD-2';
    field('reason').value = '验证 Plan 新增可选字段';
    const detail = document.querySelectorAll('.router-module')[1].querySelectorAll('details');
    const design = [...detail].find(item => item.querySelector('summary').textContent.startsWith('设计内容'));
    field('contract').value = design.querySelectorAll('p')[1].textContent + '\\nPlan 增加可选字段 schemaVersion，缺省为 1。';
    field('form').requestSubmit();
  })()`);
  await waitFor('document.querySelector("#router-changes button.btn-solid")');
  assert.deepEqual(await evaluate(available), []);
  await snapshot('02-pending');
  await evaluate('document.querySelector("#router-changes button.btn-solid").click()');
  await waitFor('document.querySelector("#router-message").textContent.includes("已批准")');
  assert.deepEqual(await evaluate(available), ['MOD-2']);
  for (const [index, id] of ['MOD-2','MOD-3','MOD-4'].entries()) await dispatch(id, index+2);
  await snapshot('03-recovered');
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".router-module > .hint"), el => el.textContent.match(/v[0-9]+/)[0])'),
    ['v1','v2','v2','v2']);
  assert.deepEqual(getTelemetry().pageErrors, []);
  await save('router-ui.json', states);
}

async function checkLaunchers() {
  const {executable} = findBrowserExecutable();
  const profileDir = await mkdtemp(join(tmpdir(), 'classroom-accept-'));
  const browser = await launchHeadlessBrowser({executable, profileDir});
  report.browser = browser.browserVersion;
  try {
    await withServer('server.mjs', 'http://127.0.0.1:8765/', url =>
      browser.withPage({url, waitForSelector: '#workspace-router'}, checkRouter));
    await withServer('case/app/server.mjs', 'http://127.0.0.1:8787', url =>
      browser.withPage({url: url+'/?role=student&id=2026001&activity=ACT-1003',
        waitForSelector: '#registration-slot .btn-solid'}, async page => {
        await page.evaluate('document.querySelector("#registration-slot .btn-solid").click()');
        await page.waitForSelector('#registration-slot .inline-message.is-ok');
        report.registration = await page.evaluate('document.querySelector("#registration-slot .inline-message").textContent');
        assert.match(report.registration, /报名成功.*29/);
        await page.captureScreenshot(join(output, '04-registration.png'));
        assert.deepEqual(page.getTelemetry().pageErrors, []);
      }));
  } finally {
    await browser.close();
  }
}

async function accept() {
  const tests = await command('tests.txt', '--test', '--test-reporter=tap');
  assert.match(tests, /# fail 0\b/);
  assert.match(tests, /# skipped 0\b/);
  report.testsPassed = Number(tests.match(/# pass (\d+)/)[1]);
  assert.ok(report.testsPassed > 0);
  const spec = JSON.parse(await command('spec.json', 'spec/tools/validate-spec.mjs',
    'spec/cases/travel/spec.confirmed.json', '--json'));
  report.spec = {total: spec.total, failed: spec.failed, digest: spec.digest};
  await command('router.txt', 'scripts/demo-router.mjs');
  console.log('干净浏览器配置下启动工作台与校园案例');
  await checkLaunchers();
  report.dev = {};
  for (const mode of ['single','layered']) {
    const record = await runMode(mode);
    const {assertions, assertionsPassed, moduleFiles} = record.totals;
    assert.equal(assertionsPassed, assertions);
    assert.equal(moduleFiles, 15);
    for (const module of record.change.redelivery) {
      for (const file of module.files) {
        assert.equal(file.sha256, digest(await readFile(join('case/app', file.path), 'utf8')));
      }
    }
    await save(mode+'.json', record);
    await writeFile(join(output, mode+'.md'), renderSummary(record));
    report.dev[mode] = record.totals;
  }
  assert.ok(report.dev.layered.allHandoffBytes < report.dev.single.allHandoffBytes);
  assert.equal(report.dev.layered.assertions, report.dev.single.assertions);
  console.log('实测基线、名额对照、混合缺陷、仅剩窄屏缺陷、恢复版');
  const result = await runVerification({runId, mode: 'acceptance'});
  assert.equal(result.demoVerdict, 'passed', result.demoVerdictReasons.join(' / '));
  const measured = measuredReview(result);
  await save('measured-review.json', measured);
  report.measured = measured.stages;
  report.verification = result.runs.map(run => ({
    mode: run.mode, ...run.summaryCounts, failed: run.traceability.filter(row =>
      row.verdict === 'failed').map(row => row.tcId),
  }));
  const files = await readdir(output, {recursive: true});
  report.screenshots = files.filter(name => name.endsWith('.png')).length;
  report.downloads = files.filter(name => name.endsWith('.csv')).length;
  assert.equal(report.downloads, result.runs.length);
  for (const run of result.runs) {
    for (const row of run.traceability) {
      for (const path of row.evidencePaths) {
        assert.ok(files.includes(join(path)), '缺少用例证据 '+path);
      }
    }
  }
  for (const scenario of ['review','human']) {
    const folder = join(output, scenario);
    const options = scenario === 'human' ? ['--escalate=DEF-02'] : [];
    await command(scenario+'.txt', 'case/review/cli.mjs',
      '--source='+join(output, 'verification-report.json'), '--out='+folder, ...options);
    const ledger = JSON.parse(await readFile(join(folder, 'defect-ledger.json'), 'utf8'));
    assert.equal(ledger.source.sourceRunId, runId);
    assert.deepEqual(ledger.timeline[4].statusAfter, {'DEF-01':'closed','DEF-02':'assigned'});
    assert.equal(ledger.summary.counts.closed, 2);
    assert.equal(ledger.summary.finalVerdict, 'passed');
    if (scenario === 'human') {
      assert.ok(ledger.timeline.some(step => step.statusAfter['DEF-02'] === 'needs_human_decision'));
    }
    report[scenario] = ledger.summary;
  }
  console.log('复核 5 号原始交接轮次');
  await command('original-review.txt', 'case/review/cli.mjs', '--out='+join(output, 'original-review'));
  const original = 'review-run-20261211-215820-65f6';
  for (const name of ['defect-ledger.json','review-events.json']) {
    const saved = await readFile(join('case/records/review', original, name), 'utf8');
    const replayed = await readFile(join(output, 'original-review', name), 'utf8');
    assert.deepEqual(JSON.parse(replayed), JSON.parse(saved));
  }
  await writeFile(join(output, 'briefing.html'), briefing(report, measured));
  console.log('课堂汇报页', join(output, 'briefing.html'));
}

try {
  await accept();
  report.verdict = 'passed';
  console.log('总验收通过。查看', join(output, 'summary.json'));
} catch (error) {
  report.verdict = 'failed';
  report.error = error.stack;
  console.error(error);
  process.exitCode = 1;
} finally {
  await save('summary.json', report);
}
