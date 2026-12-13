// 两种执行模式共用同一套任务、自检与 Router；差异只在执行者结构。
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createProjectRouter, dispatchModule, requestModuleChange, resolveModuleChange} from '../../project-router.mjs';
import {importConfirmedSpec} from '../../travel-spec.mjs';
import {createModuleRunner} from './runner.mjs';
import {changeRequest, quotaContractV1, quotaContractV2} from './tasks.mjs';
import {digest} from './workspace.mjs';

const specUrl = new URL('../spec/campus.confirmed.json', import.meta.url);

function sanitizeEvidence(evidence) {
  if (!evidence) return evidence;
  return {
    ...evidence,
    files: evidence.files.map(file => ({
      path: file.path,
      sha256: file.sha256 ?? digest(file.content),
      bytes: file.bytes ?? Buffer.byteLength(file.content, 'utf8'),
    })),
  };
}

export function sanitizeState(state) {
  const clone = structuredClone(state);
  for (const module of clone.modules) module.evidence = sanitizeEvidence(module.evidence);
  for (const change of clone.changes) {
    change.invalidated = change.invalidated.map(item => ({...item, evidence: sanitizeEvidence(item.evidence)}));
  }
  return clone;
}

function summarizeTasks(moduleRuns) {
  const tasks = moduleRuns.flatMap(moduleRun => moduleRun.tasks.map(task => ({
    moduleId: moduleRun.moduleId,
    revision: moduleRun.revision,
    id: task.id,
    title: task.title,
    owner: task.owner,
    handoff: task.handoff.kind,
    inputs: task.handoff.inputs.length,
    inputBytes: task.handoff.inputs.reduce((n, file) => n + file.bytes, 0),
    contract: task.handoff.contractVersion,
    passed: task.delivery.selfCheck.passedCount,
    total: task.delivery.selfCheck.total,
    status: task.status,
  })));
  return tasks;
}

function totalsOf(record, state) {
  const tasks = summarizeTasks(record.moduleRuns);
  const assertionTotal = tasks.reduce((sum, task) => sum + task.total, 0);
  const assertionPassed = tasks.reduce((sum, task) => sum + task.passed, 0);
  const handoffs = tasks.filter(task => task.inputs > 0).length;
  const files = new Set(state.modules.flatMap(module => module.evidence?.files.map(file => file.path) ?? []));
  const bytes = state.modules.flatMap(module => module.evidence?.files ?? []).reduce((sum, file) => sum + (file.bytes ?? Buffer.byteLength(file.content ?? '', 'utf8')), 0);
  return {
    modules: state.modules.length,
    tasks: tasks.length,
    handoffPackages: tasks.length,
    handoffsWithInputs: handoffs,
    allHandoffFiles: tasks.reduce((sum, task) => sum + task.inputs, 0),
    allHandoffBytes: tasks.reduce((sum, task) => sum + task.inputBytes, 0),
    assertions: assertionTotal,
    assertionsPassed: assertionPassed,
    dispatches: state.events.filter(event => event.type === 'module_dispatched').length,
    moduleFiles: files.size,
    moduleFileBytes: bytes,
    changes: state.changes.length,
  };
}

function collectChange({pending, resolved, finalState, mode}) {
  const change = resolved.changes[0];
  const before = finalState.modules.map(module => {
    const invalidated = change.invalidated.find(item => item.moduleId === module.id);
    return invalidated ? {moduleId: module.id, revision: invalidated.revision, files: sanitizeEvidence(invalidated.evidence).files} : null;
  }).filter(Boolean);
  return {
    id: change.id,
    moduleId: change.moduleId,
    summary: change.summary,
    actor: change.actor,
    proposedAt: pending.events.filter(event => event.type === 'change_requested').at(-1)?.at ?? null,
    beforeContract: quotaContractV1,
    afterContract: change.contract,
    affectedModuleIds: change.affectedModuleIds,
    pendingStatuses: Object.fromEntries(change.affectedModuleIds.map(id => [id, pending.modules.find(module => module.id === id)?.status])),
    decision: change.decision,
    decidedAt: resolved.events.filter(event => event.type === 'change_approved').at(-1)?.at ?? null,
    invalidated: before,
    redelivery: finalState.modules.filter(module => change.affectedModuleIds.includes(module.id)).map(module => ({
      moduleId: module.id,
      revision: module.revision,
      attempt: module.attempts,
      status: module.status,
      files: module.evidence?.files.map(file => ({path: file.path, sha256: file.sha256 ?? digest(file.content)})) ?? [],
      acceptance: module.evidence?.acceptance ?? [],
    })),
    mode,
  };
}

export async function runMode(mode) {
  const spec = JSON.parse(await readFile(specUrl, 'utf8'));
  const normalized = await importConfirmedSpec(spec);
  let state = createProjectRouter(normalized);
  const record = {
    mode,
    modeLabel: mode === 'layered' ? '分层 DEV：模块主 DEV + Worker' : '单 DEV：串行编码与自检',
    generatedAt: new Date().toISOString(),
    executor: {
      kind: 'local-deterministic',
      note: '本机确定性执行器：按任务物化实现文件并运行真实自检，不调用 DeepSeek；Router 中记为 executor=agent（非模拟交付）。',
    },
    spec: {
      project: normalized.project,
      summary: normalized.summary,
      modules: normalized.modules.map(module => ({
        id: module.id,
        title: module.title,
        design: module.design,
        contract: module.contract,
        dependencies: module.dependencies,
        acceptance: module.acceptance,
      })),
      source: normalized.source ?? null,
      reference: normalized.reference ?? null,
    },
    moduleRuns: [],
    change: null,
  };

  const workBase = fileURLToPath(new URL('../.work/', import.meta.url));
  await mkdir(workBase, {recursive: true});
  const workRoot = await mkdtemp(fileURLToPath(new URL(`../.work/${mode}-`, import.meta.url)));
  const runner = createModuleRunner({mode, record, workRoot});
  let complete = false;

  try {
    const dispatch = async moduleId => {
      state = await dispatchModule(state, moduleId, runner, {executor: 'agent'});
      const module = state.modules.find(item => item.id === moduleId);
      assert.equal(module.status, 'completed', `${moduleId} 未通过：${module.error ?? '未知原因'}`);
      return module;
    };

    const d1v1 = await dispatch('D1');
    const d2v1 = await dispatch('D2');
    assert.equal(d1v1.revision, 1);
    assert.equal(d2v1.revision, 1);
    assert.equal(d2v1.evidence.provenance, 'agent');

    const d2TasksV1 = record.moduleRuns.filter(run => run.moduleId === 'D2' && run.revision === 1).flatMap(run => run.tasks);
    const firstHandoffV1 = d2TasksV1[0].handoff;
    assert.ok(firstHandoffV1.inputs.some(file => file.path === 'modules/activity/quota-store.mjs' &&
      (mode !== 'layered' || file.source.startsWith('D1'))),
    'D2-T1 的交接包必须包含 D1 交付的名额存储文件');
    const quotaV1File = firstHandoffV1.inputs.find(file => file.path === 'modules/activity/quota-store.mjs');
    assert.match(quotaV1File.content, /const VERSION = 1;/);
    assert.match(firstHandoffV1.upstreamContracts[0].contract, /quota\.v1/);

    const pending = requestModuleChange(state, {...changeRequest, actor: mode === 'layered' ? changeRequest.actor : '单 DEV'});
    assert.deepEqual(pending.changes[0].affectedModuleIds, ['D1', 'D2']);
    assert.equal(pending.modules.find(module => module.id === 'D1').status, 'suspended');
    assert.equal(pending.modules.find(module => module.id === 'D2').status, 'suspended');

    const resolved = resolveModuleChange(pending, 'CR1', true, {
      actor: '三号（人工审批演练）',
      reason: '确认报名管理同步改造，按 quota.v2 重新交付并重新验收。',
    });
    assert.deepEqual(resolved.modules.map(module => [module.id, module.revision, module.status]),
      [['D1', 2, 'ready'], ['D2', 2, 'waiting']]);

    state = resolved;
    const d1v2 = await dispatch('D1');
    const d2v2 = await dispatch('D2');
    assert.equal(d1v2.revision, 2);
    assert.equal(d2v2.revision, 2);
    assert.deepEqual(d2v2.evidence.files.map(file => file.path).sort(),
      d2v1.evidence.files.map(file => file.path).sort());

    const d2TasksV2 = record.moduleRuns.filter(run => run.moduleId === 'D2' && run.revision === 2).flatMap(run => run.tasks);
    const firstHandoffV2 = d2TasksV2[0].handoff;
    const quotaV2File = firstHandoffV2.inputs.find(file => file.path === 'modules/activity/quota-store.mjs');
    assert.match(quotaV2File.content, /const VERSION = 2;/);
    assert.match(firstHandoffV2.upstreamContracts[0].contract, /quota\.v2/);
    assert.match(d2TasksV2[0].delivery.files.find(file => file.path === 'modules/registration/registration-service.mjs').content,
      /const \{result, remaining\} = reservation;/);

    assert.equal(d1v2.attempts, 2);
    assert.equal(d2v2.attempts, 2);
    assert.equal(state.events.filter(event => event.type === 'module_dispatched').length, 4);

    record.change = collectChange({pending, resolved, finalState: state, mode});
    record.router = sanitizeState(state);
    record.tasks = summarizeTasks(record.moduleRuns);
    record.totals = totalsOf(record, state);
    record.comparison = {
      mode,
      owners: record.moduleRuns.flatMap(run => run.tasks.map(task => task.owner)).filter((value, index, all) => all.indexOf(value) === index),
    };
    complete = true;
    return record;
  } finally {
    if (complete) await rm(workRoot, {recursive: true, force: true});
  }
}

export {quotaContractV1, quotaContractV2};
