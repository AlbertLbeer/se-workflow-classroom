// 结果摘要：把台账状态、局部回退和逐条复验渲染成可离线阅读的 Markdown。
const STATUS_LABEL = Object.freeze({
  detected: '已发现',
  assigned: '已派发（待处理）',
  failed: '复验失败（待处理）',
  passed: '复验通过（待关闭）',
  closed: '已关闭',
  needs_human_decision: '待人工决策',
  waived: '人工豁免',
});

function label(status) {
  return STATUS_LABEL[status] ?? status;
}

function snapshotText(snapshot) {
  return Object.entries(snapshot).map(([id, status]) => `${id}=${label(status)}`).join('，');
}

function othersText(milestone) {
  const others = Object.entries(milestone.statusAfter).filter(([id]) => id !== milestone.defectId);
  return snapshotText(Object.fromEntries(others));
}

export function renderSummary(data) {
  const lines = [
    '# Review 与逐条核销 · 结果摘要',
    '',
    `- 评审轮次：\`${data.reviewRunId}\``,
    `- 验收报告：\`${data.source.reportPath ?? data.source.sourceRunId}\`（${data.source.specId} ${data.source.specVersion}）`,
    `- 最终判定：${data.summary.finalVerdict === 'passed' ? '两条缺陷均通过并关闭' : '仍有缺陷待处理'}`,
    `- 分类统计：${Object.entries(data.summary.byCategory ?? {}).map(([code, item]) => `${item.label} ${item.closed}/${item.total}`).join('，') || '无'}`,
    '',
    '## 缺陷台账',
    '',
    '| 编号 | 分类 | 缺陷 | 派发任务 | 责任人 | 状态 | 证据 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const defect of data.defects) {
    lines.push(`| ${defect.id} | ${defect.categoryLabel ?? defect.category ?? '未分类'} | ${defect.title} | ${defect.targetTask ?? '未派发'} | ${defect.owner ?? '待确认'} | ${label(defect.status)} | ${defect.evidencePaths.join('、') || '无'} |`);
  }

  lines.push('', '## 局部回退（复用 interaction.mjs）', '', '| 缺陷 | 回退编号 | 目标实现 | 受影响任务 | 预览一致 |', '| --- | --- | --- | --- | --- |');
  for (const defect of data.defects) {
    if (!defect.rollback) continue;
    lines.push(`| ${defect.id} | ${defect.rollback.id} | ${defect.rollback.target} | ${defect.rollback.affected.join('、') || '无'} | ${defect.rollback.previewMatched ? '是' : '否'} |`);
  }

  lines.push('', '## 按条复验时间线', '', '| 步 | 动作 | 缺陷 | 结论 | 该步后的状态 |', '| --- | --- | --- | --- | --- |');
  for (const step of data.timeline) {
    const detail = step.detail ?? {};
    const verdict = detail.verdict ? `复验=${detail.verdict}${detail.escalated ? '→人工决策' : ''}` :
      detail.rollbackId ? `回退=${detail.rollbackId}` :
        detail.taskId ? `派发=${detail.taskId}` :
          detail.decision ? `决策=${detail.decision}` :
            detail.note ? '关闭' : '';
    lines.push(`| ${step.step} | ${step.action} | ${step.defectId} | ${verdict} | ${snapshotText(step.statusAfter)} |`);
  }

  const milestone = data.summary.firstClosedWhileOthersPending;
  lines.push('', '## 交接验收点', '');
  lines.push(milestone
    ? `- 第 ${milestone.step} 步单独关闭 ${milestone.defectId} 时，其余缺陷仍为：${othersText(milestone)}`
    : '- 尚无「一条关闭、另一条待处理」的中间记录');
  lines.push(`- 最终状态：${data.defects.map(defect => `${defect.id}=${label(defect.status)}`).join('，')}`);
  lines.push('- 人工决策入口：复验结论为 unclear、责任任务不唯一，或同一缺陷连续失败 2 次时，状态转为 `needs_human_decision`；`decide()` 支持改派（reassign，理由字段 `reassignReason`）、重试（retry，`retryReason`）、豁免（waive，`waiveReason`），三种动作理由各自留档。');
  for (const defect of data.defects) {
    if (!defect.decision) continue;
    const decision = defect.decision;
    lines.push(`- ${defect.id} 人工决策：${decision.label ?? decision.decision}${decision.targetTask ? `→${decision.targetTask}` : ''}，理由：${decision.reason ?? '无'}，操作人：${decision.actor ?? 'human'}`);
  }
  lines.push('', '## 复验证据追溯（逐条对应 4 号证据）', '', '| 缺陷 | 分类 | 轮次 | 用例 | 观测签名 | 4 号证据文件 |', '| --- | --- | --- | --- | --- | --- |');
  for (const defect of data.defects) {
    for (const round of defect.rounds) {
      for (const item of round.evidence ?? []) {
        const paths = item.evidencePaths.map(path => `case/records/verification/${item.sourceRunId}/${path}`).join('、') || '无';
        lines.push(`| ${defect.id} | ${defect.categoryLabel ?? defect.category ?? '未分类'} | R${item.round} | ${item.tcId} | ${JSON.stringify(item.observedSignature)} | ${paths} |`);
      }
    }
  }
  lines.push('', '## 复验依据', '');
  for (const defect of data.defects) {
    lines.push(`### ${defect.id} [${defect.categoryLabel ?? defect.category ?? '未分类'}] ${defect.title}`);
    for (const item of defect.cases) {
      lines.push(`- ${item.tcId}：${item.symptom}`);
      lines.push(`  - 缺陷签名：${JSON.stringify(item.observedSignature)}`);
      lines.push(`  - 通过签名：${JSON.stringify(item.expectedPassSignature)}`);
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

export function consoleSummary(data) {
  const lines = [
    `=== 5 号 Review 与逐条核销 (${data.reviewRunId}) ===`,
    `验收来源: ${data.source.reportPath ?? data.source.sourceRunId}`,
    `最终判定: ${data.summary.finalVerdict}`,
  ];
  for (const defect of data.defects) {
    lines.push(`- ${defect.id} [${defect.categoryLabel ?? defect.category ?? '未分类'}]: ${label(defect.status)} | 派发 ${defect.targetTask ?? '—'} | 回退 ${defect.rollback?.id ?? '—'} | 复验 ${defect.rounds.length} 轮`);
  }
  const milestone = data.summary.firstClosedWhileOthersPending;
  if (milestone) {
    lines.push(`交接点: 第 ${milestone.step} 步 ${milestone.defectId} 单独关闭，其余 ${othersText(milestone)}`);
  }
  return lines.join('\n');
}
