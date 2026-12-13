import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ACCEPTANCE_ORDER, DEFECT_PATCHES, DEMO_MODE_ORDER, MODE_DESCRIPTIONS } from '../demo-defects/registry.mjs';
import { runApiSuite } from './api-suite.mjs';
import { findBrowserExecutable, launchHeadlessBrowser } from './browser.mjs';
import { runE2eSuite } from './e2e-suite.mjs';
import {
  CASE_ROOT,
  EXPECTED_SIGNATURES,
  FIXED_CASES,
  REPO_ROOT,
  deriveRouterAcceptance,
  loadConfirmedSpec,
} from './spec-map.mjs';
import {
  DEFAULT_WORK_ROOT,
  captureGitCommit,
  cleanupRunWorkRoot,
  prepareModeWorkspace,
} from './workspace.mjs';

const ALLOWED_MODES = new Set(['all', 'acceptance', ...DEMO_MODE_ORDER]);

export function createRunId() {
  const now = new Date();
  const p = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const suffix = randomBytes(2).toString('hex');
  return `run-${stamp}-${suffix}`;
}

const CASE_REQUIREMENTS = {
  'TC-DISPLAY': { api: true, e2e: true },
  'TC-LAST-SEAT': { api: true, e2e: false },
  'TC-DUPLICATE': { api: true, e2e: true },
  'TC-FULL': { api: true, e2e: true },
  'TC-EXPORT': { api: true, e2e: true },
  'TC-VIEWPORT': { api: false, e2e: true },
};

function combineCase({ meta, apiRes, e2eRes, extraEvidence = [] }) {
  const req = CASE_REQUIREMENTS[meta.tcId] ?? { api: Boolean(apiRes), e2e: Boolean(e2eRes) };
  const hasApi = Boolean(apiRes);
  const hasE2e = Boolean(e2eRes);
  if ((req.api && !hasApi) || (req.e2e && !hasE2e)) {
    const missingParts = [
      ...(req.api && !hasApi ? ['API'] : []),
      ...(req.e2e && !hasE2e ? ['E2E'] : []),
    ];
    return {
      ...meta,
      operation: [apiRes?.operation, e2eRes?.operation].filter(Boolean).join('；') || meta.title,
      expected: [apiRes?.expected, e2eRes?.expected].filter(Boolean).join('；') || '必须完成全部端到端与接口验证',
      actual: `未完成（缺少 ${missingParts.join(' 与 ')} 执行结果）`,
      verdict: 'not_run',
      symptom: `${missingParts.join('/')} 套件未执行或中断`,
      fault: null,
      rootCause: null,
      signature: null,
      evidencePaths: extraEvidence,
    };
  }

  const passed = (!hasApi || apiRes.passed) && (!hasE2e || e2eRes.passed);
  const partsOp = [apiRes?.operation, e2eRes?.operation].filter(Boolean);
  const partsExp = [apiRes?.expected, e2eRes?.expected].filter(Boolean);
  const partsAct = [apiRes?.actual, e2eRes?.actual].filter(Boolean);

  const failingPart = (hasApi && !apiRes.passed) ? apiRes : (hasE2e && !e2eRes.passed) ? e2eRes : null;
  const evidenceSet = new Set([
    ...extraEvidence,
    ...(apiRes?.evidencePaths ?? []),
    ...(e2eRes?.evidencePaths ?? []),
  ]);

  return {
    ...meta,
    operation: partsOp.join('；'),
    expected: partsExp.join('；'),
    actual: partsAct.join('；'),
    verdict: passed ? 'passed' : 'failed',
    symptom: failingPart?.symptom ?? null,
    fault: failingPart?.fault ?? null,
    rootCause: failingPart?.rootCause ?? null,
    signature: failingPart?.signature ?? apiRes?.signature ?? e2eRes?.signature ?? null,
    evidencePaths: [...evidenceSet],
    details: {
      ...(apiRes?.details ? { api: apiRes.details } : {}),
      ...(e2eRes?.details ? { e2e: e2eRes.details } : {}),
    },
  };
}

function buildTraceability({ apiResult, e2eResult }) {
  const apiByTc = apiResult?.resultsByTcId ?? {};
  const e2eByTc = e2eResult?.resultsByTcId ?? {};
  const baseLogs = [apiResult?.apiLogRel, e2eResult?.browserLogRel].filter(Boolean);

  return FIXED_CASES.map(meta => {
    const apiRes = apiByTc[meta.tcId] ?? null;
    const e2eRes = e2eByTc[meta.tcId] ?? null;
    const extraEvidence = [];
    if (apiRes && apiResult?.apiLogRel) extraEvidence.push(apiResult.apiLogRel);
    if (e2eRes && e2eResult?.browserLogRel) extraEvidence.push(e2eResult.browserLogRel);
    if (!extraEvidence.length && baseLogs.length) extraEvidence.push(baseLogs[0]);
    return combineCase({ meta, apiRes, e2eRes, extraEvidence });
  });
}

async function runSingleMode({
  runId,
  mode,
  spec,
  browserExecutable,
  runDir,
  workRoot,
  log,
}) {
  const startedAt = new Date().toISOString();
  const modeDir = join(runDir, mode);
  const modeRelDir = mode;
  await mkdir(modeDir, { recursive: true });

  const profileDir = await mkdtemp(join(tmpdir(), `campus-verify-profile-${mode}-`));
  let workspace = null;
  let browser = null;
  let apiResult = null;
  let e2eResult = null;
  let browserVersion = null;
  let modeError = null;
  const cleanupErrors = [];
  let browserCloseInfo = {
    terminationConfirmed: false,
    exitCode: null,
    profileRemoved: false,
  };
  let workspaceCleanup = {
    workspaceRemoved: false,
    workspaceDir: null,
    error: null,
  };

  try {
    log(`[${mode}] 准备隔离副本并验证补丁片段...`);
    workspace = await prepareModeWorkspace({
      runId,
      mode,
      patches: DEFECT_PATCHES[mode],
      workRoot,
    });
    log(`[${mode}] 隔离副本就绪 (${workspace.fileDigests.length} 个文件，补丁 ${workspace.patches.length} 项)`);

    const serverMod = await workspace.loadServerModule();
    log(`[${mode}] 启动无头浏览器: ${browserExecutable}`);
    browser = await launchHeadlessBrowser({
      executable: browserExecutable,
      profileDir,
    });
    browserVersion = browser.browserVersion;

    log(`[${mode}] 执行 API 黑盒套件...`);
    apiResult = await runApiSuite({
      createCampusServer: serverMod.createCampusServer,
      modeDir,
      modeRelDir,
    });

    log(`[${mode}] 执行无头浏览器 E2E 与双视口套件...`);
    e2eResult = await runE2eSuite({
      createCampusServer: serverMod.createCampusServer,
      browser,
      modeDir,
      modeRelDir,
    });
  } catch (err) {
    modeError = err;
    log(`[${mode}] 执行异常: ${err?.stack ?? err?.message ?? String(err)}`);
  } finally {
    if (browser) {
      try {
        browserCloseInfo = await browser.close();
      } catch (err) {
        cleanupErrors.push(`浏览器关闭异常: ${err?.message ?? String(err)}`);
      }
    }
    if (existsSync(profileDir)) {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      if (!existsSync(profileDir)) {
        browserCloseInfo.profileRemoved = true;
      } else {
        cleanupErrors.push(`临时浏览器配置目录未删净: ${profileDir}`);
      }
    } else if (!browser) {
      browserCloseInfo.profileRemoved = true;
    }

    if (workspace) {
      workspaceCleanup = await workspace.cleanup();
      if (!workspaceCleanup.workspaceRemoved) {
        cleanupErrors.push(`隔离副本清理失败: ${workspaceCleanup.error ?? workspaceCleanup.workspaceDir}`);
      }
    } else {
      workspaceCleanup.workspaceRemoved = true;
    }
  }

  const traceability = buildTraceability({ apiResult, e2eResult });
  const missingEvidenceFiles = [];
  for (const row of traceability) {
    for (const rel of row.evidencePaths ?? []) {
      if (!existsSync(join(runDir, rel))) {
        missingEvidenceFiles.push(rel);
      }
    }
  }
  const missingScreenshots = e2eResult?.missingScreenshots ?? [];
  const unexpected5xx = apiResult?.unexpected5xx ?? [];
  const v2Passed = Boolean(apiResult?.v2Compatibility?.passed);

  const notRunCount = traceability.filter(r => r.verdict === 'not_run').length;
  const failedCount = traceability.filter(r => r.verdict === 'failed').length;
  const passedCount = traceability.filter(r => r.verdict === 'passed').length;

  const productVerdict =
    !modeError &&
    notRunCount === 0 &&
    failedCount === 0 &&
    v2Passed &&
    unexpected5xx.length === 0 &&
    missingScreenshots.length === 0 &&
    missingEvidenceFiles.length === 0
      ? 'passed'
      : 'failed';

  const routerAcceptance = deriveRouterAcceptance(spec, traceability);
  const sigEvaluator = EXPECTED_SIGNATURES[mode];
  const expectedSignatureMatch = sigEvaluator
    ? sigEvaluator.assertMatch({ mode, productVerdict, traceability })
    : { ok: false, reasons: [`缺少模式 ${mode} 的预期签名定义`] };

  if (modeError) {
    expectedSignatureMatch.ok = false;
    expectedSignatureMatch.reasons = [
      ...(expectedSignatureMatch.reasons ?? []),
      `模式执行中断：${modeError.message}`,
    ];
  }
  if (unexpected5xx.length) {
    expectedSignatureMatch.ok = false;
    expectedSignatureMatch.reasons.push(`出现 ${unexpected5xx.length} 次意外 HTTP 5xx 响应`);
  }
  if (missingScreenshots.length || missingEvidenceFiles.length) {
    expectedSignatureMatch.ok = false;
    expectedSignatureMatch.reasons.push(
      `缺失证据文件：${[...new Set([...missingScreenshots, ...missingEvidenceFiles])].join('、')}`,
    );
  }

  const tempDownloadsRemoved = e2eResult ? Boolean(e2eResult.tempDownloadsRemoved) : true;
  if (!tempDownloadsRemoved) {
    cleanupErrors.push('下载暂存目录未完全清理');
  }
  const allCleaned = Boolean(
    workspaceCleanup.workspaceRemoved &&
    (!browser || browserCloseInfo.terminationConfirmed) &&
    browserCloseInfo.profileRemoved &&
    tempDownloadsRemoved &&
    cleanupErrors.length === 0,
  );

  const finishedAt = new Date().toISOString();
  log(`[${mode}] 完成: productVerdict=${productVerdict}, signatureOk=${expectedSignatureMatch.ok}, allCleaned=${allCleaned}`);

  return {
    mode,
    modeDescription: MODE_DESCRIPTIONS[mode] ?? mode,
    browserVersion,
    startedAt,
    finishedAt,
    productVerdict,
    expectedSignatureMatch: {
      expectedProductVerdict: sigEvaluator?.expectedProductVerdict ?? null,
      expectedFailedCases: sigEvaluator?.expectedFailedCases ?? [],
      ...expectedSignatureMatch,
    },
    observedContractVersion: apiResult?.observedContractVersion ?? 2,
    v2Compatibility: apiResult?.v2Compatibility ?? { passed: false, checks: [] },
    patches: workspace?.patches ?? [],
    fileDigests: workspace?.fileDigests ?? [],
    cleanup: {
      workspaceRemoved: workspaceCleanup.workspaceRemoved,
      workspaceDir: workspaceCleanup.workspaceDir,
      browserTerminationConfirmed: browserCloseInfo.terminationConfirmed,
      browserExitCode: browserCloseInfo.exitCode,
      browserProfileRemoved: browserCloseInfo.profileRemoved,
      tempDownloadsRemoved,
      allCleaned,
      errors: cleanupErrors,
    },
    summaryCounts: {
      totalCases: traceability.length,
      passedCases: passedCount,
      failedCases: failedCount,
      notRunCases: notRunCount,
    },
    traceability,
    visualTelemetry: e2eResult?.visualTelemetry ?? [],
    routerAcceptance,
    artifacts: {
      apiLog: apiResult?.apiLogRel ?? '',
      browserLog: e2eResult?.browserLogRel ?? '',
      downloads: e2eResult?.downloads ?? [],
      screenshots: e2eResult?.screenshots ?? [],
    },
    diagnostics: {
      modeError: modeError ? { code: modeError.code ?? 'E_MODE_ERROR', message: modeError.message } : null,
      unexpected5xxCount: unexpected5xx.length,
      missingEvidenceFiles,
    },
  };
}

export async function runVerification({
  mode = 'all',
  browserPath,
  simulateMissingBrowser = false,
  writeArtifacts = true,
  runId = createRunId(),
  recordsRoot = join(CASE_ROOT, 'records', 'verification'),
  workRoot = DEFAULT_WORK_ROOT,
} = {}) {
  if (!ALLOWED_MODES.has(mode)) {
    throw new Error(`无效的验收模式：${mode}（允许值：${[...ALLOWED_MODES].join(' | ')}）`);
  }

  const startedAt = new Date().toISOString();
  const runDir = resolve(recordsRoot, runId);
  await mkdir(runDir, { recursive: true });

  const logLines = [];
  const log = line => {
    const entry = `[${new Date().toISOString()}] ${line}`;
    logLines.push(entry);
  };

  const spec = await loadConfirmedSpec();
  const gitCommit = await captureGitCommit(REPO_ROOT);
  const modesToRun = mode === 'acceptance' ? ACCEPTANCE_ORDER : mode === 'all' ? DEMO_MODE_ORDER : [mode];

  let browserInfo = null;
  let browserError = null;
  try {
    browserInfo = findBrowserExecutable({
      explicitPath: browserPath,
      simulateMissing: simulateMissingBrowser,
    });
    log(`探测到无头浏览器: ${browserInfo.label} -> ${browserInfo.executable}`);
  } catch (err) {
    browserError = {
      code: err?.code ?? 'E_BROWSER_NOT_FOUND',
      message: err?.message ?? String(err),
      probed: err?.probed ?? [],
    };
    log(`无头浏览器不可用 (${browserError.code}): ${browserError.message}`);
  }

  const runs = [];
  const missingItems = [];
  let fatalError = browserError;

  try {
    if (!browserError) {
      for (const targetMode of modesToRun) {
        const runResult = await runSingleMode({
          runId,
          mode: targetMode,
          spec,
          browserExecutable: browserInfo.executable,
          runDir,
          workRoot,
          log,
        });
        runs.push(runResult);
        if (runResult.summaryCounts.notRunCases > 0) {
          missingItems.push(`${targetMode}: ${runResult.summaryCounts.notRunCases} 条固定用例未执行`);
        }
        for (const rel of runResult.diagnostics?.missingEvidenceFiles ?? []) {
          missingItems.push(`${targetMode}: 缺失证据文件 ${rel}`);
        }
        if (runResult.diagnostics?.modeError && !fatalError) {
          fatalError = runResult.diagnostics.modeError;
        }
      }
    } else {
      missingItems.push(`浏览器未就绪（${browserError.code}），未能执行模式：${modesToRun.join('、')}`);
    }
  } finally {
    const workCleanup = await cleanupRunWorkRoot(runId, workRoot).catch(err => ({
      removed: false,
      error: err?.message ?? String(err),
    }));
    if (!workCleanup.removed) {
      const msg = `本轮临时工作根目录未删净 (${join(workRoot, runId)}): ${workCleanup.error ?? '未知原因'}`;
      log(msg);
      missingItems.push(msg);
    }
  }

  const demoVerdictReasons = [];
  if (fatalError) {
    demoVerdictReasons.push(fatalError.message);
  }
  if (runs.length !== modesToRun.length) {
    demoVerdictReasons.push(`应执行 ${modesToRun.length} 个模式，实际仅完成 ${runs.length} 个`);
  }
  for (const r of runs) {
    if (!r.expectedSignatureMatch.ok) {
      demoVerdictReasons.push(`${r.mode}: ${r.expectedSignatureMatch.reasons.join('；')}`);
    }
    if (!r.cleanup.allCleaned) {
      demoVerdictReasons.push(`${r.mode}: 环境清理未完成 (${r.cleanup.errors.join('；')})`);
    }
    if (!r.v2Compatibility.passed) {
      demoVerdictReasons.push(`${r.mode}: quota.v2 兼容检查未通过`);
    }
  }
  if (missingItems.length && !fatalError) {
    demoVerdictReasons.push(...missingItems);
  }

  const demoVerdict = demoVerdictReasons.length === 0 ? 'passed' : 'failed';
  if (demoVerdict === 'passed') {
    demoVerdictReasons.push(
      mode === 'all'
        ? 'baseline 全量通过，defect-quota 与 defect-narrow 均精准触发预期失败签名，所有证据完整且临时目录已清理'
        : `${mode} 执行结果与预期签名一致，证据完整且临时目录已清理`,
    );
  }

  let exitCode = 1;
  if (demoVerdict === 'passed') {
    if (mode === 'all' || mode === 'acceptance') exitCode = 0;
    else if (mode === 'baseline' && runs[0]?.productVerdict === 'passed') exitCode = 0;
  }

  const finishedAt = new Date().toISOString();
  const observedVersion = runs[0]?.observedContractVersion ?? 2;
  const v2AllPassed = runs.length > 0 && runs.every(r => r.v2Compatibility.passed);
  const firstBrowserVersion = runs.find(r => r.browserVersion)?.browserVersion ?? null;

  await writeFile(join(runDir, 'run.log'), logLines.join('\n') + '\n', 'utf8');

  const summary = {
    specId: spec.source?.specId ?? 'SPEC-CAMPUS',
    specVersion: spec.source?.version ?? 'v1.0',
    contractVersion: `quota.v${observedVersion}`,
    contractCompatibility: {
      specContract: 'quota.v1',
      observedContract: `quota.v${observedVersion}`,
      v2CompatibilityChecked: v2AllPassed,
      details: [
        'case/spec/campus.confirmed.json 保留 quota.v1 原始描述；当前实现已按 CR1 升级至 quota.v2。',
        'GET /api/activities 透传 quotaVersion=2，活动详情 quota 对象包含 { remaining, capacity, version: 2 }，v2 兼容检查单列核对且不改写 AC-01 页面语义。',
      ],
    },
    runId,
    startedAt,
    finishedAt,
    modeRequested: mode,
    modesExecuted: runs.map(r => r.mode),
    workspaceRoot: REPO_ROOT,
    runDir,
    gitCommit,
    browser: {
      executable: browserInfo?.executable ?? null,
      label: browserInfo?.label ?? null,
      version: firstBrowserVersion,
      probed: browserInfo?.probed ?? browserError?.probed ?? [],
      error: browserError,
    },
    demoVerdict,
    demoVerdictReasons,
    exitCode,
    error: fatalError,
    missingItems,
    logPath: 'run.log',
    runs,
  };

  if (writeArtifacts) {
    const { writeVerificationArtifacts } = await import('./report.mjs');
    summary.artifacts = await writeVerificationArtifacts(summary, runDir);
  }

  return summary;
}
