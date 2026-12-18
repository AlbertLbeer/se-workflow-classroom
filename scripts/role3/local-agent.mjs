// 三号：本机确定性 Agent。按 2 号派发单分角色组装上下文并物化示例实现；
// 生成阶段自检、独立检验、返修重新检验走与真实 Agent 相同的数据结构。
// 无 DeepSeek 密钥时不冒充外部模型：运行记录明确标记 executor.kind=local-deterministic。
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {
  buildModuleHandoff, validateModuleInspection, validateModuleRepair, redactHandoff,
} from '../../module-handoff.mjs';
import {EXAMPLE_DIR, MODULE_FILES} from './source-map.mjs';
import {createCheckWorkspace, overlayFiles, readFileContent, runModuleSelfCheck} from './checks.mjs';

export const M4_TARGET = 'src/application/refundOrchestrator.js';

const M4_LOOKUP_LINES = [
  '      // UNKNOWN / 超时：先查询恢复，再决定；不把 UNKNOWN 计入临时未受理',
  '      const probed = await this._safeLookup(returnId);',
  '      if (probed && probed.state === ProviderRefundState.SUCCESS) {',
  '        return this._markSuccess(returnId, probed, attemptNo);',
  '      }',
];
const M4_BUGGY_LINES = [
  '      // 本轮演示注入缺陷：响应丢失后未查询原指令，直接再次提交退款。',
  '      const probed = await this.provider.refund(returnId, amountFen);',
  '      if (probed && probed.state === ProviderRefundState.SUCCESS) {',
  '        return this._markSuccess(returnId, probed, attemptNo + 1);',
  '      }',
];

export function injectM4Fault(content) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lookup = M4_LOOKUP_LINES.join(eol);
  const buggy = M4_BUGGY_LINES.join(eol);
  if (!content.includes(lookup)) throw new Error('M4 注入点未找到，拒绝静默跳过');
  return content.replace(lookup, buggy);
}

function fileIndex(files) {
  return files.map(file => ({path: file.path, chars: file.content.length}));
}

async function saveJson(directory, name, value) {
  await mkdir(directory, {recursive: true});
  const file = path.join(directory, name);
  await writeFile(file, JSON.stringify(value, null, 2) + '\n');
  return file;
}

export function createLocalModuleAgent({recordDir, workRoot, logDir, onPhase}) {
  const handoffDir = path.join(recordDir, 'handoff');
  return async function runJob(job) {
    const moduleId = job.module.id;
    const attempt = job.attempt;
    const revision = job.module.revision;
    const startedAt = new Date().toISOString();
    const moduleRecord = {
      moduleId, title: job.module.title, attempt, revision, specVersion: job.module.specVersion,
      startedAt, finishedAt: null, executor: {kind: 'local-deterministic', external: false},
      contractInputs: job.contractInputs.map(item => ({moduleId: item.moduleId, revision: item.revision})),
      contractSourceFiles: (job.contractSourceFiles ?? []).map(file => ({moduleId: file.moduleId,
        revision: file.revision, path: file.path})),
      inputFiles: job.inputs.flatMap(input => input.evidence.files.map(file => ({
        moduleId: input.moduleId, revision: input.revision, path: file.path,
      }))),
      phases: [],
      generatedFiles: [],
      inspection: null,
      repair: null,
      finalFiles: [],
      acceptance: [],
    };

    const savePhase = async (phase, input, output, extra = {}) => {
      const redactedInput = redactHandoff(input);
      const redactedOutput = redactHandoff(output);
      const saved = {
        moduleId, attempt, revision, phase, savedAt: new Date().toISOString(),
        redactedFields: [...new Set([...redactedInput.redactedFields, ...redactedOutput.redactedFields])],
        input: redactedInput.value, output: redactedOutput.value, ...extra,
      };
      const fileName = `${moduleId}-${attempt}-${phase}${extra.suffix ?? ''}.json`;
      await saveJson(handoffDir, fileName, saved);
      const phaseRecord = {
        phase, file: 'handoff/' + fileName, digest: extra.digest ?? null,
        inputChars: extra.inputChars ?? null, redactedFields: saved.redactedFields.length,
        summary: extra.summary ?? null, changedPaths: extra.changedPaths ?? null,
      };
      moduleRecord.phases.push(phaseRecord);
      if (onPhase) await onPhase(moduleRecord, phaseRecord, saved);
    };

    const loadModuleFiles = async () => Promise.all(MODULE_FILES[moduleId].map(async relativePath => ({
      path: relativePath, content: await readFileContent(EXAMPLE_DIR, relativePath),
    })));

    const generatedHandoff = buildModuleHandoff(job, 'generate');
    let files = await loadModuleFiles();
    const faultInjected = moduleId === 'M4' && attempt === 1 && job.module.specVersion === 'v1.0';
    if (faultInjected) {
      files = files.map(file => file.path === M4_TARGET
        ? {...file, content: injectM4Fault(file.content)} : file);
    }

    const workspace = path.join(workRoot, `${moduleId}-attempt-${attempt}`);
    await createCheckWorkspace(workspace, EXAMPLE_DIR);
    await overlayFiles(workspace, files);
    let check = await runModuleSelfCheck({module: job.module, workspace, logDir, tag: faultInjected ? 'initial' : 'attempt1'});
    const candidate = {
      summary: faultInjected
        ? `本轮生成 ${moduleId} v${revision} 首版（含演示注入缺陷：响应丢失后直接重试退款），等待独立检验。`
        : `本轮按派发单物化 ${moduleId} v${revision} 的 ${files.length} 个交付文件。`,
      files,
      acceptance: check.acceptance,
    };
    moduleRecord.generatedFiles = files.map(file => ({path: file.path, chars: file.content.length}));
    moduleRecord.faultInjected = faultInjected;
    await savePhase('generate', generatedHandoff.handoff, candidate, {
      digest: generatedHandoff.digest, inputChars: generatedHandoff.chars,
      requiredFiles: generatedHandoff.requiredFiles,
      summary: candidate.summary,
      check: {passed: check.passed, tapFile: path.relative(recordDir, check.logPath).split(path.sep).join('/'),
        failedNames: check.tap.failedNames, tests: check.tap.tests},
    });

    const makeInspection = async (candidateValue, checkValue) => {
      const inspectionHandoff = buildModuleHandoff(job, 'inspect', {candidate: candidateValue});
      const failed = checkValue.tap.failedNames;
      const verdict = checkValue.passed ? 'pass' : 'changes_requested';
      const reason = checkValue.passed
        ? `生成阶段自检全部通过（${checkValue.tap.tests ?? checkValue.tap.entries.length} 项）。`
        : `生成阶段自检失败：${failed.slice(0, 4).join('；')}${failed.length > 4 ? ' 等' : ''}。`;
      const specific = moduleId === 'M4' && faultInjected && candidateValue === candidate;
      const filesOutput = candidateValue.files.map(file => ({
        path: file.path,
        finding: specific && file.path === M4_TARGET
          ? 'AC-07 首轮失败：首次退款已成功但响应丢失后，未先调用 lookup 查询原指令，直接再次 refund；退款调用次数超出一笔。'
          : specific
            ? '该文件本轮未发现与失败断言直接相关的缺陷；保持原内容，返修只应改 ' + M4_TARGET + '。'
            : checkValue.passed
              ? '对照当前 AC 与冻结契约静态复核，未发现该文件的可定位缺陷；模块自检用例通过。'
              : '自检失败但未定位到该文件的逐行依据，保留原内容等待复核。',
      }));
      const inspection = {verdict, reason, files: filesOutput};
      const validated = validateModuleInspection(inspection, inspectionHandoff.handoff.candidate,
        {taskId: job.module.id});
      return {inspectionHandoff, inspection: validated};
    };

    let {inspectionHandoff, inspection} = await makeInspection(candidate, check);
    moduleRecord.inspection = {verdict: inspection.verdict, reason: inspection.reason,
      tapFile: path.relative(recordDir, check.logPath).split(path.sep).join('/')};
    await savePhase('inspect', inspectionHandoff.handoff, inspection, {
      digest: inspectionHandoff.digest, inputChars: inspectionHandoff.chars,
      summary: inspection.reason,
      check: {passed: check.passed, tapFile: path.relative(recordDir, check.logPath).split(path.sep).join('/'),
        failedNames: check.tap.failedNames, tests: check.tap.tests},
    });

    let finalResult = {summary: candidate.summary, files: candidate.files, acceptance: candidate.acceptance};
    if (inspection.verdict === 'changes_requested') {
      const failureEvidence = [{
        source: '生成阶段自检（非独立验收）',
        tapFile: path.relative(recordDir, check.logPath).split(path.sep).join('/'),
        failedTests: check.tap.failedNames,
        reason: inspection.reason,
      }];
      const repairHandoff = buildModuleHandoff(job, 'repair', {
        previous: candidate, inspection, failureEvidence,
        note: '只修复逐文件意见指出的文件；未改动文件保持原内容。',
      });
      const fixed = await loadModuleFiles();
      const repairFiles = fixed.filter(file => file.path === M4_TARGET);
      if (!repairFiles.length) throw new Error('返修目标文件未找到：' + M4_TARGET);
      const repaired = validateModuleRepair({
        summary: '只修复 AC-07：响应丢失后先查询原指令，再决定是否重试；其他文件不变。',
        files: repairFiles,
        acceptance: check.acceptance,
      }, job.module, candidate, {taskId: job.module.id});
      await overlayFiles(workspace, repairFiles);
      const repairedCheck = await runModuleSelfCheck({module: job.module, workspace, logDir, tag: 'repaired'});
      const repairOutput = {
        summary: '只修复 AC-07：响应丢失后先查询原指令，再决定是否重试；其他文件不变。',
        files: repairFiles,
        acceptance: repairedCheck.acceptance,
      };
      const final = validateModuleRepair(repairOutput, job.module, candidate, {taskId: job.module.id});
      moduleRecord.repair = {changedPaths: final.changedPaths, returnedPaths: final.returnedPaths,
        addedPaths: final.addedPaths, unchangedReturned: final.unchangedReturned,
        tapFile: path.relative(recordDir, repairedCheck.logPath).split(path.sep).join('/'),
        failedNamesAfterRepair: repairedCheck.tap.failedNames};
      await savePhase('repair', repairHandoff.handoff, repairOutput, {
        digest: repairHandoff.digest, inputChars: repairHandoff.chars,
        summary: repairOutput.summary, changedPaths: final.changedPaths,
        check: {passed: repairedCheck.passed, tests: repairedCheck.tap.tests,
          tapFile: path.relative(recordDir, repairedCheck.logPath).split(path.sep).join('/')},
      });
      // 返修后必须重新检验，不能直接沿用上一轮结论。
      const recheck = await makeInspection(final, repairedCheck);
      await savePhase('inspect', recheck.inspectionHandoff.handoff, recheck.inspection, {
        suffix: '-recheck', digest: recheck.inspectionHandoff.digest,
        inputChars: recheck.inspectionHandoff.chars, summary: recheck.inspection.reason,
        check: {passed: repairedCheck.passed, tapFile: path.relative(recordDir, repairedCheck.logPath).split(path.sep).join('/'),
          failedNames: repairedCheck.tap.failedNames, tests: repairedCheck.tap.tests},
      });
      if (recheck.inspection.verdict !== 'pass' || !repairedCheck.passed) {
        throw new Error(`${moduleId} 返修后检验仍未通过：${repairedCheck.tap.failedNames.join('；')}`);
      }
      finalResult = {summary: final.summary, files: final.files, acceptance: final.acceptance};
      moduleRecord.inspection = {verdict: recheck.inspection.verdict, reason: recheck.inspection.reason,
        tapFile: path.relative(recordDir, repairedCheck.logPath).split(path.sep).join('/')};
    }

    moduleRecord.finalFiles = fileIndex(finalResult.files);
    moduleRecord.acceptance = finalResult.acceptance;
    moduleRecord.selfCheckPassed = finalResult.acceptance.every(item => item.result === 'passed');
    moduleRecord.finishedAt = new Date().toISOString();
    if (onPhase) await onPhase(moduleRecord, null, null);
    return {dispatch: job.dispatch, result: finalResult};
  };
}
