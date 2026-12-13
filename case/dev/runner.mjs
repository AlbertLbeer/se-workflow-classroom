// 模块执行器：单 DEV 串行或「主 DEV + Worker」分层执行，产出 Router 需要的交付证据。
import {join} from 'node:path';
import {runCheck} from './checks.mjs';
import {acceptanceTasks, moduleUpstream, modules, taskById, tasks} from './tasks.mjs';
import {digest, putFiles, putTaskFiles, readWorkspaceFiles, resetWorkspace} from './workspace.mjs';

const mainDevName = moduleId => modules.find(module => module.id === moduleId)?.mainDev ?? `${moduleId} 主 DEV`;

function describe(files) {
  return files.map(file => ({
    path: file.path,
    sha256: file.sha256 ?? digest(file.content),
    bytes: file.bytes ?? Buffer.byteLength(file.content, 'utf8'),
  }));
}

function now() {
  return new Date().toISOString();
}

function basenameOf(workspace) {
  return workspace.split(/[\\/]/).slice(-1)[0];
}

export function createModuleRunner({mode, record, workRoot}) {
  return async function runModule(job) {
    const {module} = job;
    const moduleId = module.id;
    const revision = module.revision;
    const moduleTasks = tasks[moduleId];
    const ownerName = mainDevName(moduleId);
    const workspace = join(workRoot, `${mode}-${moduleId}-v${revision}`);
    await resetWorkspace(workspace);

    const moduleRecord = {
      moduleId,
      moduleTitle: module.title,
      revision,
      mode,
      workspace: basenameOf(workspace),
      startedAt: now(),
      finishedAt: null,
      dispatch: {
        attempt: job.attempt,
        executor: job.executor,
        provenance: job.provenance,
        inputs: job.inputs.map(input => ({
          moduleId: input.moduleId,
          revision: input.revision,
          contract: input.contract,
          files: describe(input.evidence.files),
        })),
        contractInputs: job.contractInputs ?? [],
      },
      upstream: [],
      mainDev: [],
      tasks: [],
      review: null,
      selfCheck: null,
      evidenceSummary: null,
    };

    let upstream = null;
    const upstreamPaths = new Set();
    if (moduleUpstream[moduleId]) {
      upstream = job.inputs.find(input => input.moduleId === moduleUpstream[moduleId]);
      if (!upstream) throw new Error(`${moduleId} 缺少 ${moduleUpstream[moduleId]} 的模块交付`);
      await putFiles(workspace, upstream.evidence.files);
      for (const file of upstream.evidence.files) upstreamPaths.add(file.path);
      moduleRecord.upstream.push({
        moduleId: upstream.moduleId,
        revision: upstream.revision,
        contract: upstream.contract,
        files: describe(upstream.evidence.files),
        acceptance: upstream.evidence.acceptance,
      });
    }

    const layered = mode === 'layered';
    if (layered) {
      moduleRecord.mainDev.push({
        actor: ownerName,
        action: '接收模块任务',
        detail: `${moduleId} ${module.title} v${revision}：${module.acceptance.length} 条验收，${moduleTasks.length} 个子任务。`,
      });
      if (moduleId === 'D1') {
        moduleRecord.mainDev.push({actor: ownerName, action: '冻结名额契约', detail: module.contract});
      } else {
        moduleRecord.mainDev.push({
          actor: ownerName,
          action: '接收 D1 交付',
          detail: `D1 v${upstream.revision}，${upstream.evidence.files.length} 个文件；报名模块只通过 quota 接口占用名额。`,
        });
      }
      moduleRecord.mainDev.push({
        actor: ownerName,
        action: '派发 Worker',
        detail: moduleTasks.map(task => `${task.id} ${task.title}（${task.owner}）`).join('；'),
      });
    }

    for (const task of moduleTasks) {
      const startedAt = now();
      const started = Date.now();
      const handoff = await buildHandoff({task, moduleId, revision, mode, job, workspace, upstream, upstreamPaths});
      await putTaskFiles(workspace, task, revision);
      const check = await runCheck(task.id, {workspace, revision, contract: module.contract, mode, task});
      const deliveryFiles = await readWorkspaceFiles(workspace, {only: task.files});
      const summary = `${task.id} ${task.title}：交付 ${deliveryFiles.length} 个文件，自检 ${check.passedCount}/${check.total} 条通过。`;
      moduleRecord.tasks.push({
        id: task.id,
        title: task.title,
        owner: layered ? task.owner : '单 DEV',
        status: check.passed ? 'completed' : 'failed',
        startedAt,
        finishedAt: now(),
        durationMs: Date.now() - started,
        handoff,
        delivery: {summary, files: deliveryFiles, selfCheck: check},
      });
    }

    if (layered) {
      const owned = new Set(moduleTasks.flatMap(task => task.files));
      const workspaceFiles = await readWorkspaceFiles(workspace);
      const outOfScope = workspaceFiles.map(file => file.path).filter(path => !owned.has(path) && !upstreamPaths.has(path));
      const failedTasks = moduleRecord.tasks.filter(task => task.status !== 'completed');
      const findings = moduleRecord.tasks.map(task => ({
        taskId: task.id,
        passed: task.status === 'completed',
        detail: `交付 ${task.delivery.files.length} 个文件；自检 ${task.delivery.selfCheck.passedCount}/${task.delivery.selfCheck.total} 条断言通过；输入 ${task.handoff.inputs.length} 个文件。`,
      }));
      findings.push({
        taskId: 'scope',
        passed: outOfScope.length === 0,
        detail: outOfScope.length ? `发现任务文件清单之外的文件：${outOfScope.join('、')}` : '交付文件都在任务声明的文件清单内。',
      });
      const verdict = findings.every(finding => finding.passed) ? '通过' : '退回';
      moduleRecord.review = {actor: ownerName, verdict, findings};
      moduleRecord.mainDev.push({
        actor: ownerName,
        action: '复核 Worker 交付',
        detail: `${verdict}：${failedTasks.length ? failedTasks.map(task => task.id).join('、') + ' 自检未通过' : '所有 Worker 交付与任务清单一致'}。`,
      });
    }

    const lastTask = moduleTasks[moduleTasks.length - 1];
    const integration = await runCheck(lastTask.id, {
      workspace,
      revision,
      contract: module.contract,
      mode,
      task: lastTask,
    });
    moduleRecord.selfCheck = integration;
    if (layered) {
      moduleRecord.mainDev.push({
        actor: ownerName,
        action: '模块集成自检',
        detail: `重跑 ${lastTask.id}：${integration.passedCount}/${integration.total} 条断言通过。`,
      });
    }

    const allChecksPassed = moduleRecord.tasks.every(task => task.status === 'completed') && integration.passed;
    const ownedPaths = moduleTasks.flatMap(task => task.files);
    const files = await readWorkspaceFiles(workspace, {only: ownedPaths});
    const acceptance = module.acceptance.map(criterion => {
      const criterionId = (criterion.match(/^AC-\d+/) ?? [])[0];
      const related = moduleRecord.tasks.filter(task => acceptanceTasks[criterionId]?.includes(task.id));
      const failed = related.flatMap(task => task.delivery.selfCheck.assertions.filter(assertion => !assertion.passed));
      const evidence = related.length
        ? related.map(task => `${task.id}「${task.title}」自检：${task.delivery.selfCheck.assertions
          .map(assertion => `${assertion.passed ? '✓' : '✗'} ${assertion.name}${assertion.detail ? `（${assertion.detail}）` : ''}`)
          .join('；')}`).join('\n')
        : '没有登记对应任务';
      return {criterion, result: failed.length ? 'failed' : 'passed', evidence};
    });

    moduleRecord.finishedAt = now();
    moduleRecord.evidenceSummary = `${moduleId} ${module.title} v${revision}：${layered ? `主 DEV + ${moduleTasks.length} 个 Worker` : '单 DEV 串行'}完成 ${moduleTasks.length} 项任务，交付 ${files.length} 个文件，自检合计 ${moduleRecord.tasks.reduce((sum, task) => sum + task.delivery.selfCheck.total, 0)} 条断言，${allChecksPassed ? '全部通过' : '存在失败'}。`;
    record.moduleRuns.push(moduleRecord);

    return {
      summary: moduleRecord.evidenceSummary,
      files: files.map(file => ({path: file.path, content: file.content})),
      acceptance,
    };
  };
}

async function buildHandoff({task, moduleId, revision, mode, job, workspace, upstream, upstreamPaths}) {
  let inputs;
  if (mode === 'layered') {
    const paths = new Set();
    const closure = new Set();
    const visit = id => {
      if (closure.has(id)) return;
      closure.add(id);
      for (const dependency of taskById(id).dependsOn) visit(dependency);
    };
    for (const dependency of task.dependsOn) visit(dependency);
    for (const id of closure) {
      for (const file of taskById(id).files) paths.add(file);
    }
    if (upstream) {
      if (!Array.isArray(task.upstreamFiles)) throw new Error(`${task.id} 未声明跨模块输入`);
      for (const path of task.upstreamFiles) {
        if (!upstreamPaths.has(path)) throw new Error(`${task.id} 缺少上游文件 ${path}`);
        paths.add(path);
      }
    }
    inputs = (await readWorkspaceFiles(workspace, {only: [...paths]})).map(file => ({
      ...file,
      source: upstreamPaths.has(file.path) ? `${upstream.moduleId} 模块交付 v${upstream.revision}` : '同模块上游任务',
    }));
  } else {
    inputs = (await readWorkspaceFiles(workspace)).map(file => ({...file, source: '单 DEV 累计上下文'}));
  }

  return {
    kind: mode === 'layered' ? 'task-handoff' : 'cumulative-context',
    taskId: task.id,
    revision,
    contractVersion: `v${revision}`,
    contract: job.module.contract,
    upstreamContracts: upstream
      ? [{moduleId: upstream.moduleId, revision: upstream.revision, contract: upstream.contract}]
      : [],
    instructions: task.instructions[revision] ?? task.instructions[1],
    acceptance: task.acceptance,
    boundaries: [...task.boundaries, ...(job.reference?.boundaries ?? [])],
    reference: job.reference ?? null,
    inputs: inputs.map(file => ({
      path: file.path,
      source: file.source,
      sha256: file.sha256,
      bytes: file.bytes,
      content: file.content,
    })),
  };
}
