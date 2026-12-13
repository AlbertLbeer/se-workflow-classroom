// 运行记录落盘：JSON 供四号复核与报告渲染，Markdown 供直接阅读。
import {mkdir, writeFile} from 'node:fs/promises';

function bytes(value) {
  return new Intl.NumberFormat('zh-CN').format(value);
}

export function renderSummary(record) {
  const lines = [];
  lines.push(`# ${record.modeLabel} · 运行记录`, '');
  lines.push(`生成时间：${record.generatedAt}`, '');
  lines.push('## 模块与任务', '');
  lines.push('| 模块 | 版本 | 任务 | 执行者 | 交接输入 | 自检 | 状态 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const run of record.moduleRuns) {
    for (const task of run.tasks) {
      lines.push(`| ${run.moduleId} | v${run.revision} | ${task.id} ${task.title} | ${task.owner} | ` +
        `${task.handoff.inputs.length} 个文件（${task.handoff.kind}） | ${task.delivery.selfCheck.passedCount}/${task.delivery.selfCheck.total} | ${task.status} |`);
    }
  }
  lines.push('', '## 名额接口变更', '');
  const change = record.change;
  lines.push(`- 变更：${change.id} · ${change.summary}`);
  lines.push(`- 提案人：${change.actor}；决策：${change.decision.actor}（${change.decision.reason}）`);
  lines.push(`- 影响模块：${change.affectedModuleIds.join('、')}；批准后重交：${change.redelivery.map(item => `${item.moduleId} v${item.revision}`).join('、')}`);
  lines.push(`- 失效交付：${change.invalidated.map(item => `${item.moduleId} v${item.revision}（${item.files.length} 个文件）`).join('、')}`);
  lines.push('', '## 合计', '');
  lines.push(`- 模块派发 ${record.totals.dispatches} 次，任务 ${record.totals.tasks} 项，自检断言 ${record.totals.assertionsPassed}/${record.totals.assertions} 通过。`);
  lines.push(`- 交接包 ${record.totals.handoffPackages} 个，其中 ${record.totals.handoffsWithInputs} 个带文件输入，累计传递文件 ${record.totals.allHandoffFiles} 次。`);
  if (record.totals.allHandoffBytes != null) {
    lines.push(`- 交接文件正文累计 ${bytes(record.totals.allHandoffBytes)} 字节，按每次实际输入累加。`);
  }
  lines.push(`- 最终交付文件 ${record.totals.moduleFiles} 个，合计 ${bytes(record.totals.moduleFileBytes)} 字节（模块证据文件）。`);
  lines.push('', '启动案例应用：`node case/app/server.mjs`，浏览器打开 http://127.0.0.1:8787/ 。', '');
  return lines.join('\n');
}

export async function writeRecords(modeDir, record) {
  const directory = new URL(`../records/${modeDir}/`, import.meta.url);
  await mkdir(directory, {recursive: true});
  await writeFile(new URL('run.json', directory), JSON.stringify(record, null, 2), 'utf8');
  await writeFile(new URL('summary.md', directory), renderSummary(record), 'utf8');
  return directory;
}
