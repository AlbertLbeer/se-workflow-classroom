import { recordEvent, EVENT_TYPES } from './observability.mjs';

const roles = {
  '产品设计': {name:'设计 Agent', duty:'梳理接口、数据结构、约束和异常，交付可供下游实现的契约文档。'},
  '前端': {name:'前端开发 Agent', duty:'按设计和前置契约编写前端代码，覆盖交互、错误反馈和边界。'},
  '后端': {name:'后端开发 Agent', duty:'按设计和前置契约编写后端代码，覆盖数据校验、接口和异常行为。'},
  '测试': {name:'测试 Agent', duty:'按测试层次和分配的用例编写测试脚本或可执行步骤，并写出运行方法。'},
  '评审': {name:'代码评审 Agent', duty:'读取被评审的代码，核对需求、设计与边界；按文件和位置说明问题及修改建议。'},
};

export const planningAgents = {
  discussion: '讨论提炼 Agent', requirements: '需求分析 Agent', design: '软件架构 Agent',
  decompose: 'PM Agent', 'test-plan': '测试设计 Agent',
};

export function agentForTask(task) {
  return roles[task.kind === 'contract' && ['前端', '后端'].includes(task.role) ? '产品设计' : task.role];
}

export const FILE_LIMIT = 24000;
export const TOTAL_LIMIT = 48000;
export const FINDING_LIMIT = 2000;
export const REASON_LIMIT = 1600;

export function validateAgentOutput(value, task) {
  if (typeof value?.summary !== 'string' || !value.summary.trim() || value.summary.length > 1200 ||
      !Array.isArray(value.artifacts) || !value.artifacts.length || value.artifacts.length > 4) {
    throw new Error('Agent 需返回摘要和 1 至 4 个交付文件');
  }
  const paths = new Set();
  const artifacts = value.artifacts.map(file => {
    if (typeof file?.path !== 'string' || file.path.length > 120 ||
        !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(file.path) ||
        paths.has(file.path) || typeof file.content !== 'string' || !file.content.trim()) {
      throw new Error('交付文件需要唯一的相对路径和完整内容');
    }
    if (file.content.length > FILE_LIMIT) {
      throw new Error(file.path + ' 实际 ' + file.content.length + ' 字，上限 ' + FILE_LIMIT + '。请精简重复说明，保留完整实现');
    }
    paths.add(file.path);
    return {path:file.path, content:file.content};
  });
  const total = artifacts.reduce((sum, file) => sum + file.content.length, 0);
  if (total > TOTAL_LIMIT) {
    throw new Error('合计 ' + total + ' 字，超过 ' + TOTAL_LIMIT + ' 字。请精简 ' +
      artifacts.map(f => f.path + '(' + f.content.length + ')').join('、') + '，不要截断代码');
  }
  const output = {summary: value.summary.trim(), artifacts};
  if (task.role === '评审') {
    if (!['pass','changes_requested','needs_evidence'].includes(value.verdict)) throw new Error('需提供有效的评审结论');
    output.verdict = value.verdict;
  }
  if (task.role === '测试' && value.verdict !== undefined) throw new Error('测试任务只能交付脚本或步骤，不能声明测试结果');
  return output;
}

// 评审交付的是独立报告。旧断点可以读取，但不能把被审源码并入新报告。
export function reviewReportIssue(task, output, handoffs) {
  if (task.role !== '评审' || !output) return '';
  const sources = handoffs.flatMap(item => item.artifacts);
  const paths = new Set(sources.map(file => file.path.toLowerCase()));
  const contents = new Set(sources.map(file => file.content.trim()));
  for (const {path, content} of output.artifacts) {
    if (paths.has(path.toLowerCase()) || contents.has(content.trim()) || !/\.(md|txt|json)$/i.test(path)) {
      return '评审必须单独交付报告，不能复制或覆盖前置文件。请将依据和结论写入 review/' + task.id + '.md，源码路径只在正文引用。';
    }
  }
  return '';
}

// 修订请求只传回发生变化的完整文件。合并后再次核对文件数和总长度。
export function mergeRevision(value, task, previous) {
  const delta = validateAgentOutput(value, task);
  if (!previous) return delta;
  const before = validateAgentOutput(previous, task);
  const files = new Map(before.artifacts.map(file => [file.path,file]));
  for (const file of delta.artifacts) files.set(file.path, file);
  return validateAgentOutput({...delta, artifacts:[...files.values()]}, task);
}

// 契约沿依赖链传递，保持原编排与旧断点的直接依赖不变。
export function contextIds(id, plan, arrangement) {
  const ids = new Set(arrangement.dependencies[id]);
  const contracts = new Set(plan.tasks.filter(t => t.kind === 'contract' || t.role === '产品设计').map(t => t.id));
  const seen = new Set(ids);
  for (const parent of seen) {
    if (contracts.has(parent)) ids.add(parent);
    for (const next of arrangement.dependencies[parent]) seen.add(next);
  }
  return [...ids];
}

// 仅静态读取明确的 JS 契约字面量，不在工作台进程执行生成代码。
export function testContractIssues(task, output, contracts) {
  if (task.role !== '测试') return [];
  const roles = new Set(), reasons = new Set();
  for (const {content} of contracts) {
    const permissions = content.match(/\bRoleCapabilities\s*=\s*Object\.freeze\(\{([^{}]*)\}\)/)?.[1];
    for (const [,role] of (permissions ?? '').matchAll(/(?:^|,)\s*([A-Z][A-Z0-9_]*)\s*:/g)) roles.add(role);
    const values = content.match(/\bReturnReasonCode\s*=\s*Object\.freeze\(\{([^{}]*)\}\)/)?.[1];
    for (const [,reason] of (values ?? '').matchAll(/:\s*['"]([A-Z][A-Z0-9_]*)['"]/g)) reasons.add(reason);
  }
  const issues = new Set();
  for (const {path,content} of output.artifacts) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const code = content.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    if (/\b(?:const|let|var)\s+test\s*=\s*require\(['"]node:test['"]\)|import\s+test\s+from\s+['"]node:test['"]/.test(code) &&
        /\btest\.diagnostic\s*\(/.test(code)) {
      issues.add(path + '：node:test 的 test.diagnostic 不存在，请在对应测试回调接收 t 并使用 t.diagnostic(message)。');
    }
    // 只提示能唯一映射到已有枚举的拼写差异，允许故意构造的未知值。
    const normalized = s => s.replaceAll('_','').toUpperCase();
    function check(value, choices, field) {
      if (choices.has(value)) return;
      const matches = [...choices].filter(v => normalized(v) === normalized(value) ||
        (field === 'reasonCode' && v.startsWith(value + '_')));
      if (matches.length === 1) issues.add(path + '：' + field + ' 的 ' + value + ' 与契约不符，应使用 ' + matches[0] + '。');
    }
    for (const [,role] of code.matchAll(/\broles\s*:\s*\[\s*['"](\w+)['"]\s*\]/g)) check(role,roles,'roles');
    for (const [,reason] of code.matchAll(/\breasonCode\s*:\s*['"](\w+)['"]/g)) check(reason,reasons,'reasonCode');
  }
  return [...issues];
}

export function currentAgentOutput(record) {
  return record?.agentOutput && record.agentOutput.attempt === record.attempts ? record.agentOutput : undefined;
}

// 检验必须逐文件给出依据。单独的 verdict 或生成者的自评不能放行。
export function validateInspection(value, output) {
  const text = (v, max) => typeof v === 'string' && v.trim() && v.length <= max;
  if (!['pass','changes_requested','needs_evidence'].includes(value?.verdict)) {
    throw new Error('检验 verdict 必须为 pass、changes_requested 或 needs_evidence');
  }
  if (!text(value.reason, REASON_LIMIT)) throw new Error('检验 reason 需提供具体理由，实际 ' +
    (value.reason?.length ?? 0) + ' 字，上限 ' + REASON_LIMIT + '，请用 150 字以内概括');
  const expected = output.artifacts.map(file => file.path);
  if (!Array.isArray(value.files) || value.files.length !== expected.length) {
    throw new Error('检验 files 必须逐一覆盖 ' + expected.join('、') + '，共 ' + expected.length + ' 项');
  }
  const files = output.artifacts.map(({path}) => {
    const item = value.files.find(entry => entry?.path === path);
    if (!item) throw new Error('检验 files 缺少原路径 ' + path + '，请检查重复或错误的 path');
    if (!text(item.finding, FINDING_LIMIT)) throw new Error(path + ' 的 finding 需提供检查依据，实际 ' +
      (item.finding?.length ?? 0) + ' 字，上限 ' + FINDING_LIMIT + '，请保留关键证据并压缩至 120 字以内');
    return {path, finding:item.finding.trim()};
  });
  return {verdict:value.verdict, reason:value.reason.trim(), files};
}

export function inspectionAction(task, output, check, repaired = false) {
  if (task.role === '评审' && output.verdict === 'needs_evidence') return 'block';
  if (check.verdict === 'changes_requested' && !repaired) return 'repair';
  if (check.verdict !== 'pass') return 'block';
  if (task.role === '评审' && output.verdict !== 'pass') return 'block';
  return task.role === '测试' || task.test ? 'test' : 'deliver';
}

export const MAX_REPAIRS = 2;

export function provisional(record) {
  const output = currentAgentOutput(record);
  return record?.status === 'running' && output?.inspection?.verdict === 'pass' &&
    (!output.verdict || output.verdict === 'pass') && ['script','draft'].includes(output.stage);
}

export function approvedHandoffs(ids, runtime) {
  const handoffs = ids.map(id => {
    const record = runtime[id];
    if (provisional(record)) {
      const output = currentAgentOutput(record);
      const note = output.stage === 'script' ? '测试脚本已审批，尚未实测' : '草稿，前置实测或复核未完成';
      return {id, note, artifacts:output.artifacts, provisional:true};
    }
    if (record?.status !== 'done') throw new Error(id + ' 尚未确认交付');
    const delivered = currentAgentOutput(record);
    const note = record.notes.findLast(item => item.action === 'complete')?.note ?? '';
    return {id, note, artifacts: delivered?.artifacts ?? []};
  });
  // 节点交接记录点：所有前置校验通过后才记录，产物仅以路径引用。
  for (const handoff of handoffs) {
    recordEvent({event_type: EVENT_TYPES.HANDOFF, entity_ref: handoff.id, t_id: handoff.id,
      to_status: handoff.provisional ? 'running' : 'done', attempt_number: runtime[handoff.id].attempts, actor: 'agent',
      evidence_ref: handoff.artifacts.length ? handoff.artifacts.map(file => file.path).join('|')
        : 'runtime.' + handoff.id + '.notes'});
  }
  return handoffs;
}
