// 可重放的同一轮评审：先关闭第一条，第二条按条复验，最终两条均通过。
import { buildArrangement } from './arrangement.mjs';
import { DefectLedger } from './ledger.mjs';

export function replayReview({ report, sourcePath = null, runId = null, escalateDefectId = null }) {
  const ledger = new DefectLedger({
    report,
    sourcePath,
    runId,
    arrangement: buildArrangement(),
  });
  const [quota, narrow] = ledger.defects;

  ledger.assign(quota.id, quota.targetTask ?? 'D1-T1');
  ledger.assign(narrow.id, narrow.targetTask ?? 'D2-T3');

  ledger.planRollback(quota.id,
    '名额边界失败签名指向 reserve() 的容量边界，回退 D1-T1 及其依赖任务');
  ledger.reverify(quota.id, {
    verdict: 'passed',
    signatures: ledger.signatureOf(quota, 'passed'),
    note: '按 TC-LAST-SEAT 与 TC-FULL 的基线通过签名复验，边界恢复正常',
  });
  ledger.close(quota.id, '第一条通过后单独关闭，第二条保持待处理');

  ledger.planRollback(narrow.id,
    '窄屏中心命中 .registration-actions::after，回退 D2-T3 后重验版面和交互');
  if (escalateDefectId === narrow.id) {
    ledger.reverify(narrow.id, {
      verdict: 'unclear',
      note: '截图与命中探针结论不一致，转人工确认归属',
    });
    ledger.decide(narrow.id, {
      decision: 'retry',
      reason: '人工确认遮挡层由报名页面伪元素引入，继续复验',
      actor: '5 号',
    });
  } else {
    ledger.reverify(narrow.id, {
      verdict: 'failed',
      signatures: ledger.signatureOf(narrow, 'failed'),
      note: '首轮复验窄屏仍被遮挡，暂不关闭',
    });
  }
  ledger.reverify(narrow.id, {
    verdict: 'passed',
    signatures: ledger.signatureOf(narrow, 'passed'),
    note: '移除遮挡层后真实点击发出请求，桌面与窄屏均恢复',
  });
  ledger.close(narrow.id, '第二条复验通过并关闭');
  return ledger;
}
