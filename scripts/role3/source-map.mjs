// 三号：本轮 RET-001 的模块文件归属、自检文件和沿用示例文件。
// generated：模块 Agent 本轮交付的产品/验证代码；reused：原样沿用的示例检验与评审资产；
// manual：三号手工补充的启动入口、交付说明与本地确定性执行器。
import {fileURLToPath} from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const EXAMPLE_DIR = fileURLToPath(new URL('../../examples/ret-001/', import.meta.url));
export const DELIVER_DIR = fileURLToPath(new URL('../../deliver/ret-001-v1.0/', import.meta.url));
export const RECORD_DIR = fileURLToPath(new URL('../../docs/ret001-3号/', import.meta.url));

export const MODULE_FILES = Object.freeze({
  M1: [
    'src/contracts/returnDomainContract.js',
    'src/application/returnApplicationService.js',
    'src/infrastructure/inMemoryReturnStore.js',
    'src/api/httpReturnApplicationHandler.js',
  ],
  M2: [
    'src/return_eligibility_evaluator.js',
    'src/application/eligibilityCheckConsumer.js',
  ],
  M3: [
    'src/application/inspectionDecisionService.js',
    'src/infrastructure/inMemoryInspectionStore.js',
    'src/api/httpInspectionDecisionHandler.js',
  ],
  M4: [
    'src/application/refundOrchestrator.js',
    'src/infrastructure/simulatedPaymentProvider.js',
    'src/infrastructure/inMemoryRefundStore.js',
  ],
  M5: [
    'src/api/returnView.js',
    'src/ui/format.js',
    'src/ui/mockApi.js',
    'src/ui/BuyerProgressPage.jsx',
    'src/ui/AgentWorkbench.jsx',
  ],
  M6: [
    'verify/verify.cjs',
    'verify/session.cjs',
    'verify/rollback.cjs',
    'verify/run.cjs',
    'verify/load.cjs',
    'verify/start.cjs',
    'verify/tasks.json',
    'verify/page.jsx',
    'verify/views.mjs',
    'verify/TC5.md',
  ],
});

// 每个模块生成阶段实际运行的自检文件（均来自 examples/ret-001，原样沿用）。
export const MODULE_CHECKS = Object.freeze({
  M1: [
    'checks/unit/returnApplication.TC1.case.js',
    'checks/unit/roles.case.js',
    'checks/integration/contracts.case.mjs',
  ],
  M2: [
    'checks/return_eligibility_evaluator.case.js',
    'checks/unit/local-repairs.case.js',
    'checks/integration/consumer-actual.case.mjs',
  ],
  M3: [
    'checks/inspectionDecision.TC3.case.js',
    'checks/TC3.inspectionDecision.unit.case.js',
    'checks/inspectionDecision.TC3.edge.case.js',
    'checks/integration/TC7.applicationEligibilityInspectionDecision.case.mjs',
    'checks/replay.case.js',
    'checks/review-followup.case.js',
  ],
  M4: [
    'checks/refundOrchestrator.AC07.case.js',
    'checks/refundOrchestrator.AC08.case.js',
    'checks/refundOrchestrator.TC4.case.js',
    'checks/integration/handoff.case.mjs',
    'checks/recovery-extra.case.js',
    'checks/local-chain.case.js',
  ],
  M5: [
    'checks/unit/roles.case.js',
    'checks/verify-review.case.js',
    'checks/local-chain.case.js',
  ],
  M6: [
    'checks/local-chain.case.js',
    'checks/replay.case.js',
  ],
});

// 与示例保持一致、未在本轮重写的验证与评审资产。
export const REUSED_FILES = Object.freeze([
  '.gitignore',
  'README.md',
  'package-lock.json',
  'checks/inspectionDecision.TC3.case.js',
  'checks/inspectionDecision.TC3.edge.case.js',
  'checks/integration/consumer-actual.case.mjs',
  'checks/integration/contracts.case.mjs',
  'checks/integration/handoff.case.mjs',
  'checks/integration/TC7.applicationEligibilityInspectionDecision.case.mjs',
  'checks/local-chain.case.js',
  'checks/recovery-extra.case.js',
  'checks/refundOrchestrator.AC07.case.js',
  'checks/refundOrchestrator.AC08.case.js',
  'checks/refundOrchestrator.helpers.js',
  'checks/refundOrchestrator.TC4.case.js',
  'checks/release/acceptance.case.js',
  'checks/release/chain.case.js',
  'checks/release/evidence.case.js',
  'checks/release/gate.case.js',
  'checks/replay.case.js',
  'checks/return_eligibility_evaluator.case.js',
  'checks/review-followup.case.js',
  'checks/TC3.inspectionDecision.unit.case.js',
  'checks/unit/local-repairs.case.js',
  'checks/unit/returnApplication.TC1.case.js',
  'checks/unit/roles.case.js',
  'checks/verify-review.case.js',
  'review/T14.md',
  'review/T15.md',
  'review/T16.md',
  'review/T17.md',
  'review/T18.md',
  'review/T19.md',
]);

// 三号手工补充或改写的文件。
export const MANUAL_FILES = Object.freeze([
  'start.mjs',
  'start-page.jsx',
  'Start-App.cmd',
  'README-3号交付.md',
  'package.json',
]);

// 本轮交付必须存在的文件；缺失时按任务号报告。
export const REQUIRED_FILES = Object.freeze([
  ...Object.values(MODULE_FILES).flat(),
  ...MANUAL_FILES,
  ...REUSED_FILES,
]);

export function moduleOfFile(path) {
  for (const [moduleId, files] of Object.entries(MODULE_FILES)) {
    if (files.includes(path)) return moduleId;
  }
  return null;
}

export const MODULE_ORDER = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'];
