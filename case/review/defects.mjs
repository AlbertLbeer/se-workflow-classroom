// 5 号评审台账输入：从 4 号独立验收报告提取两条缺陷，保留责任任务与证据引用。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CASE_ROOT } from '../verify/spec-map.mjs';
import { taskById } from '../dev/tasks.mjs';
import { EXPECTED_SIGNATURES } from '../verify/spec-map.mjs';

export const DEFAULT_SOURCE = join(
  CASE_ROOT, 'records', 'verification', 'run-20261211-215820-65f6', 'verification-report.json',
);

// 分类对齐组 1 review 节点：code_defect / verification_gap / documentation_evidence。
export const DEFECT_CATEGORIES = Object.freeze({
  code_defect: '代码缺陷',
  verification_gap: '测试缺口',
  documentation_evidence: '文档建议',
});

// 顺序即台账编号：与 4 号文档的两个缺陷版一一对应，不按运行时目录顺序变化。
const DEFECT_CATALOG = Object.freeze({
  'defect-quota': {
    id: 'DEF-01',
    title: '名额边界被越过：最后一个名额可被两人占用且满员仍可报名',
  },
  'defect-narrow': {
    id: 'DEF-02',
    title: '窄屏报名按钮被伪元素遮挡，真实点击未发出报名请求',
  },
});

export async function loadVerificationReport(path = DEFAULT_SOURCE) {
  const text = await readFile(path, 'utf8');
  const report = JSON.parse(text);
  if (!report || typeof report !== 'object' || !Array.isArray(report.runs)) {
    throw new Error('验收报告格式无效：缺少 runs 数组');
  }
  return report;
}

// 提取时按 4 号证据归类：实现代码文件→代码缺陷；测试脚本/验收证据缺失→测试缺口；
// 仅需求或说明文档→文档建议。默认归为代码缺陷，不把未核实意见写成建议。
export function classifyDefect(failed) {
  const faults = failed.map(row => row.fault ?? null);
  const faultFiles = faults.map(fault => fault?.file ?? '').filter(Boolean);
  const hasImplementationFault = faultFiles.some(file =>
    /\.(mjs|js|css|html)$/i.test(file) && !/(verify|test|spec)/i.test(file));
  if (hasImplementationFault) return 'code_defect';

  const evidence = failed.flatMap(row => row.evidencePaths ?? []);
  const hasDocOnlyEvidence = evidence.length > 0 && evidence.every(path => /\.(md|txt)$/i.test(path));
  if (hasDocOnlyEvidence) return 'documentation_evidence';
  return 'verification_gap';
}

function passSignatureIndex(runs) {
  const baseline = runs.find(run => run.mode === 'baseline');
  const index = new Map();
  for (const row of baseline?.traceability ?? []) {
    if (row.verdict === 'passed') index.set(row.tcId, row.signature ?? null);
  }
  return index;
}

// 每个失败用例单独记录「实测签名 / 基线通过签名」，供按条复验逐项核对。
export function extractDefects(report, {mixed = false} = {}) {
  const passByTc = passSignatureIndex(report.runs);
  return Object.entries(DEFECT_CATALOG).map(([mode, meta]) => {
    const run = report.runs.find(item => item.mode === (mixed ? 'defect-mixed' : mode));
    if (!run) throw new Error(`验收报告缺少 ${mode} 模式，无法建立缺陷台账`);
    const failed = (run.traceability ?? []).filter(row => row.verdict === 'failed' &&
      (!mixed || EXPECTED_SIGNATURES[mode].expectedFailedCases.includes(row.tcId)));
    if (!failed.length) throw new Error(`${mode} 模式没有失败用例，无法建立缺陷台账`);

    const candidates = [...new Set(failed.map(row => row.fault?.task).filter(Boolean))];
    const targetTask = candidates.length === 1 ? candidates[0] : null;
    const task = targetTask ? taskById(targetTask) : null;
    const cases = failed.map(row => ({
      tcId: row.tcId,
      symptom: row.symptom ?? row.actual ?? '',
      observedSignature: row.signature ?? null,
      expectedPassSignature: passByTc.has(row.tcId) ? passByTc.get(row.tcId) : null,
      fault: row.fault ?? null,
      evidencePaths: [...(row.evidencePaths ?? [])],
    }));
    const category = classifyDefect(failed);

    return {
      id: meta.id,
      title: meta.title,
      mode: run.mode,
      category,
      categoryLabel: DEFECT_CATEGORIES[category],
      sourceRunId: report.runId,
      targetTask,
      targetTitle: task?.title ?? null,
      owner: task?.owner ?? null,
      files: task?.files ? [...task.files] : [],
      ownership: task && candidates.length === 1 ? 'clear' : 'unclear',
      ownershipNote: candidates.length === 1
        ? (task ? null : `责任任务 ${targetTask} 不在 3 号任务基线中`)
        : `责任任务不唯一或缺失：${candidates.join('、') || '无'}`,
      cases,
      evidencePaths: [...new Set(cases.flatMap(item => item.evidencePaths))],
    };
  });
}
