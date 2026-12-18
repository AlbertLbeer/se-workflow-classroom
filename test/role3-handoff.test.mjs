import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModuleHandoff, validateModuleInspection, validateModuleRepair, planAssembly,
  redactHandoff, classifyHandoffError, HandoffError, CONTEXT_CHAR_LIMIT,
} from '../module-handoff.mjs';
import {createProjectRouter, requestModuleChange, resolveModuleChange, beginModuleDispatch}
  from '../project-router.mjs';
import {readFile} from 'node:fs/promises';

const moduleSpec = {
  id: 'M4', title: '退款指令与对账', revision: 1, specVersion: 'v1.0',
  design: '只消费已批准的退货，按实付金额创建唯一退款指令。结果不明先查询，再决定是否重试。',
  contract: 'refund(returnId,amountFen) / lookup(returnId) -> {state,providerRef}；按 returnId 去重。',
  acceptance: [
    'AC-07 首次请求已成功但响应丢失时，查询恢复成功结果，渠道只有一笔退款。',
    'AC-08 连续三次明确的临时未受理后转人工，不出现第四次自动提交。',
  ],
  dependencies: ['M3'], contractDependencies: [],
};

function makeJob(overrides = {}) {
  return {
    dispatch: {runId: 'run-1', taskId: 'M4', specVersion: 'v1.0', revision: 1, attempt: 1},
    runId: 'run-1', project: 'RET-001', module: moduleSpec,
    inputs: [{
      moduleId: 'M3', revision: 1,
      contract: 'POST /v1/returns/{id}/decision {decision,reason,version}；批准事件包含 returnId、amountFen、version。',
      evidence: {
        provenance: 'agent', revision: 1, executor: 'agent', specVersion: 'v1.0',
        summary: 'M3 已交付',
        files: [{path: 'src/application/inspectionDecisionService.js', content: 'export const approved = {returnId:"R1",amountFen:12900,version:3};'}],
        acceptance: [{criterion: moduleSpec.acceptance[0], result: 'passed', evidence: 'fixture'}],
      },
    }],
    policyRules: [{id: 'returnWindowHours', moduleId: 'M2', value: 168, unit: '小时', acceptanceId: 'AC-03'}],
    contractInputs: [], source: {specId: 'RET-001', version: 'v1.0'}, reference: {scope: '模拟支付'},
    attempt: 1, executor: 'agent', provenance: 'agent', ...overrides,
  };
}

const candidate = {
  summary: 'M4 首轮实现',
  files: [
    {path: 'src/application/refundOrchestrator.js', content: 'export function refund() { return "lost"; }'},
    {path: 'src/infrastructure/simulatedPaymentProvider.js', content: 'export function lookup() { return "ok"; }'},
  ],
  acceptance: moduleSpec.acceptance.map(criterion => ({criterion, result: 'passed', evidence: 'generator self-check'})),
};

test('生成端收到当前 AC、冻结契约、业务规则、前置全文和必需文件清单', () => {
  const {handoff, requiredFiles} = buildModuleHandoff(makeJob(), 'generate');
  assert.equal(handoff.module.id, 'M4');
  assert.deepEqual(handoff.module.acceptance, moduleSpec.acceptance);
  assert.equal(handoff.module.contract, moduleSpec.contract);
  assert.equal(handoff.module.design, moduleSpec.design);
  assert.equal(handoff.policyRules[0].value, 168);
  assert.equal(handoff.inputs[0].evidence.files[0].content.includes('amountFen'), true);
  assert.equal(handoff.inputs[0].evidence.files[0].sha256.startsWith('sha256:'), true);
  assert.deepEqual(requiredFiles.map(item => item.path), ['src/application/inspectionDecisionService.js']);
  assert.equal(handoff.handoff.role, 'generator');
});

test('检验端拿到同一 AC 与候选文件全文和准确路径；返修端拿到原文件、逐文件意见和失败证据', () => {
  const inspect = buildModuleHandoff(makeJob(), 'inspect', {candidate}).handoff;
  assert.deepEqual(inspect.module.acceptance, moduleSpec.acceptance);
  assert.deepEqual(inspect.candidate.files.map(file => file.path), candidate.files.map(file => file.path));
  assert.equal(inspect.candidate.files[0].content, candidate.files[0].content);
  assert.equal(inspect.candidate.files[0].sha256.startsWith('sha256:'), true);
  assert.equal(inspect.handoff.role, 'inspector');

  const inspection = {
    verdict: 'changes_requested', reason: 'AC-07 响应丢失后没有先查询原指令',
    files: candidate.files.map((file, index) => ({path: file.path,
      finding: index === 0 ? '未调用 lookup，直接再次 refund。' : '查询接口实现未见问题。'})),
  };
  const repair = buildModuleHandoff(makeJob(), 'repair', {
    previous: candidate, inspection, failureEvidence: [{test: 'TC4-AC07-01', detail: 'refund calls=2, lookup=0'}],
  }).handoff;
  assert.equal(repair.handoff.role, 'repairer');
  assert.deepEqual(repair.previous.files, candidate.files.map(file => ({
    ...file, chars: file.content.length, sha256: repair.previous.files.find(item => item.path === file.path).sha256,
  })));
  assert.equal(repair.inspection.verdict, 'changes_requested');
  assert.equal(repair.inspection.files[0].finding.includes('lookup'), true);
  assert.equal(repair.failureEvidence[0].detail.includes('refund calls=2'), true);
  assert.deepEqual(repair.module.acceptance, moduleSpec.acceptance);
});

test('检验格式必须逐一覆盖候选路径，缺项、重复、未知路径和空理由都被拒绝', () => {
  const files = candidate.files.map(file => ({path: file.path, finding: '已核对 ' + file.path}));
  const good = {verdict: 'pass', reason: '满足 AC', files};
  assert.deepEqual(validateModuleInspection(good, candidate, {taskId: 'M4'}), good);
  for (const invalid of [
    {files: []},
    {files: [files[0], files[0]]},
    {files: [files[0], {path: 'src/other.js', finding: '前置文件'}]},
    {reason: ' '},
    {verdict: 'ok'},
    {files: [files[0], {path: files[1].path, finding: ''}]},
  ]) {
    assert.throws(() => validateModuleInspection({...good, ...invalid}, candidate, {taskId: 'M4'}),
      error => error instanceof HandoffError && error.category === 'INVALID_FORMAT' && /M4/.test(error.message));
  }
});

test('返修只覆盖变动文件，未改动文件保持原样，且仍需提交全部 AC 自检', () => {
  const fixed = {...candidate, files: [
    {path: candidate.files[0].path, content: 'export function refund() { return "lookup-first"; }'},
    {path: candidate.files[1].path, content: candidate.files[1].content},
  ], acceptance: moduleSpec.acceptance.map(criterion => ({criterion, result: 'passed', evidence: ' repaired'})), summary: '修复 M4'};
  const result = validateModuleRepair(fixed, moduleSpec, candidate, {taskId: 'M4'});
  assert.deepEqual(result.changedPaths, [candidate.files[0].path]);
  assert.deepEqual(result.unchangedReturned, [candidate.files[1].path]);
  assert.equal(result.files[1].content, candidate.files[1].content);
  assert.throws(() => validateModuleRepair({...fixed, files: [fixed.files[0], fixed.files[0]]}, moduleSpec, candidate, {taskId: 'M4'}),
    error => error.category === 'INVALID_PATH' && /M4/.test(error.message));
  assert.throws(() => validateModuleRepair({...fixed, acceptance: fixed.acceptance.slice(0, 1)}, moduleSpec, candidate, {taskId: 'M4'}),
    error => error.category === 'INVALID_FORMAT');
});

test('组装计划报出路径冲突和缺失文件的任务号，返修增量只改目标文件', () => {
  const deliveries = [
    {taskId: 'M1', revision: 1, files: [{path: 'src/a.js', content: 'one'}, {path: 'src/shared.js', content: 'same'}]},
    {taskId: 'M2', revision: 1, files: [{path: 'src/shared.js', content: 'same'}, {path: 'src/b.js', content: 'two'}]},
  ];
  const planned = planAssembly(deliveries, {
    repairs: [{taskId: 'M2', files: [{path: 'src/b.js', content: 'two-fixed'}]}],
    required: [{path: 'src/a.js', taskId: 'M1'}, {path: 'src/b.js', taskId: 'M2'}],
  });
  assert.equal(planned.files.find(file => file.path === 'src/b.js').content, 'two-fixed');
  assert.equal(planned.files.find(file => file.path === 'src/a.js').content, 'one');
  assert.equal(planned.files.find(file => file.path === 'src/shared.js').sharedWith.includes('M2'), true);
  assert.deepEqual(planned.repairChanges, [{taskId: 'M2', path: 'src/b.js', action: 'replaced'}]);
  assert.throws(() => planAssembly([
    {taskId: 'M1', files: [{path: 'src/dup.js', content: 'one'}]},
    {taskId: 'M3', files: [{path: 'src/dup.js', content: 'other'}]},
  ]), error => error.category === 'PATH_CONFLICT' && error.taskId === 'M3' && /M1/.test(error.message));
  assert.throws(() => planAssembly(deliveries, {required: [{path: 'src/missing.js', taskId: 'M4'}]}),
    error => error.category === 'MISSING_FILE' && error.taskId === 'M4' && /src\/missing\.js/.test(error.message));
});

test('上下文过长、缺契约、错路径、格式错误和旧版本分别归因并给出处理动作', () => {
  assert.throws(() => buildModuleHandoff(makeJob(), 'generate', {limit: 100}), error =>
    error.category === 'CONTEXT_TOO_LONG' && error.taskId === 'M4' && /M4/.test(error.message));
  assert.throws(() => buildModuleHandoff(makeJob({module: {...moduleSpec, contract: ''}}), 'generate'), error =>
    error.category === 'MISSING_CONTRACT' && error.taskId === 'M4');
  assert.throws(() => buildModuleHandoff(makeJob({inputs: [{moduleId: 'M3', revision: 1, evidence: {
    files: [{path: '../secret.js', content: 'x'}]}}]}), 'generate'), error =>
    error.category === 'INVALID_PATH' && error.taskId === 'M4');
  const wrongFormat = {...candidate, files: []};
  assert.throws(() => buildModuleHandoff(makeJob(), 'inspect', {candidate: wrongFormat}), error =>
    error.category === 'INVALID_FORMAT');
  const stale = classifyHandoffError(new Error('回包运行、任务或版本不匹配，交付已拒绝'), makeJob());
  assert.equal(stale.category, 'STALE_REVISION');
  assert.equal(stale.taskId, 'M4');
  assert.match(stale.action, /旧轮次/);
  assert.equal(CONTEXT_CHAR_LIMIT >= 200000, true);
});

test('CR-01 批准的 240 小时规则会随 M2 重派单进入三号交接包', async () => {
  const spec = JSON.parse(await readFile(new URL('../examples/ret-001-router-spec.json', import.meta.url)));
  let state = createProjectRouter(spec, {mode: 'agent'});
  state = requestModuleChange(state, {moduleId: 'M2', ruleId: 'returnWindowHours', value: 240,
    summary: 'CR-01：仅新申请延长至 240 小时'});
  state = resolveModuleChange(state, 'CR1', true, {reason: '仅新申请使用 240 小时'});
  const {job} = beginModuleDispatch(state, 'M2', {executor: 'agent'});
  const {handoff} = buildModuleHandoff(job, 'generate');
  assert.equal(handoff.module.acceptance[0].includes('240 小时'), true);
  assert.equal(handoff.module.design.includes('240 小时'), true);
  assert.equal(handoff.policyRules.find(rule => rule.id === 'returnWindowHours').value, 240);
  assert.equal(handoff.module.specVersion, 'v1.1');
  assert.equal(handoff.handoff.phase, 'generate');
});

test('交接记录脱敏模型密钥、认证头和支付凭据，同时保留代码正文供复核', () => {
  const record = {
    apiKey: 'sk-abcdefghijklmnopqrstuvwxyz',
    authorization: 'Bearer abc.def.ghi',
    nested: {password: 'hidden', note: '使用 sk-1234567890abcdef 作为测试密钥'},
    module: {id: 'M4', contract: moduleSpec.contract},
    files: [{path: 'src/a.js', content: 'const apiKey = "sk-should-not-leak-123456";'}],
  };
  const {value, redactedFields} = redactHandoff(record);
  assert.equal(value.apiKey, '[REDACTED]');
  assert.equal(value.authorization, '[REDACTED]');
  assert.equal(value.nested.password, '[REDACTED]');
  assert.equal(value.nested.note.includes('sk-1234567890abcdef'), false);
  assert.equal(value.files[0].content.includes('sk-should-not-leak-123456'), false);
  assert.equal(value.module.contract, moduleSpec.contract);
  assert.ok(redactedFields.length >= 4);
  assert.equal(JSON.stringify(record).includes('sk-abcdefghijklmnopqrstuvwxyz'), true);
});
