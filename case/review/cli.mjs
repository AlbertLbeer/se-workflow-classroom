// 5 号评审入口：重放同一轮评审，产出缺陷台账、结果摘要与结构化事件。
import { mkdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CASE_ROOT, REPO_ROOT } from '../verify/spec-map.mjs';
import { DEFAULT_SOURCE, loadVerificationReport } from './defects.mjs';
import { consoleSummary, renderSummary } from './report.mjs';
import { replayReview } from './replay.mjs';

function usage() {
  return [
    '用法：node case/review/cli.mjs [选项]',
    '',
    '选项：',
    '  --source=<path>         4 号验收报告 JSON（默认为课堂交付的 run-20261211-215820-65f6）',
    '  --out=<dir>             输出目录（默认 case/records/review/<run-id>）',
    '  --run-id=<id>           自定义评审轮次编号，同编号同输入可得到相同记录',
    '  --escalate=<defect-id>  演练人工决策入口：该缺陷先转人工决策，再重试通过',
    '  -h, --help              显示帮助信息',
  ].join('\n');
}

export function parseArgs(argv) {
  let source = DEFAULT_SOURCE;
  let out = null;
  let runId = null;
  let escalateDefectId = null;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length).trim();
    } else if (arg === '--source') {
      i += 1;
      if (i >= argv.length) throw new Error('--source 缺少参数值');
      source = argv[i].trim();
    } else if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length).trim();
    } else if (arg === '--out') {
      i += 1;
      if (i >= argv.length) throw new Error('--out 缺少参数值');
      out = argv[i].trim();
    } else if (arg.startsWith('--run-id=')) {
      runId = arg.slice('--run-id='.length).trim();
    } else if (arg === '--run-id') {
      i += 1;
      if (i >= argv.length) throw new Error('--run-id 缺少参数值');
      runId = argv[i].trim();
    } else if (arg.startsWith('--escalate=')) {
      escalateDefectId = arg.slice('--escalate='.length).trim();
    } else if (arg === '--escalate') {
      i += 1;
      if (i >= argv.length) throw new Error('--escalate 缺少参数值');
      escalateDefectId = argv[i].trim();
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!source) throw new Error('--source 不能为空');
  if (escalateDefectId && !['DEF-01', 'DEF-02'].includes(escalateDefectId)) {
    throw new Error('--escalate 仅支持 DEF-01 或 DEF-02');
  }
  return { source, out, runId, escalateDefectId, help };
}

function relativePath(path) {
  return relative(REPO_ROOT, resolve(path)).split(sep).join('/');
}

async function writeMeta(paths) {
  if (!process.env.REVIEW_META_FILE) return;
  const lines = Object.entries(paths).map(([key, value]) => `${key}=${resolve(value)}`);
  await writeFile(process.env.REVIEW_META_FILE, lines.join('\n') + '\n', 'utf8');
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(`[ERROR] ${err.message}\n`);
    console.error(usage());
    process.exitCode = 2;
    return 2;
  }
  if (options.help) {
    console.log(usage());
    process.exitCode = 0;
    return 0;
  }

  try {
    const report = await loadVerificationReport(options.source);
    const runId = options.runId ?? `review-${report.runId}`;
    const ledger = replayReview({
      report,
      sourcePath: relativePath(options.source),
      runId,
      escalateDefectId: options.escalateDefectId,
    });
    const data = ledger.toJSON();
    const outDir = options.out
      ? resolve(options.out)
      : join(CASE_ROOT, 'records', 'review', runId);
    await mkdir(outDir, { recursive: true });

    const ledgerPath = join(outDir, 'defect-ledger.json');
    const summaryPath = join(outDir, 'result-summary.md');
    const eventsPath = join(outDir, 'review-events.json');
    await writeFile(ledgerPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await writeFile(summaryPath, renderSummary(data), 'utf8');
    await writeFile(eventsPath, JSON.stringify(data.events, null, 2) + '\n', 'utf8');
    await writeMeta({ LEDGER_JSON: ledgerPath, SUMMARY_MD: summaryPath, EVENTS_JSON: eventsPath });

    console.log(consoleSummary(data));
    console.log(`LEDGER_JSON=${resolve(ledgerPath)}`);
    console.log(`SUMMARY_MD=${resolve(summaryPath)}`);
    console.log(`EVENTS_JSON=${resolve(eventsPath)}`);

    const exitCode = data.summary.finalVerdict === 'passed' ? 0 : 1;
    process.exitCode = exitCode;
    return exitCode;
  } catch (err) {
    console.error(`[ERROR] ${err.code ?? 'E_REVIEW_FAILED'}: ${err.message}`);
    process.exitCode = 2;
    return 2;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
