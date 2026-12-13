import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArrangement } from '../case/review/arrangement.mjs';
import { main } from '../case/review/cli.mjs';
import { DEFAULT_SOURCE, extractDefects, loadVerificationReport } from '../case/review/defects.mjs';
import { DefectLedger } from '../case/review/ledger.mjs';
import { replayReview } from '../case/review/replay.mjs';
import { resetStructuredEvents } from '../observability.mjs';

async function reportFixture() {
  return loadVerificationReport(DEFAULT_SOURCE);
}

test('从 4 号验收报告提取两条缺陷并保留责任与证据', async () => {
  const report = await reportFixture();
  const defects = extractDefects(report);
  assert.deepEqual(defects.map(item => [item.id, item.mode, item.targetTask]),
    [['DEF-01', 'defect-quota', 'D1-T1'], ['DEF-02', 'defect-narrow', 'D2-T3']]);
  assert.equal(defects[0].cases.length, 2);
  assert.ok(defects[0].cases.some(item => item.tcId === 'TC-LAST-SEAT' && item.expectedPassSignature));
  assert.ok(defects[1].evidencePaths.some(path => path.includes('390x844')));
  assert.ok(defects.every(item => item.ownership === 'clear'));
});

test('责任任务不唯一时标记归属不清', async () => {
  const report = structuredClone(await reportFixture());
  const quota = report.runs.find(run => run.mode === 'defect-quota');
  quota.traceability.find(row => row.tcId === 'TC-FULL').fault.task = 'D2-T1';
  const defect = extractDefects(report)[0];
  assert.equal(defect.ownership, 'unclear');
  assert.match(defect.ownershipNote, /责任任务不唯一/);
});

test('缺陷只能派到任务基线中存在的实现任务', async () => {
  const ledger = new DefectLedger({ report: await reportFixture(), arrangement: buildArrangement() });
  assert.throws(() => ledger.assign('DEF-01', 'D9-T9'), /不在 3 号任务基线/);
  ledger.assign('DEF-01', 'D1-T1');
  assert.equal(ledger.defect('DEF-01').status, 'assigned');
  assert.throws(() => ledger.assign('DEF-01', 'D1-T1'), /不能重复派发/);
});

test('局部回退复用 rollbackTask 并保留跨模块下游', async () => {
  resetStructuredEvents();
  const ledger = new DefectLedger({ report: await reportFixture(), arrangement: buildArrangement() });
  ledger.assign('DEF-01', 'D1-T1');
  const rollback = ledger.planRollback('DEF-01', '名额边界失败签名定位到 quota-store.mjs reserve()');
  assert.equal(rollback.id, 'RB-D1-T1-1');
  assert.equal(rollback.targetStatusAfter, 'failed');
  assert.equal(rollback.previewMatched, true);
  assert.ok(rollback.affected.includes('D2-T1'), '跨模块交接 D2-T1 必须进入回退范围');
  assert.ok(rollback.affected.includes('D1-T3'));
  assert.match(rollback.reusedFrom, /interaction\.mjs/);
  const [event] = ledger.toJSON().events;
  assert.equal(event.event_type, 'ROLLBACK_EXECUTED');
  assert.equal(event.reason_code, 'HUMAN_REJECTED');
  assert.equal(event.entity_ref, 'D1-T1');
});

test('复验签名与基线不一致时按失败处理', async () => {
  const ledger = new DefectLedger({ report: await reportFixture(), arrangement: buildArrangement() });
  ledger.assign('DEF-01', 'D1-T1');
  const entry = ledger.reverify('DEF-01', {
    verdict: 'passed',
    signatures: { 'TC-LAST-SEAT': {}, 'TC-FULL': {} },
    note: '签名不符',
  });
  assert.equal(entry.verdict, 'failed');
  assert.deepEqual(entry.mismatchedCases.sort(), ['TC-FULL', 'TC-LAST-SEAT']);
  assert.equal(ledger.defect('DEF-01').status, 'failed');
});

test('重复失败与结论不清进入人工决策，决策后仍可关闭', async () => {
  const ledger = new DefectLedger({ report: await reportFixture(), arrangement: buildArrangement() });
  ledger.assign('DEF-01', 'D1-T1');
  const defect = ledger.defect('DEF-01');
  ledger.reverify('DEF-01', { verdict: 'failed', note: '第一次复验失败' });
  assert.equal(defect.status, 'failed');
  ledger.reverify('DEF-01', { verdict: 'failed', note: '第二次复验失败' });
  assert.equal(defect.status, 'needs_human_decision');
  ledger.decide('DEF-01', {
    decision: 'reassign',
    targetTask: 'D2-T1',
    reason: '人工确认应由消费端重新交付',
    actor: '5 号',
  });
  assert.equal(defect.targetTask, 'D2-T1');
  assert.equal(defect.status, 'assigned');
  ledger.reverify('DEF-01', {
    verdict: 'passed',
    signatures: ledger.signatureOf(defect, 'passed'),
    note: '复验通过',
  });
  ledger.close('DEF-01', '人工决策后关闭');
  assert.equal(defect.status, 'closed');

  const other = new DefectLedger({ report: await reportFixture(), arrangement: buildArrangement() });
  other.assign('DEF-02', 'D2-T3');
  other.reverify('DEF-02', { verdict: 'unclear', note: '截图与探针不一致' });
  assert.equal(other.defect('DEF-02').status, 'needs_human_decision');
  other.decide('DEF-02', { decision: 'waive', reason: '人工确认不影响交付', actor: '6 号' });
  assert.equal(other.defect('DEF-02').status, 'waived');
});

test('重放同一轮评审可见单条关闭、另一条待处理及最终两条通过', async () => {
  const ledger = replayReview({ report: await reportFixture(), runId: 'review-test' });
  const data = ledger.toJSON();
  assert.equal(data.summary.finalVerdict, 'passed');
  assert.equal(data.defects[0].status, 'closed');
  assert.equal(data.defects[1].status, 'closed');
  const milestone = data.summary.firstClosedWhileOthersPending;
  assert.equal(milestone.defectId, 'DEF-01');
  assert.equal(milestone.statusAfter['DEF-02'], 'assigned');
  assert.equal(data.defects[0].rounds.length, 1);
  assert.equal(data.defects[1].rounds.length, 2);
  assert.ok(data.timeline.every((step, index) => step.step === index + 1));
});

test('--escalate 演练人工决策入口后仍能完成两条关闭', async () => {
  const ledger = replayReview({
    report: await reportFixture(),
    escalateDefectId: 'DEF-02',
  });
  const data = ledger.toJSON();
  assert.equal(data.defects[1].status, 'closed');
  assert.equal(data.defects[1].decision.decision, 'retry');
  assert.equal(data.summary.finalVerdict, 'passed');
});

test('CLI 同输入同编号生成逐字节一致的台账', async () => {
  const originalExitCode = process.exitCode;
  const dirA = await mkdtemp(join(tmpdir(), 'review-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'review-b-'));
  try {
    const args = ['--run-id=review-determinism', '--source=' + DEFAULT_SOURCE];
    const codeA = await main([...args, '--out=' + dirA]);
    const codeB = await main([...args, '--out=' + dirB]);
    assert.equal(codeA, 0);
    assert.equal(codeB, 0);
    const a = await readFile(join(dirA, 'defect-ledger.json'), 'utf8');
    const b = await readFile(join(dirB, 'defect-ledger.json'), 'utf8');
    assert.equal(a, b);
    assert.match(await readFile(join(dirA, 'result-summary.md'), 'utf8'), /DEF-02=已派发（待处理）/);
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
    process.exitCode = originalExitCode;
  }
});
