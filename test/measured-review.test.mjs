import test from 'node:test';
import assert from 'node:assert/strict';
import { loadVerificationReport } from '../case/review/defects.mjs';
import { measuredReview } from '../case/review/measured.mjs';
import { runMode } from '../case/dev/run-modes.mjs';

// 复用历史单故障样本拼装单元测试输入。实际总验收始终启动五个独立副本。
async function fixture() {
  const report = await loadVerificationReport();
  const [base, quota, narrow] = report.runs;
  const mixed = structuredClone(quota);
  const restored = structuredClone(base);
  const css = 'public/registration.css';
  mixed.fileDigests = mixed.fileDigests.map(file => file.path === css
    ? narrow.fileDigests.find(item => item.path === css) : file);
  mixed.traceability = mixed.traceability.map(row => row.tcId === 'TC-VIEWPORT'
    ? structuredClone(narrow.traceability.find(item => item.tcId === row.tcId)) : row);
  for (const [run, mode] of [[mixed, 'defect-mixed'], [restored, 'restored']]) {
    run.mode = mode;
    for (const row of run.traceability) {
      row.evidencePaths = row.evidencePaths.map(path => path.replace(/^[^/]+/, mode));
    }
  }
  report.runs = [base, quota, mixed, narrow, restored];
  return report;
}

test('混合签名按责任任务合并，复验引用各轮证据', async () => {
  const report = await fixture();
  const race = report.runs[3].traceability.find(row => row.tcId === 'TC-LAST-SEAT').signature;
  race.statuses.reverse();
  race.results.reverse();
  race.rosterStudentIds = [race.rosterStudentIds[0] === 'S-RACE-1' ? 'S-RACE-2' : 'S-RACE-1'];
  const result = measuredReview(report);
  assert.deepEqual(result.stages.map(s => s.passed), [3, 5, 6]);
  assert.deepEqual(result.stages[1].status, {'DEF-01':'closed', 'DEF-02':'failed'});
  const [quota, narrow] = result.defects;
  assert.equal(quota.cases.length, 2);
  assert.ok(quota.evidencePaths.every(path => path.startsWith('defect-mixed/')));
  assert.deepEqual(narrow.rounds.map(r => r.evidence[0].sourceMode), ['defect-narrow', 'restored']);
  assert.equal(result.summary.finalVerdict, 'passed');
});

test('拒绝缺测、串用基线证据、意外改动、额外失败、归属冲突及错误通过签名', async () => {
  for (const breakRun of [
    runs => runs[3].traceability.pop(),
    runs => { runs[4].traceability[0].evidencePaths = ['baseline/api.log']; },
    runs => { runs[3].fileDigests.find(file => file.path === 'server.mjs').sha256 = 'unexpected'; },
    runs => { runs[2].traceability.find(row => row.tcId === 'TC-EXPORT').verdict = 'failed'; },
    runs => { runs[2].traceability.find(row => row.tcId === 'TC-FULL').fault.task = 'D2-T1'; },
    runs => { runs[3].traceability.find(row => row.tcId === 'TC-FULL').signature.remaining = -1; },
  ]) {
    const report = await fixture();
    breakRun(report.runs);
    assert.throws(() => measuredReview(report), {name:'AssertionError'});
  }
});

test('分层任务只接收声明的跨模块文件，保留对应版本契约和自检', async () => {
  const record = await runMode('layered');
  for (const run of record.moduleRuns.filter(module => module.moduleId === 'D2')) {
    const [submit, roster, page] = run.tasks.map(t => t.handoff);
    assert.equal(submit.inputs.length, 2);
    assert.ok(submit.inputs.some(file => file.path.endsWith('/quota-store.mjs')));
    assert.ok(!roster.inputs.some(file => file.path.startsWith('public/')));
    assert.ok(!page.inputs.some(file => file.path.startsWith('modules/activity/')));
    for (const handoff of [submit, roster, page]) {
      assert.equal(handoff.upstreamContracts[0].revision, run.revision);
    }
  }
  assert.equal(record.totals.allHandoffFiles, 42);
  assert.equal(record.totals.assertionsPassed, record.totals.assertions);
});
