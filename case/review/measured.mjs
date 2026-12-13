// 从同一轮真实验收中取证。任一阶段缺测、出现意外回归或改错文件，都中止核销。
import assert from 'node:assert/strict';
import { ACCEPTANCE_ORDER, DEFECT_PATCHES } from '../demo-defects/registry.mjs';
import { EXPECTED_SIGNATURES, FIXED_CASES } from '../verify/spec-map.mjs';
import { DefectLedger } from './ledger.mjs';

function changedFiles(before, after) {
  const digests = run => Object.fromEntries(run.fileDigests.map(file => [file.path, file.sha256]));
  const left = digests(before), right = digests(after);
  assert.ok(Object.keys(left).length > 0);
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(path => left[path] !== right[path]);
}

function sample(run, tcId) {
  return run.traceability.find(row => row.tcId === tcId);
}

function recheck(ledger, defect, run) {
  const rows = defect.cases.map(item => sample(run, item.tcId));
  const verdict = rows.every(row => row.verdict === 'passed') ? 'passed' : 'failed';
  const result = ledger.reverify(defect.id, {
    verdict,
    signatures: Object.fromEntries(rows.map(row => [row.tcId, row.signature])),
    measurement: {mode: run.mode, paths: Object.fromEntries(rows.map(row => [row.tcId, row.evidencePaths]))},
    note: `${run.mode} · ${rows.map(row => row.tcId + ' ' + row.verdict).join('、')}`,
  });
  if (result.verdict === 'passed') ledger.close(defect.id, `${run.mode} 实测通过`);
}

export function measuredReview(report) {
  assert.equal(report.demoVerdict, 'passed', '独立验收不完整，暂停核销');
  assert.deepEqual(report.runs.map(run => run.mode), ACCEPTANCE_ORDER);
  for (const run of report.runs) {
    assert.deepEqual(run.traceability.map(row => row.tcId).sort(), FIXED_CASES.map(row => row.tcId).sort());
    assert.ok(run.cleanup.allCleaned && run.v2Compatibility.passed && run.expectedSignatureMatch.ok);
    const checked = EXPECTED_SIGNATURES[run.mode].assertMatch(run);
    assert.ok(checked.ok, checked.reasons.join(' / '));
    for (const row of run.traceability) {
      assert.ok(row.evidencePaths.length && row.evidencePaths.every(path => path.startsWith(run.mode + '/')),
        `${run.mode} / ${row.tcId} 证据缺失或串轮`);
      if (EXPECTED_SIGNATURES['defect-mixed'].expectedFailedCases.includes(row.tcId)) {
        assert.ok(row.signature, `${run.mode} / ${row.tcId} 缺少实测签名`);
      }
    }
  }
  const [baseline, , mixed, partial, restored] = report.runs;
  const [quotaPatch, cssPatch] = DEFECT_PATCHES['defect-mixed'];
  assert.deepEqual(changedFiles(mixed, partial), [quotaPatch.relativePath]);
  assert.deepEqual(changedFiles(partial, restored), [cssPatch.relativePath]);
  assert.deepEqual(changedFiles(baseline, restored), []);
  const ledger = new DefectLedger({report, mixed: true, sourcePath: 'verification-report.json'});
  const [quota, narrow] = ledger.defects;
  const stages = [];
  function capture(run, changed) {
    stages.push({
      mode: run.mode, changed, status: ledger.statusSnapshot(),
      passed: run.traceability.filter(row => row.verdict === 'passed').length,
      total: run.traceability.length,
      failed: run.traceability.filter(row => row.verdict === 'failed').map(row => row.tcId),
      reserved: sample(run, 'TC-LAST-SEAT').signature.reservedCount,
      full: sample(run, 'TC-FULL').signature.result,
      posts: sample(run, 'TC-VIEWPORT').signature.narrowRequestCount,
    });
  }
  for (const [defect, patch] of [[quota, quotaPatch], [narrow, cssPatch]]) {
    assert.ok(defect.cases.every(item => item.fault?.task === patch.fault.task &&
      item.fault.file === patch.relativePath), '责任归属不清，请人工复核');
    ledger.assign(defect.id, defect.targetTask);
  }
  capture(mixed, null);
  ledger.planRollback(quota.id, '最后一席超售，满员仍可报名');
  recheck(ledger, quota, partial);
  ledger.planRollback(narrow.id, '窄屏点击未发出请求');
  recheck(ledger, narrow, partial);
  assert.deepEqual(ledger.statusSnapshot(), {'DEF-01': 'closed', 'DEF-02': 'failed'});
  capture(partial, quotaPatch.relativePath);
  recheck(ledger, narrow, restored);
  assert.equal(ledger.summary().finalVerdict, 'passed');
  capture(restored, cssPatch.relativePath);
  return {stages, ...ledger.toJSON()};
}
