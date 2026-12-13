import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptanceTasks, quotaContractV2, tasks as devTasks } from '../dev/tasks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(here, '..', '..');
export const CASE_ROOT = join(here, '..');
export const APP_SOURCE_DIR = join(CASE_ROOT, 'app');
export const SPEC_PATH = join(CASE_ROOT, 'spec', 'campus.confirmed.json');

export async function loadConfirmedSpec() {
  const raw = await readFile(SPEC_PATH, 'utf8');
  return JSON.parse(raw);
}

export const FIXED_CASES = [
  {
    tcId: 'TC-DISPLAY',
    title: '活动列表与详情展示（PG-1 与 API 一致性）',
    requirements: ['AC-01'],
    references: ['PG-1'],
    modules: ['D1'],
    tasks: acceptanceTasks['AC-01'],
  },
  {
    tcId: 'TC-LAST-SEAT',
    title: '两人并发争抢最后一个名额',
    requirements: ['AC-02'],
    references: ['BND-3'],
    modules: ['D1', 'D2'],
    tasks: ['D1-T1', 'D2-T1'],
  },
  {
    tcId: 'TC-DUPLICATE',
    title: '同一学生重复报名同一活动',
    requirements: ['AC-03'],
    references: ['PG-1'],
    modules: ['D2'],
    tasks: acceptanceTasks['AC-03'],
  },
  {
    tcId: 'TC-FULL',
    title: '满员活动拒绝新增报名与按钮禁用态',
    requirements: ['AC-04'],
    references: ['PG-1'],
    modules: ['D1', 'D2'],
    tasks: ['D1-T1', 'D2-T1', 'D2-T3'],
  },
  {
    tcId: 'TC-EXPORT',
    title: '组织者导出真实 CSV 与非本活动组织者鉴权',
    requirements: ['AC-05'],
    references: ['PG-2', 'BND-1'],
    modules: ['D2'],
    tasks: acceptanceTasks['AC-05'],
  },
  {
    tcId: 'TC-VIEWPORT',
    title: '桌面 1440×1000 与窄屏 390×844 交互可点与布局检查',
    requirements: [],
    references: ['BND-4', 'PG-1', 'PG-2'],
    modules: ['D1', 'D2'],
    tasks: ['D1-T3', 'D2-T3'],
  },
];

// 预期失败清单严格独立于探针保存：探针始终按产品要求诚实判定。
export const EXPECTED_SIGNATURES = {
  baseline: {
    expectedProductVerdict: 'passed',
    expectedFailedCases: [],
    assertMatch(run) {
      const failures = [];
      if (run.productVerdict !== 'passed') {
        failures.push(`baseline 预期通过，实际判定为 ${run.productVerdict}`);
      }
      if (!Array.isArray(run.traceability) || !run.traceability.length) {
        failures.push('baseline 缺少追溯用例记录');
      } else {
        const unexpectedFailures = run.traceability.filter(item => item.verdict !== 'passed');
        if (unexpectedFailures.length) {
          failures.push(`baseline 出现意外失败项：${unexpectedFailures.map(i => `${i.tcId}(${i.symptom || i.actual})`).join('；')}`);
        }
      }
      return { ok: failures.length === 0, reasons: failures };
    },
  },
  'defect-quota': {
    expectedProductVerdict: 'failed',
    expectedFailedCases: ['TC-LAST-SEAT', 'TC-FULL'],
    assertMatch(run) {
      const failures = [];
      if (run.productVerdict !== 'failed') {
        failures.push(`defect-quota 预期产品判定为 failed，实际为 ${run.productVerdict}`);
      }
      const failedIds = new Set(run.traceability.filter(item => item.verdict === 'failed').map(item => item.tcId));
      const missing = ['TC-LAST-SEAT', 'TC-FULL'].filter(id => !failedIds.has(id));
      if (missing.length) failures.push(`defect-quota 漏检预期失败用例：${missing.join('、')}`);
      const extra = run.traceability
        .filter(item => !['TC-LAST-SEAT', 'TC-FULL'].includes(item.tcId) && item.verdict !== 'passed')
        .map(item => `${item.tcId}(${item.verdict})`);
      if (extra.length) failures.push(`defect-quota 出现计划外未通过用例：${extra.join('、')}`);

      const lastSeat = run.traceability.find(item => item.tcId === 'TC-LAST-SEAT');
      const fullCase = run.traceability.find(item => item.tcId === 'TC-FULL');
      if (lastSeat?.signature?.reservedCount !== 2 || lastSeat?.signature?.remaining !== -1 || lastSeat?.signature?.rosterCount !== 2) {
        failures.push(`TC-LAST-SEAT 缺陷签名不匹配（期望 reserved=2, remaining=-1, roster=2，实际 ${JSON.stringify(lastSeat?.signature)}）`);
      }
      if (fullCase?.signature?.status !== 201 || fullCase?.signature?.result !== 'reserved' ||
          fullCase?.signature?.remaining !== -1 || fullCase?.signature?.rosterCount !== 3) {
        failures.push(`TC-FULL 缺陷签名不匹配（期望 status=201, result=reserved, remaining=-1, roster=3，实际 ${JSON.stringify(fullCase?.signature)}）`);
      }
      if (!lastSeat?.fault?.file?.includes('quota-store.mjs') || !fullCase?.fault?.file?.includes('quota-store.mjs')) {
        failures.push('名额缺陷未定位到 quota-store.mjs');
      }
      return { ok: failures.length === 0, reasons: failures };
    },
  },
  'defect-narrow': {
    expectedProductVerdict: 'failed',
    expectedFailedCases: ['TC-VIEWPORT'],
    assertMatch(run) {
      const failures = [];
      if (run.productVerdict !== 'failed') {
        failures.push(`defect-narrow 预期产品判定为 failed，实际为 ${run.productVerdict}`);
      }
      const failedIds = new Set(run.traceability.filter(item => item.verdict === 'failed').map(item => item.tcId));
      if (!failedIds.has('TC-VIEWPORT')) failures.push('defect-narrow 未捕获 TC-VIEWPORT 窄屏遮挡失败');
      const extra = run.traceability
        .filter(item => item.tcId !== 'TC-VIEWPORT' && item.verdict !== 'passed')
        .map(item => `${item.tcId}(${item.verdict})`);
      if (extra.length) failures.push(`defect-narrow 出现计划外未通过用例：${extra.join('、')}`);

      const viewport = run.traceability.find(item => item.tcId === 'TC-VIEWPORT');
      const sig = viewport?.signature;
      if (!sig?.narrowOccluded || !sig?.desktopPassed || sig?.narrowRequestCount !== 0) {
        failures.push(`TC-VIEWPORT 窄屏遮挡签名不匹配（实际 ${JSON.stringify(sig)}）`);
      }
      if (!viewport?.fault?.file?.includes('registration.css')) {
        failures.push('窄屏遮挡缺陷未定位到 public/registration.css');
      }
      return { ok: failures.length === 0, reasons: failures };
    },
  },
};

EXPECTED_SIGNATURES.restored = EXPECTED_SIGNATURES.baseline;
const quota = EXPECTED_SIGNATURES['defect-quota'];
const narrow = EXPECTED_SIGNATURES['defect-narrow'];
EXPECTED_SIGNATURES['defect-mixed'] = {
  expectedProductVerdict: 'failed',
  expectedFailedCases: [...quota.expectedFailedCases, ...narrow.expectedFailedCases],
  assertMatch(run) {
    // 各探针只排除另一已知缺陷的用例，额外失败仍然拦截。
    const reasons = [quota, narrow].flatMap((check, index) => {
      const other = index === 0 ? narrow : quota;
      const traceability = run.traceability.filter(row => !other.expectedFailedCases.includes(row.tcId));
      return check.assertMatch({...run, traceability}).reasons;
    });
    return {ok: reasons.length === 0, reasons};
  },
};

export function acCodeOf(criterionText) {
  const match = /^(AC-0*[1-9]\d*)/.exec(String(criterionText ?? '').trim());
  return match ? match[1] : null;
}

export function deriveRouterAcceptance(spec, traceability) {
  const result = {};
  const skippedOrIncompleteModules = {};

  for (const mod of spec.modules) {
    const entries = [];
    const missing = [];
    for (const criterion of mod.acceptance) {
      const acId = acCodeOf(criterion);
      const matchingRows = traceability.filter(row => row.requirements.includes(acId));
      if (!matchingRows.length || matchingRows.some(row => row.verdict !== 'passed' && row.verdict !== 'failed')) {
        missing.push(acId || criterion);
        continue;
      }
      const failedRows = matchingRows.filter(row => row.verdict !== 'passed');
      const verdict = failedRows.length ? 'failed' : 'passed';
      const evidenceRows = failedRows.length ? failedRows : matchingRows;
      const evidenceText = evidenceRows
        .map(row => `${row.tcId}(${row.verdict}): ${row.actual}${row.evidencePaths?.length ? ` [${row.evidencePaths.join(', ')}]` : ''}`)
        .join('；');
      entries.push({
        criterion,
        result: verdict,
        evidence: evidenceText,
      });
    }
    if (missing.length || entries.length !== mod.acceptance.length) {
      skippedOrIncompleteModules[mod.id] = `缺少以下验收项实测，暂缓生成可导入映射：${missing.join('、')}`;
    } else {
      result[mod.id] = entries;
    }
  }
  return { modules: result, incomplete: skippedOrIncompleteModules };
}

export function taskInfo(taskId) {
  for (const list of Object.values(devTasks)) {
    const found = list.find(t => t.id === taskId);
    if (found) return found;
  }
  return null;
}

export { quotaContractV2 };
