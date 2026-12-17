import {invalidateDependents, pendingEvidence, stateLabels, taskState, transition, rollbackScope, rollbackTask, rollbackTargets, validateDiscussion, validateRuntime} from './interaction.mjs';
import {taskStage, testLevelLabels} from './workflow.mjs';
import {MAX_REPAIRS, reviewReportIssue, contextIds, testContractIssues, provisional, agentForTask, approvedHandoffs, currentAgentOutput, validateAgentOutput, validateInspection, inspectionAction} from './agents.mjs';
import {stanceLabels, discussionParticipants, acknowledgedAll, startConsensusRound,
  registerStance, confirmConsensus, validateConsensus} from './consensus.mjs';
import {statusBadge, rollbackAffectedIds} from './status.mjs';
import {enhanceSelect, createNeuHScroll} from './motion.mjs';
import {distillDiscussion, decisionTableMarkdown} from './distill.mjs';

// ===== 结构化观测扩展：纯增量，既有 log 事件与导出字段保持原样 =====
export const EVENT_TYPES = Object.freeze({
  STAGE_START: 'STAGE_START', STAGE_COMPLETE: 'STAGE_COMPLETE', STAGE_FAIL: 'STAGE_FAIL',
  TASK_STATUS_CHANGE: 'TASK_STATUS_CHANGE', ATTEMPT: 'ATTEMPT', DELIVERY_CONFIRMED: 'DELIVERY_CONFIRMED',
  ROLLBACK_TARGET_SELECTED: 'ROLLBACK_TARGET_SELECTED', ROLLBACK_PREVIEW: 'ROLLBACK_PREVIEW',
  ROLLBACK_EXECUTED: 'ROLLBACK_EXECUTED', HUMAN_INTERVENTION: 'HUMAN_INTERVENTION',
  HANDOFF: 'HANDOFF', BATCH_PLANNED: 'BATCH_PLANNED', TEST_CASES_ASSIGNED: 'TEST_CASES_ASSIGNED',
  DISCUSSION_DISTILLED: 'DISCUSSION_DISTILLED',
});
export const REASON_CODES = Object.freeze({
  TEST_ASSERTION_FAIL: 'TEST_ASSERTION_FAIL', DESIGN_CONFLICT: 'DESIGN_CONFLICT',
  MISSING_DEPENDENCY: 'MISSING_DEPENDENCY', HUMAN_REJECTED: 'HUMAN_REJECTED',
  API_TIMEOUT: 'API_TIMEOUT', VALIDATION_FAIL: 'VALIDATION_FAIL',
  NETWORK_ERROR: 'NETWORK_ERROR', UNKNOWN: 'UNKNOWN',
});
export const HUMAN_INTERVENTION_TYPES = Object.freeze({
  FIELD_CLARIFICATION: 'FIELD_CLARIFICATION', ROLLBACK_DECISION: 'ROLLBACK_DECISION',
});
// 新字段全部可选并带默认值：旧事件、旧 JSON 缺字段时按默认值处理。
const EVENT_DEFAULTS = Object.freeze({
  batch_id: null, entity_ref: null, r_id: null, d_id: null, t_id: null, tc_id: null,
  from_status: null, to_status: null, actor: 'system', reason_code: null,
  attempt_number: 0, evidence_ref: null, payload_ref: null,
  affected_task_ids: [], failed_tc_ids: [], batch_ids: [], subtype: null,
  previous_attempt_ref: null,
});
const BODY_KEYS = ['content', 'prompt', 'response', 'messages', 'transcript', 'input', 'output', 'source'];
const ALLOWED_EVENT_TYPES = new Set(Object.values(EVENT_TYPES));
const ALLOWED_REASON_CODES = new Set(Object.values(REASON_CODES));
let structuredEvents = [];
let eventSeq = 0;
const taskCaseIndex = new Map();
const taskMetaIndex = new Map();

export function registerTaskCases(taskId, caseIds) {
  taskCaseIndex.set(taskId, [...new Set(caseIds)]);
}
export function registerTaskMeta(taskId, meta) {
  taskMetaIndex.set(taskId, {...meta});
}
export function taskCasesFor(taskId) {
  return [...(taskCaseIndex.get(taskId) ?? [])];
}
export function reasonForTask(taskId) {
  return taskMetaIndex.get(taskId)?.review ? REASON_CODES.HUMAN_REJECTED : REASON_CODES.TEST_ASSERTION_FAIL;
}
export function reasonForCheckpoint(checkpoint) {
  if (checkpoint?.test) return REASON_CODES.TEST_ASSERTION_FAIL;
  if (checkpoint?.review) return REASON_CODES.HUMAN_REJECTED;
  return REASON_CODES.DESIGN_CONFLICT;
}
export function batchIdFor(taskId, arrangement) {
  const index = arrangement?.rounds?.findIndex(batch => batch.includes(taskId)) ?? -1;
  return index < 0 ? null : 'B' + (index + 1);
}
export function lastEventRef(eventType, entityRef) {
  let latestAny = null;
  for (let index = structuredEvents.length - 1; index >= 0; index--) {
    const event = structuredEvents[index];
    if (event.event_type !== eventType) continue;
    if (event.entity_ref === entityRef || event.t_id === entityRef) return event.event_id;
    if (!latestAny) latestAny = event.event_id;
  }
  // 回退后的修复重试多由另一节点（测试/评审）失败触发，退而引用最近一次尝试。
  return latestAny;
}

// 统一记录函数：浅拷贝入参、补默认值/event_id/timestamp；软校验只 warn；内部异常绝不外抛。
export function recordEvent(partial = {}) {
  try {
    const source = partial && typeof partial === 'object' ? partial : {};
    const event = {...EVENT_DEFAULTS, ...source};
    for (const key of BODY_KEYS) {
      if (Object.hasOwn(event, key)) {
        delete event[key];
        console.warn('[observability] 已剔除正文键（仅保留引用）：' + key);
      }
    }
    event.event_id = source.event_id || 'evt_' + Date.now().toString(36) + '_' + (++eventSeq).toString(36) +
      '_' + Math.random().toString(36).slice(2, 7);
    event.timestamp = source.timestamp || new Date().toISOString();
    if (source.event_type !== undefined && !ALLOWED_EVENT_TYPES.has(source.event_type)) {
      console.warn('[observability] 未知 event_type（仅告警）：' + source.event_type);
    }
    if (event.reason_code !== null && !ALLOWED_REASON_CODES.has(event.reason_code)) {
      console.warn('[observability] 未知 reason_code（仅告警）：' + event.reason_code);
    }
    structuredEvents.push(event);
    return {...event};
  } catch (error) {
    console.warn('[observability] recordEvent 忽略异常：', error);
    return undefined;
  }
}
export function getStructuredEvents() {
  return structuredEvents.map(event => ({...event}));
}
export function takeStructuredEvents() {
  const drained = getStructuredEvents();
  structuredEvents = [];
  return drained;
}
export function mergeStructuredEvents(list) {
  try {
    if (!Array.isArray(list)) return 0;
    let added = 0;
    for (const event of list) {
      if (!event || typeof event !== 'object' || typeof event.event_type !== 'string') continue;
      structuredEvents.push({...EVENT_DEFAULTS, ...event});
      added++;
    }
    return added;
  } catch (error) {
    console.warn('[observability] mergeStructuredEvents 忽略异常：', error);
    return 0;
  }
}
export function restoreStructuredEvents(list) {
  if (!Array.isArray(list) || list.length > 10000 ||
      list.some(event => !event || typeof event !== 'object' || typeof event.event_type !== 'string' ||
        typeof event.event_id !== 'string' || typeof event.timestamp !== 'string')) {
    throw new Error('结构化事件记录格式无效');
  }
  structuredEvents = list.map(event => ({...EVENT_DEFAULTS, ...event}));
  return structuredEvents.length;
}
export function resetStructuredEvents() {
  structuredEvents = [];
  eventSeq = 0;
  taskCaseIndex.clear();
  taskMetaIndex.clear();
}
export function buildSummary(events = structuredEvents) {
  const list = Array.isArray(events) ? events : [];
  const rollbacks_by_reason = {};
  const attempts_per_task = {};
  const human_interventions_by_type = {};
  const observedBatches = [];
  const plannedBatches = [];
  const appendBatch = (target, id) => { if (id && target.at(-1) !== id) target.push(id); };
  const executionTypes = new Set([EVENT_TYPES.TASK_STATUS_CHANGE, EVENT_TYPES.ROLLBACK_EXECUTED,
    EVENT_TYPES.ATTEMPT, EVENT_TYPES.DELIVERY_CONFIRMED, EVENT_TYPES.HANDOFF]);
  let total_rollbacks = 0;
  for (const event of list) {
    if (event.event_type === EVENT_TYPES.ROLLBACK_EXECUTED) {
      total_rollbacks++;
      const code = event.reason_code ?? REASON_CODES.UNKNOWN;
      rollbacks_by_reason[code] = (rollbacks_by_reason[code] || 0) + 1;
    } else if (event.event_type === EVENT_TYPES.ATTEMPT) {
      const key = event.t_id || event.entity_ref || 'unknown';
      attempts_per_task[key] = (attempts_per_task[key] || 0) + 1;
    } else if (event.event_type === EVENT_TYPES.HUMAN_INTERVENTION) {
      const key = event.subtype || 'UNKNOWN';
      human_interventions_by_type[key] = (human_interventions_by_type[key] || 0) + 1;
    } else if (event.event_type === EVENT_TYPES.BATCH_PLANNED) {
      for (const id of event.batch_ids ?? []) appendBatch(plannedBatches, id);
    }
    // 保留批次切换而非去重，才能重建 B1 → B2 → B1 修复 → B2 重跑。
    if (executionTypes.has(event.event_type)) appendBatch(observedBatches, event.batch_id);
  }
  const batch_sequence = observedBatches.length ? observedBatches : plannedBatches;
  return {total_rollbacks, rollbacks_by_reason, attempts_per_task, human_interventions_by_type, batch_sequence};
}
// ===== 结构化观测扩展结束 =====

const actionLabels = {start:'开始执行',complete:'确认交付',ask:'请求补充',answer:'提交答复',fail:'报告失败',retry:'人工重试'};
actionLabels.rollback = '回退实现';
actionLabels.invalidated = '交付需重验';

function historyText(item) {
  return actionLabels[item.action] + (item.test ? ' · ' + item.test + ' → ' + item.target : '') + ' · ' + item.note;
}
const node = (tag, text = '', className = '') => {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
};
const button = (text, handler) => {
  const item = node('button', text);
  item.type = 'button';
  item.addEventListener('click', handler);
  return item;
};

const verdictLabels = {pass:'评审通过', changes_requested:'建议返工', needs_evidence:'需要补充证据'};

export function createObservability({request, ready, adopt, getResult, getArrangement, download, isBusy, setBusy, renderCases, openPlan,
  refreshExecution, onActivityChange}) {
  let events = [], runtime = {}, discussion, execFilter = 'all';
  let prevExecStates = new Map();
  let suppressExecStagger = false;
  const pendingAgents = new Map();
  let autoRun = null, autoMessage = '';
  // 回放只读历史用量，不从导入文件继承预算、运行 ID 或计费权限。
  const limits = {fen:100,calls:12,economy:true,drafts:false};
  let lastRound = null;
  function usageLine(u) {
    const counts = u.calls + ' 次请求 · 输入 ' + u.input.toLocaleString('zh-CN') +
      '（缓存命中 ' + u.cached.toLocaleString('zh-CN') + '）· 输出 ' + u.output.toLocaleString('zh-CN');
    return counts + ' Token · 高峰价估算 ¥' + (u.micros / 1e6).toFixed(4) +
      (u.unknown ? ' · ' + u.unknown + ' 次费用未知' : '');
  }
  function totalUsage(roundId) {
    const total = {calls:0,input:0,output:0,cached:0,micros:0,unknown:0};
    for (const {usage,round} of events) {
      if (!usage || (roundId && round !== roundId)) continue;
      for (const key of Object.keys(total)) {
        if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) total[key] += usage[key];
      }
    }
    return total;
  }
  function budgetControls() {
    const controls = node('div','','exec-budget');
    function numeric(key,labelText,max,scale) {
      const label = node('label',labelText);
      const field = node('input');
      field.id = 'budget-' + key;
      field.type = 'number';
      field.min = field.step = String(1 / scale);
      field.max = String(max);
      field.value = String(limits[key]/scale);
      field.required = true;
      field.disabled = Boolean(autoRun);
      field.addEventListener('input',()=>{
        if (field.validity.valid) limits[key] = Math.round(field.valueAsNumber * scale);
      });
      label.append(field);
      controls.append(label);
    }
    numeric('fen','本轮预算（元）',1000,100);
    numeric('calls','最多请求（次）',500,1);
    for (const [key,text] of [['economy','省钱模式'],['drafts','实测前生成下游草稿']]) {
      const label = node('label');
      const field = node('input');
      field.type = 'checkbox';
      field.id = 'budget-' + key;
      field.checked = limits[key];
      field.disabled = Boolean(autoRun);
      field.addEventListener('change',()=>{
        limits[key] = field.checked;
        refreshExecution();
      });
      label.append(field,document.createTextNode(text));
      controls.append(label);
    }
    return controls;
  }

  const noteDrafts = new Map();
  const activity = document.getElementById('activity');
  const discussionResult = document.getElementById('discussion-result');
  const transcript = document.getElementById('transcript');
  const extract = document.getElementById('extract-discussion');
  const discussionError = document.getElementById('discussion-error');
  const distillRailBody = document.getElementById('distill-rail-body');
  const distillDialogBody = document.getElementById('distill-dialog-body');
  const distillBadge = document.getElementById('distill-badge');
  const distillCount = document.getElementById('distill-count');

  function log(stage, status, message, details = {}) {
    events.push({time: new Date().toISOString(), stage, status, message, ...details});
    renderActivity();
  }
  function renderActivity() {
    activity.replaceChildren(...events.slice(-100).reverse().map(event => {
      const row = node('li');
      row.append(node('time', new Date(event.time).toLocaleTimeString('zh-CN')),
        node('strong', [event.stage, event.agent, event.status].filter(Boolean).join(' · ')), node('span', event.message));
      return row;
    }));
    document.getElementById('event-count').textContent = events.length;
    document.getElementById('activity-empty').hidden = events.length > 0;
    onActivityChange?.(events);
  }

  extract.addEventListener('click', async () => {
    if (isBusy()) return;
    discussionError.textContent = '';
    if (transcript.value.trim().length < 15) {
      discussionError.textContent = '请填写至少 15 字的讨论记录。';
      return;
    }
    if (!await ready()) return;
    extract.disabled = transcript.disabled = true;
    setBusy(true);
    const source = transcript.value;
    try {
      const response = await request('discussion', {transcript: source});
      const {mainline, points} = response.discussion;
      discussion = {transcript: source, mainline, points, confirmed: false};
      renderDiscussion();
      renderDistill();
      recordEvent({event_type: EVENT_TYPES.DISCUSSION_DISTILLED, entity_ref: 'discussion',
        actor: 'agent', subtype: 'EXTRACTED', payload_ref: 'discussion.points',
        evidence_ref: '讨论原文 ' + source.split(/\r?\n/).length + ' 行'});
    } catch (error) {
      discussionError.textContent = error.message;
    } finally {
      extract.disabled = transcript.disabled = false;
      setBusy(false);
    }
  });
  transcript.addEventListener('input', () => {
    discussion = undefined;
    discussionResult.replaceChildren();
    renderDistill();
  });
  document.getElementById('discussion-example').addEventListener('click', () => {
    if (isBusy() || transcript.disabled) return;
    transcript.value = '产品同学：先做多人旅游行程网页，每天最多 8 小时。\n前端 Agent：我建议先支持手工录入景点名称和时长。\n后端 Agent：同意。每个景点只能排一次，排不下的单独列出来。\n测试同学：景点拖到另一天超时，是拒绝还是允许警告后保存？\n产品同学：这个还需要确认。';
    discussion = undefined;
    discussionResult.replaceChildren();
    renderDistill();
  });

  // ===== 作业一「讨论 → 决策」：右上角常驻结论与顶栏浮层共用同一份视图模型 =====
  function evidenceLines(evidence) {
    return evidence.length ? evidence.map(item => '第 ' + item.line + ' 行').join('、') : '未附行号';
  }

  function exportDecisions() {
    if (!discussion) return;
    download('讨论决策表.md', decisionTableMarkdown(distillDiscussion(discussion), discussion),
      'text/markdown;charset=utf-8');
  }

  function drawDistill(container, model, detailed) {
    container.replaceChildren();
    container.append(node('p', model.headline, 'distill-headline'));

    container.append(node('h3', '明确意见 ' + model.decisions.length + ' 条'));
    if (!model.decisions.length) {
      container.append(node('p', '尚未提炼出明确意见', 'distill-empty'));
    } else {
      const list = node('ul', '', 'distill-list');
      for (const item of model.decisions) {
        const row = node('li');
        row.dataset.status = 'ready';
        row.append(node('strong', item.id + ' · ' + item.status), node('p', item.text, 'distill-text'),
          node('span', '原文 ' + evidenceLines(item.evidence)));
        if (detailed) {
          for (const evidence of item.evidence) row.append(node('em', '第 ' + evidence.line + ' 行 · ' + evidence.quote));
        }
        list.append(row);
      }
      container.append(list);
    }

    container.append(node('h3', '待确认 ' + model.opens.length + ' 项'));
    if (!model.opens.length) {
      container.append(node('p', '没有待确认项', 'distill-empty'));
    } else {
      const list = node('ul', '', 'distill-list');
      for (const item of model.opens) {
        const row = node('li');
        row.dataset.status = item.resolution ? 'ready' : 'pending';
        row.append(node('strong', item.id + ' · ' + item.status), node('p', item.text, 'distill-text'),
          node('span', item.resolution ? '拟议决定：' + item.resolution : '尚未填写拟议决定，门控未通过'));
        if (detailed) {
          for (const evidence of item.evidence) row.append(node('em', '第 ' + evidence.line + ' 行 · ' + evidence.quote));
        }
        list.append(row);
      }
      container.append(list);
    }

    container.append(node('h3', '立场 · 第 ' + (model.current || 0) + ' 轮'));
    const stances = node('div', '', 'distill-stances');
    for (const [label, value] of [['同意', model.stances.agree], ['反对', model.stances.object],
      ['保留', model.stances.reserve], ['待登记', model.stances.pending]]) {
      const cell = node('div');
      cell.append(node('strong', String(value)), node('span', label));
      stances.append(cell);
    }
    container.append(stances);
    if (detailed && model.stances.rows.length) {
      const list = node('ul', '', 'distill-list');
      for (const row of model.stances.rows) {
        const item = node('li');
        item.append(node('strong', row.name + ' · ' + row.stanceLabel),
          node('span', row.note ? (row.point ? row.point + ' · ' : '') + row.note : '未填写意见'));
        list.append(item);
      }
      container.append(list);
    }

    container.append(node('h3', 'G2 讨论门控 · ' + (model.gate.passed ? '通过' : '未通过')));
    const gate = node('ul', '', 'distill-gate');
    for (const check of model.gate.checks) {
      const row = node('li');
      row.dataset.ok = String(check.ok);
      row.append(node('b', check.ok ? '✓' : '○'), node('span', check.id + ' · ' + check.label + ' · ' + check.detail));
      gate.append(row);
    }
    container.append(gate);

    if (!detailed) {
      const actions = node('div', '', 'distill-actions');
      actions.append(button('查看完整结论', () => {
        renderDistill();
        document.getElementById('distill-dialog').showModal();
      }), button('导出决策表', exportDecisions));
      container.append(actions);
    }
  }

  function renderDistill() {
    const model = distillDiscussion(discussion);
    if (distillBadge) {
      distillBadge.textContent = model.stateLabel;
      distillBadge.dataset.state = model.state;
    }
    if (distillCount) {
      distillCount.textContent = model.gate.passed ? '已通过'
        : model.state === 'empty' ? '待提炼'
          : model.gate.checks.filter(check => !check.ok).length + ' 项待办';
    }
    if (distillRailBody) drawDistill(distillRailBody, model, false);
    if (distillDialogBody) drawDistill(distillDialogBody, model, true);
    const exportButton = document.getElementById('export-decisions');
    if (exportButton) exportButton.disabled = !discussion;
  }

  document.getElementById('open-distill').addEventListener('click', () => {
    renderDistill();
    document.getElementById('distill-dialog').showModal();
  });
  document.getElementById('export-decisions').addEventListener('click', exportDecisions);

  function renderDiscussion() {
    discussionResult.replaceChildren();
    if (!discussion) return;
    discussionResult.append(node('h3', '讨论 → 要点 → 共同理解草稿'));
    const original = node('details');
    original.append(node('summary', '查看带行号的讨论原文'),
      node('pre', discussion.transcript.split(/\r?\n/).map((line,i) => (i+1) + '  ' + line).join('\n'), 'transcript-source'));
    discussionResult.append(original);
    const pointsGrid = node('div', '', 'points-grid');
    for (const point of discussion.points) {
      const card = node('article', '', 'chain-card');
      const head = node('div', '', 'point-head');
      const kindBadge = node('span', point.kind === 'open' ? '待确认' : '明确意见',
        'point-badge ' + (point.kind === 'open' ? 'point-open' : 'point-decision'));
      head.append(node('h4', point.id), kindBadge);
      card.append(head, node('p', point.text));
      for (const evidence of point.evidence) card.append(node('blockquote', '第 ' + evidence.line + ' 行 · ' + evidence.quote));
      pointsGrid.append(card);
    }
    discussionResult.append(pointsGrid);
    const rounds = discussion.rounds ?? [];
    const current = rounds.at(-1);
    if (!current) {
      if (discussion.confirmed) {
        discussionResult.append(node('h3', '旧版记录 · 已由负责人确认'), node('p', discussion.confirmedText || discussion.mainline));
      } else {
        discussionResult.append(proposalEditor());
      }
      return;
    }
    discussionResult.append(roundCard(current));
    if (rounds.length > 1) {
      const history = node('details', '', 'consensus-history');
      history.append(node('summary', '查看历史轮次（' + (rounds.length - 1) + ' 轮）'),
        ...rounds.slice(0, -1).reverse().map(roundCard));
      discussionResult.append(history);
    }
    if (discussion.confirmed) {
      discussionResult.append(node('p', '共识已确认 · 第 ' + current.number + ' 轮全员同意 · 已转入产品想法',
        'consensus-confirmed'), button('查看产品想法', openPlan));
      return;
    }
    const readyToConfirm = acknowledgedAll(discussion);
    const confirm = button('确认共识并转入产品想法', () => updateDiscussion(() => {
      const accepted = confirmConsensus(discussion);
      adopt(accepted.text);
      discussion = accepted.discussion;
      log('共识确认', '全员同意', '第 ' + current.number + ' 轮获 ' + discussion.participants.length + ' 位参与者同意，已转入产品想法',
        {round: current.number, participants: discussion.participants});
      recordEvent({event_type: EVENT_TYPES.DISCUSSION_DISTILLED, entity_ref: 'discussion', actor: 'human',
        subtype: 'CONFIRMED', evidence_ref: 'discussion.confirmedText',
        payload_ref: 'discussion.rounds[' + (current.number - 1) + ']'});
    }));
    confirm.className = 'btn-solid';
    confirm.disabled = !readyToConfirm;
    discussionResult.append(node('p', readyToConfirm ? '全员已同意本轮提案。' : '本轮全员同意后可转入产品想法。', 'hint'), confirm);
    const revise = node('details', '', 'consensus-history');
    revise.append(node('summary', '修订提案并开启新一轮'), proposalEditor(current));
    discussionResult.append(revise);
  }

  function updateDiscussion(action) {
    if (isBusy()) return;
    try {
      action();
      discussionError.textContent = '';
      renderDiscussion();
      renderDistill();
    } catch (error) {
      discussionError.textContent = error.message;
    }
  }

  function labeled(parent, title, control) {
    const label = node('label', title);
    label.append(control);
    parent.append(label);
    return control;
  }

  function proposalEditor(previous) {
    const editor = node('section', '', 'chain-card');
    editor.append(node('h3', previous ? '第 ' + (previous.number + 1) + ' 轮提案' : '起草提案'));
    let roster;
    if (!previous) {
      roster = labeled(editor, '参与者名单（每行一位）', node('textarea'));
      roster.rows = 3;
      roster.value = discussionParticipants(discussion.transcript).join('\n');
    }
    const proposal = labeled(editor, '共同决策提案', node('textarea'));
    proposal.rows = 3;
    proposal.maxLength = 2000;
    proposal.value = previous?.proposal ?? discussion.mainline;
    const decisions = discussion.points.filter(point => point.kind === 'open').map(point => {
      const field = labeled(editor, point.id + ' 的拟议决定 · ' + point.text, node('input'));
      field.maxLength = 500;
      field.value = previous?.resolutions[point.id] ?? '';
      return [point.id, field];
    });
    const responses = (previous?.votes ?? []).filter(vote => vote.stance !== 'agree').map(vote => {
      const field = labeled(editor, '回应 ' + vote.participant + ' 的意见 · ' + vote.note, node('input'));
      field.maxLength = 500;
      return [vote.participant, field];
    });
    const read = fields => Object.fromEntries(fields.map(([id, field]) => [id, field.value]));
    const submitProposal = button(previous ? '提交修订并开启新一轮' : '开启第一轮确认', () => updateDiscussion(() => {
      discussion = startConsensusRound(discussion, {
        participants: roster?.value.split(/\r?\n/).filter(line => line.trim()),
        proposal: proposal.value, resolutions: read(decisions), responses: read(responses),
      });
      const round = discussion.rounds.at(-1);
      log('共识确认', '开启第 ' + round.number + ' 轮', round.proposal,
        {round: round.number, participants: discussion.participants, responses: round.responses});
    }));
    submitProposal.className = 'btn-solid';
    editor.append(submitProposal);
    return editor;
  }

  function roundCard(round) {
    const current = discussion.rounds.at(-1) === round;
    const byName = new Map(round.votes.map(vote => [vote.participant, vote]));
    const agrees = round.votes.filter(vote => vote.stance === 'agree').length;
    const card = node('article', '', 'chain-card consensus-round');
    const roundHead = node('div', '', 'point-head');
    roundHead.append(node('h3', '第 ' + round.number + ' 轮提案'),
      node('span', agrees + ' / ' + discussion.participants.length + ' 同意',
        'point-badge ' + (agrees === discussion.participants.length ? 'point-decision' : 'point-open')));
    card.append(roundHead, node('p', round.proposal, 'chain-text'));
    for (const [id, answer] of Object.entries(round.resolutions)) card.append(node('p', id + ' · ' + answer));
    const list = node('ul');
    for (const name of discussion.participants) {
      const vote = byName.get(name);
      const row = node('li');
      const rowHead = node('div', '', 'vote-row-head');
      const stanceClass = !vote ? 'point-pending' : vote.stance === 'agree' ? 'point-decision'
        : vote.stance === 'reserve' ? 'point-reserve' : 'point-object';
      rowHead.append(
        node('span', name),
        node('span', vote ? stanceLabels[vote.stance] : '待登记', 'point-badge ' + stanceClass)
      );
      row.append(rowHead);
      if (vote?.note) row.append(node('span', (vote.point ? vote.point + ' · ' : '') + vote.note, 'vote-note'));
      if (vote && vote.stance !== 'agree') {
        const revised = discussion.rounds[round.number];
        const reply = revised?.responses[name];
        const closed = discussion.rounds.slice(round.number).find(later =>
          later.votes.some(item => item.participant === name && item.stance === 'agree'));
        if (reply) row.append(node('span', '第 ' + revised.number + ' 轮回应 · ' + reply, 'vote-note'));
        row.append(node('span', closed ? '异议已关闭 · 本人于第 ' + closed.number + ' 轮同意修订稿'
          : reply ? '等待该参与者确认修订稿' : '待回应', 'vote-note'));
      }
      list.append(row);
    }
    card.append(list);
    if (current && !discussion.confirmed && byName.size < discussion.participants.length) {
      card.append(stanceForm(discussion.participants.filter(name => !byName.has(name))));
    }
    if (current && discussion.confirmed) card.append(node('p', '已确认共识并转入产品想法', 'execution-status'));
    return card;
  }

  function stanceForm(names) {
    const form = node('div', '', 'consensus-form');
    const participant = labeled(form, '参与者', node('select'));
    participant.add(new Option('选择待登记参与者', ''));
    names.forEach(name => participant.add(new Option(name, name)));
    enhanceSelect(participant);
    const stance = labeled(form, '立场', node('select'));
    stance.add(new Option('选择立场', ''));
    for (const [id, label] of Object.entries(stanceLabels)) stance.add(new Option(label, id));
    enhanceSelect(stance);
    const point = labeled(form, '涉及要点（适用于异议）', node('select'));
    point.add(new Option('整份提案', ''));
    for (const item of discussion.points) point.add(new Option(item.id + ' · ' + item.text, item.id));
    enhanceSelect(point);
    const note = labeled(form, '意见说明（反对或保留时必填）', node('input'));
    note.maxLength = 500;
    const registerBtn = button('登记立场', () => updateDiscussion(() => {
      discussion = registerStance(discussion, {
        participant: participant.value, stance: stance.value, point: point.value, note: note.value,
      });
      const round = discussion.rounds.at(-1);
      const vote = round.votes.at(-1);
      log('共识确认', stanceLabels[vote.stance], '第 ' + round.number + ' 轮 · ' + vote.participant +
        (vote.note ? ' · ' + vote.note : ''), {round: round.number, ...vote});
    }));
    registerBtn.className = 'btn-solid';
    form.append(node('p', '请登记参与者已经表达的立场。', 'hint'), registerBtn);
    return form;
  }

  const agentErrors = new Map();
  function resetAffected(update, run) {
    runtime = update.runtime;
    for (const id of update.affected) {
      run?.blocked.delete(id);
      noteDrafts.delete(id);
      agentErrors.delete(id);
    }
  }

  function returnToDeveloper(task, output, arrangement, run) {
    const target = task.review.target;
    const source = runtime[target];
    const repairs = source.repairs ?? (source.agentOutput?.repaired ? 1 : 0);
    if (!currentAgentOutput(source) || repairs >= MAX_REPAIRS) return false;
    const reason = ('评审 ' + task.id + ' 要求修改原代码：' + output.summary.slice(0, 400) + '\n' +
      output.artifacts.map(file => file.path + '\n' + file.content).join('\n')).slice(0, 2000);
    const update = rollbackTask(task, target, reason, runtime, arrangement, 'agent');
    resetAffected(update, run);
    const retry = transition(target, 'retry', '调用开发 Agent 修订评审指出的问题', runtime, arrangement);
    runtime[target] = {...retry, repairs:repairs + 1, repairPending:reason};
    log(target, '评审退回', reason, {affected:update.affected, agent:'代码评审 Agent'});
    return true;
  }

  async function callNodeAgent(task, run = null) {
    const result = getResult();
    const arrangement = getArrangement();
    const {id} = task;
    const state = taskState(id, runtime, arrangement);
    if (autoRun !== run || isBusy() || pendingAgents.has(id) || pendingAgents.size >= arrangement.capacity ||
        !['ready', 'running', 'failed'].includes(state)) return;
    const token = {};
    const name = agentForTask(task).name;
    const note = noteDrafts.get(id)?.trim() || '';
    const saved = runtime[id];
    let started;
    const latestFailure = saved?.notes.findLast(item => ['rollback','fail','invalidated'].includes(item.action))?.note;
    const instruction = [latestFailure ? '上次问题：' + latestFailure : '', note]
      .filter(Boolean).join('\n').slice(0, 2000);
    const current = () => getResult() === result && runtime[id] === started && pendingAgents.get(id) === token;
    const update = fields => { runtime[id] = started = {...started, ...fields}; };
    try {
      const handoffs = approvedHandoffs(contextIds(id,result.plan,arrangement), runtime);
      const draft = handoffs.some(item => item.provisional);
      if (state !== 'running') {
        runtime[id] = transition(id, state === 'ready' ? 'start' : 'retry',
          '调用 ' + name, runtime, arrangement);
      }
      started = runtime[id];
      pendingAgents.set(id, token);
      agentErrors.delete(id);
      if (!run && provisional(started)) {
        resetAffected(invalidateDependents(id, '前置产物重新检验', runtime, arrangement), run);
        update({agentOutput:{...started.agentOutput, stage:undefined}});
      }
      log(id, '调用', '读取 ' + handoffs.length + ' 个前置任务的产物',
        {agent:run && currentAgentOutput(started) ? '检验 Agent' : name});
      const design = result.pipeline?.design;
      const designContext = design && {summary:design.summary, components:design.components.filter(part => task.designs?.includes(part.id))};
      const testPlan = result.pipeline?.testPlan ?? result.testPlan;
      const context = {plan:result.plan, taskId:id, handoffs, designContext,
        budget:run?.budget, economy:limits.economy,
        spec:designContext ? undefined : result.spec, cases:testPlan?.cases.filter(item => item.task === id), note:instruction};
      // 格式错误只重试检验，保留当前文件。返修请求中断时保留原文件和意见。
      let invalidReport = reviewReportIssue(task, started.agentOutput, handoffs);
      let output = run && !invalidReport && !started.repairPending && currentAgentOutput(started);
      for (;;) {
        if (!output) {
          const repair = started.repairPending;
          token.phase = repair ? '按意见修订中' : 'Agent 生成中';
          refreshExecution();
          // 旧版可能误交源码。重新生成独立报告，保留原断点和已有返修次数。
          const previous = invalidReport ? undefined : started.agentOutput;
          const data = await request('task-agent', {...context, note:invalidReport || repair || instruction, previous}, false);
          if (!current()) return;
          output = {...validateAgentOutput(data.agentOutput, task), model:data.model, attempt:started.attempts};
          const issue = reviewReportIssue(task, output, handoffs);
          if (issue) throw new Error(issue);
          if (repair && previous && !previous.artifacts.some(file =>
            output.artifacts.some(next => next.path === file.path && next.content !== file.content))) {
            throw new Error('修订未修改原文件，请核对返修意见后重试');
          }
          invalidReport = '';
          update({agentOutput:output, repairPending:undefined});
          log(id, run ? '已生成' : '待确认交付', output.summary,
            {agent:name, model:data.model, artifacts:output.artifacts.map(file => file.path)});
          for (const message of data.validations ?? []) log(id, '校验修正', message, {agent:name});
        }
        if (!run || run.paused) return;
        token.phase = '检验 Agent 逐文件核对中';
        refreshExecution();
        const data = await request('task-check', {...context, candidate:output}, false);
        if (!current()) return;
        for (const message of data.validations ?? []) log(id, '校验修正', message, {agent:'检验 Agent'});
        const inspection = {...validateInspection(data.inspection, output), model:data.model};
        if (provisional(started) && inspection.verdict !== 'pass') {
          resetAffected(invalidateDependents(id, inspection.reason, runtime, arrangement), run);
          output = {...output, stage:undefined};
        }
        output = {...output, inspection};
        update({agentOutput:output});
        const repairs = started.repairs ?? (output.repaired ? 1 : 0);
        const action = inspectionAction(task, output, inspection, repairs >= MAX_REPAIRS);
        log(id, verdictLabels[inspection.verdict], inspection.reason,
          {agent:'检验 Agent', model:data.model, files:inspection.files, action});
        if (run.paused) return;
        if (action === 'repair') {
          // 完整逐文件依据另随上一版提交，短说明为每个文件保留空间。
          const reason = ('请修正检验指出的问题：' + inspection.reason.slice(0,600) + '\n' +
            inspection.files.map(f => f.path + ' ' + f.finding.slice(0,190)).join('\n') + '\n' + instruction).slice(0, 2000);
          update({repairs:repairs + 1, repairPending:reason});
          log(id, '自动返修 ' + (repairs + 1) + '/' + MAX_REPAIRS, reason, {agent:name});
          output = undefined;
          continue;
        }
        if (action === 'block') {
          const reason = inspection.verdict !== 'pass' ? inspection.reason : output.summary;
          runtime[id] = transition(id, 'fail', reason, runtime, arrangement, task);
          if (task.review && output.verdict === 'changes_requested' && inspection.verdict === 'pass' &&
              returnToDeveloper(task, output, arrangement, run)) return;
          noteDrafts.set(id, reason);
          log(id, '转人工处理', reason, {agent:'检验 Agent'});
        } else if (draft || action === 'test') {
          update({agentOutput:{...output, stage:draft ? 'draft' : 'script'}});
          noteDrafts.delete(id);
          log(id, draft ? '草稿待复核' : '脚本待实测', draft ? '前置实测未完成，暂不交付。' : '请运行脚本后填写实际结果。');
        } else {
          runtime[id] = transition(id, 'complete', '检验 Agent 已核对交付：' + inspection.reason,
            runtime, arrangement, task);
          noteDrafts.delete(id);
          log(id, '自动交付', inspection.reason, {agent:'检验 Agent'});
        }
        return;
      }
    } catch (error) {
      if (getResult() === result && (!started || current())) {
        log(id, '调用失败', error.message, {agent:token.phase?.startsWith('检验') ? '检验 Agent' : name});
        agentErrors.set(id, error.message);
        run?.blocked.add(id);
        if (run && error.budgetStop) {
          run.paused = true;
          run.budgetStop = error.message;
        }
        if (run && error.status === 402) {
          run.paused = true;
          run.balanceError = true;
        }
      }
    } finally {
      if (pendingAgents.get(id) === token) pendingAgents.delete(id);
      if (getResult() === result) {
        suppressExecStagger = true;
        refreshExecution();
      }
    }
  }

  function eligible(task, arrangement) {
    if (!limits.drafts && pendingEvidence(task.id,runtime,arrangement).length) return false;
    const state = taskState(task.id, runtime, arrangement);
    if (state === 'ready') return true;
    if (state !== 'running') return false;
    const record = runtime[task.id];
    if (provisional(record)) {
      return record.agentOutput.stage === 'draft' && !pendingEvidence(task.id,runtime,arrangement).length;
    }
    return Boolean(currentAgentOutput(record) || record.repairPending || agentErrors.has(task.id) ||
      record.notes.at(-1)?.note?.startsWith('调用 '));
  }

  async function automate(plan) {
    if (autoRun || pendingAgents.size || isBusy() || !await ready() ||
        autoRun || pendingAgents.size || getResult()?.plan !== plan) return;
    lastRound = crypto.randomUUID();
    const budget = {id:lastRound,fen:limits.fen,calls:limits.calls};
    const run = autoRun = {paused:false, blocked:new Set(),budget};
    const active = new Map();
    const tasks = new Map(plan.tasks.map(t => [t.id, t]));
    execFilter = 'all';
    autoMessage = '';
    try {
      while (autoRun === run && getResult()?.plan === plan) {
        if (!run.paused && !isBusy()) {
          const arrangement = getArrangement();
          for (const id of arrangement.rounds.flat()) {
            if (active.size >= arrangement.capacity) break;
            if (active.has(id) || run.blocked.has(id) || !eligible(tasks.get(id), arrangement)) continue;
            active.set(id, callNodeAgent(tasks.get(id), run).finally(() => active.delete(id)));
          }
        }
        if (!active.size) break;
        await Promise.race(active.values());
      }
    } finally {
      if (autoRun === run) {
        autoRun = null;
        const remaining = plan.tasks.filter(t => runtime[t.id]?.status !== 'done');
        autoMessage = run.balanceError ? '本轮已停。DeepSeek API 账户余额不足，已保留进度。补充余额后可继续自动执行。' :
          run.budgetStop ? '本轮已停。' + run.budgetStop + ' 已保留进度。再次启动将使用新一轮预算。' :
          run.paused ? '已暂停，已生成的产物已保留。' :
          run.blocked.size ? '本轮已停。调用失败：' + [...run.blocked].join('、') + '。可继续自动执行以重试。' :
          remaining.length ? '本轮已停。请处理待实测、失败或待补充任务后继续。' : '全部任务已交付。';
        log('自动执行', '停止', autoMessage);
        refreshExecution();
      }
    }
  }

  function renderExecution(container) {
    const {plan} = getResult();
    const arrangement = getArrangement();
    const tasks = new Map(plan.tasks.map(task => [task.id, task]));
    const affected = rollbackAffectedIds(plan.tasks, arrangement, runtime, rollbackTargets);
    const taskEntries = plan.tasks.map(task => ({task, state: taskState(task.id, runtime, arrangement)}));
    const shouldStagger = !suppressExecStagger;
    suppressExecStagger = false;
    const filterCounts = {all: taskEntries.length, ready: 0, active: 0, failed: 0, done: 0};
    for (const {state} of taskEntries) {
      if (state === 'ready') filterCounts.ready++;
      else if (state === 'running' || state === 'waiting') filterCounts.active++;
      else if (state === 'failed') filterCounts.failed++;
      else if (state === 'done') filterCounts.done++;
    }
    const panel = node('div', '', 'exec-auto');
    const auto = button(autoRun ? (autoRun.paused ? '正在暂停…' : '暂停自动执行') : '自动执行与检验', () => {
      if (!autoRun) {
        for (const field of panel.querySelectorAll('input[type=number]')) if (!field.reportValidity()) return;
        return automate(plan);
      }
      autoRun.paused = true;
      refreshExecution();
    });
    auto.id = 'auto-execute';
    auto.className = 'btn-solid';
    auto.disabled = autoRun ? autoRun.paused : pendingAgents.size > 0 || !plan.tasks.some(t => eligible(t, arrangement));
    const description = node('div');
    const waitingTests = taskEntries.filter(({task,state}) => state === 'running' && task.role === '测试' &&
      currentAgentOutput(runtime[task.id])?.stage === 'script').map(e => e.task.id);
    const message = node('strong', autoRun ? (autoRun.paused ? '等待本次请求结束，不再派发。' :
      '自动执行中 · ' + filterCounts.done + '/' + plan.tasks.length + ' 已交付') :
      (autoMessage || '有空位就派发已就绪的任务'));
    message.setAttribute('role', 'status');
    description.append(message, budgetControls());
    const totals = totalUsage();
    if (lastRound) description.append(node('p','本轮 ' + usageLine(totalUsage(lastRound)), 'exec-spend'));
    if (totals.calls) description.append(node('p','有记录的累计用量 ' + usageLine(totals), 'hint'));
    description.append(node('p','每次启动自动执行会重置本轮预算，重试也计入。手动调用和规划另计。按高峰价预留，实际以账单为准。', 'hint'));
    if (limits.economy) description.append(node('p','精简前置测试，仅自动纠正一次格式。每项最多自动返修两轮。', 'hint'));
    if (!limits.drafts && waitingTests.length) description.append(node('p','已暂停依赖这些脚本的下游派发，登记实测后可继续。','hint'));
    const drafts = taskEntries.filter(({task}) => currentAgentOutput(runtime[task.id])?.stage === 'draft').map(e => e.task.id);
    if (drafts.length) description.append(node('p', '草稿待复核：' + drafts.join('、'), 'hint'));
    if (waitingTests.length) description.append(node('p', '待实测：' + waitingTests.join('、'), 'hint'));
    panel.append(description, auto);
    container.append(panel);
    const toolbar = node('div', '', 'exec-toolbar');
    const filters = node('div', '', 'exec-filters');
    filters.setAttribute('aria-label', '按任务状态筛选');
    for (const [filterId, label] of [
      ['all', '全部'],
      ['ready', '可开始'],
      ['active', '进行中·等补充'],
      ['failed', '失败待处理'],
      ['done', '已完成'],
    ]) {
      const btn = button(label + ' (' + filterCounts[filterId] + ')', () => {
        execFilter = filterId;
        suppressExecStagger = false;
        refreshExecution();
      });
      btn.className = 'exec-filter-btn';
      btn.dataset.filter = filterId;
      btn.setAttribute('aria-pressed', String(execFilter === filterId));
      filters.append(btn);
    }
    const batch = button('并行调用就绪 Agent', async () => {
      if (isBusy() || !await ready() || getResult()?.plan !== plan) return;
      const available = arrangement.rounds.flat().filter(id => taskState(id, runtime, arrangement) === 'ready');
      await Promise.all(available.slice(0, Math.max(0, arrangement.capacity - pendingAgents.size))
        .map(id => callNodeAgent(tasks.get(id))));
    });
    batch.className = 'btn-ai';
    batch.disabled = Boolean(autoRun) || pendingAgents.size >= arrangement.capacity || !filterCounts.ready;
    toolbar.append(filters, batch);
    container.append(toolbar);
    const visibleEntries = taskEntries.filter(({state}) => {
      if (execFilter === 'all') return true;
      if (execFilter === 'active') return state === 'running' || state === 'waiting';
      return state === execFilter;
    });
    if (!visibleEntries.length) {
      prevExecStates = new Map(taskEntries.map(e => [e.task.id, e.state]));
      const empty = node('p', '当前状态筛选下暂无任务，可点击「全部」查看全部节点。', 'hint');
      container.append(empty);
      return;
    }
    visibleEntries.forEach(({task, state}, idx) => {
      const card = node('article', '', 'execution-card');
      card.id = 'execution-' + task.id;
      card.dataset.role = task.role;
      card.tabIndex = -1;
      if (shouldStagger) {
        card.classList.add('stagger-in');
        card.style.setProperty('--stagger', String(Math.min(idx, 8)));
      }
      if (prevExecStates.size && prevExecStates.get(task.id) !== state) {
        card.classList.add('just-updated');
      }
      const agent = agentForTask(task);
      const output = state === 'pending' || state === 'ready' ? undefined : currentAgentOutput(runtime[task.id]);
      const pending = pendingEvidence(task.id, runtime, arrangement);
      const inFlight = pendingAgents.has(task.id);
      const head = node('div', '', 'exec-head');
      const stateLine = node('p', '', 'execution-status');
      stateLine.append(statusBadge(state, stateLabels[state], {rollbackAffected: affected.has(task.id)}),
        node('span', ' · ' + agent.name + ' · ' + taskStage(task) + (inFlight ? ' · ' + (pendingAgents.get(task.id).phase || 'Agent 生成中') : '') +
          ' · 尝试 ' + (runtime[task.id]?.attempts || 0) + ' 次', 'exec-meta-text'));
      head.append(node('h3', task.id + ' · ' + task.title), stateLine);
      card.append(head);
      const candidates = rollbackTargets(task);
      const nextTips = {
        pending: '等待前置依赖全部确认交付后即可开始。',
        ready: '下一步：点击「调用 ' + agent.name + '」自动生成，或手动点击「开始执行」。',
        running: '下一步：填写说明后「确认交付」，或点击「请求补充」/「报告失败」。',
        waiting: '下一步：填写澄清答复并点击「提交答复」恢复执行。',
        failed: candidates.length ? '下一步：在下方选定缺陷源任务执行「回退并要求重验」，或「人工重试」。' : '下一步：核查失败说明后点击「人工重试」。',
        done: '已确认交付：产物已传递并解锁下游依赖。',
      };
      if (inFlight) nextTips[state] = pendingAgents.get(task.id).phase || '正在调用 Agent…';
      else if (output?.stage === 'draft') {
        nextTips.running = pending.length ? '草稿待复核，等待 ' + pending.join('、') + ' 实测或交付。' : '前置已确认，请继续自动执行以复核草稿。';
      } else if (output?.stage === 'script') {
        nextTips.running = '脚本静态检查通过，待实测。请运行脚本后填写实际结果，失败时点「报告失败」。';
      }
      if (state === 'failed' && (runtime[task.id]?.repairs === MAX_REPAIRS ||
          (task.review && runtime[task.review.target]?.repairs === MAX_REPAIRS))) {
        nextTips.failed = '已达两轮自动返修上限，请人工核对意见并处理。';
      }
      if (state === 'ready' && pending.length) nextTips.ready = '可准备草稿，前置实测或复核未完成。';
      if (task.role === '测试' && state === 'done') nextTips.done = '已记录实测结果：' + runtime[task.id].notes.findLast(n => n.action === 'complete')?.note;
      if (nextTips[state]) {
        const tip = node('p', nextTips[state], 'exec-next-tip');
        tip.dataset.state = state;
        card.append(tip);
      }
      const specs = node('div', '', 'task-specs');
      const addSpecRow = (key, val) => {
        const row = node('div', '', 'task-spec-row');
        row.append(node('span', key, 'spec-key'), node('span', val, 'spec-val'));
        specs.append(row);
      };
      addSpecRow('职责', agent.duty);
      if (runtime[task.id]?.repairPending) addSpecRow('待修订',runtime[task.id].repairPending);
      if (runtime[task.id]?.repairs) addSpecRow('自动返修', runtime[task.id].repairs + ' / ' + MAX_REPAIRS + ' 轮');
      addSpecRow('预期交付物', task.output);
      addSpecRow('前置', arrangement.dependencies[task.id].map(id => id + ' ' + stateLabels[taskState(id, runtime, arrangement)]).join('、') || '无');
      if (task.test) addSpecRow('测试目标', task.test.targets.map(id => id + ' ' + tasks.get(id).title).join('、'));
      if (task.review) {
        addSpecRow('评审对象', task.review.target + ' ' + tasks.get(task.review.target).title);
        addSpecRow('验收', task.acceptance);
      }
      card.append(specs);
      if (task.test) card.append(...renderCases(task));
      if (output) {
        const outputBox = node('div', '', 'exec-output');
        if (output.inspection) {
          const check = output.inspection;
          const details = node('details', '', 'exec-inspection');
          details.append(node('summary', '检验 Agent · ' + verdictLabels[check.verdict] + ' · ' + check.reason));
          for (const f of check.files) details.append(node('p', f.path + ' · ' + f.finding));
          outputBox.append(details);
        }
        outputBox.append(node('p', (output.verdict ? verdictLabels[output.verdict] + ' · ' : '') +
          'DeepSeek · ' + output.model + ' · ' + output.summary));
        for (const file of output.artifacts) {
          const detail = node('details', '', 'agent-artifact');
          const pre = node('pre', file.content);
          const preHScroll = createNeuHScroll(pre, file.path + ' 横向位置滑块');
          detail.append(node('summary', file.path), pre, preHScroll.wrap,
            button('下载文件', () => download(file.path.split('/').at(-1), file.content, 'text/plain;charset=utf-8')));
          detail.addEventListener('toggle', () => { if (detail.open) requestAnimationFrame(preHScroll.sync); });
          outputBox.append(detail);
        }
        card.append(outputBox);
      }
      const allowed = {ready:['start'],running:['ask','fail','complete'],waiting:['answer'],failed:['retry']}[state] || [];
      if (allowed.length) {
        const label = node('label', task.role === '测试' ? '处理说明／实际测试结果' : '处理说明／交付物位置');
        const note = node('textarea');
        note.rows = 2;
        note.maxLength = 2000;
        note.value = noteDrafts.get(task.id) ?? '';
        note.disabled = Boolean(autoRun) || inFlight;
        note.addEventListener('input', () => noteDrafts.set(task.id, note.value));
        label.append(note);
        const actions = node('div', '', 'execution-actions');
        const error = node('p', '', 'error');
        error.setAttribute('role','alert');
        if (allowed.some(action => ['start','complete','retry'].includes(action))) {
          const invoke = button((output ? '重新调用 ' : '调用 ') + agent.name, async () => {
            if (!isBusy() && await ready() && getResult()?.plan === plan) await callNodeAgent(task);
          });
          invoke.className = 'btn-ai';
          invoke.disabled = Boolean(autoRun) || inFlight || pendingAgents.size >= arrangement.capacity;
          actions.append(invoke);
        }
        for (const action of allowed) {
          const control = button(actionLabels[action], () => {
          try {
            const evidence = note.value.trim() || (action === 'complete' && output && task.role !== '测试'
              ? '已确认 ' + output.artifacts.map(file => file.path).join('、') : '');
            const next = transition(task.id, action, evidence, runtime, arrangement);
            if (provisional(runtime[task.id]) && action !== 'complete') {
              resetAffected(invalidateDependents(task.id, evidence, runtime, arrangement));
            }
            runtime[task.id] = next;
            autoMessage = '';
            log(task.id, actionLabels[action], evidence);
            if (action === 'ask' || action === 'answer') recordEvent({event_type: EVENT_TYPES.HUMAN_INTERVENTION,
              entity_ref: task.id, t_id: task.id, batch_id: batchIdFor(task.id, arrangement),
              subtype: HUMAN_INTERVENTION_TYPES.FIELD_CLARIFICATION, actor: 'human',
              payload_ref: 'runtime.' + task.id + '.notes[' + (runtime[task.id].notes.length - 1) + '].note',
              evidence_ref: 'runtime.' + task.id + '.notes'});
            noteDrafts.delete(task.id);
            suppressExecStagger = true;
            refreshExecution();
          } catch (issue) { error.textContent = issue.message; }
          });
          if (action === 'complete') {
            control.className = 'btn-solid';
            if (task.role === '测试') control.textContent = '记录实测通过';
          }
          else if (action === 'fail') control.className = 'btn-danger-soft';
          control.disabled = Boolean(autoRun) || inFlight || (action === 'complete' &&
            Boolean(pending.length || runtime[task.id]?.repairPending || output?.stage === 'draft' || (output?.verdict && output.verdict !== 'pass') || (output?.inspection && output.inspection.verdict !== 'pass')));
          actions.append(control);
        }
        if (state === 'failed' && candidates.length) {
          const rollbackBox = node('div', '', 'exec-rollback-box');
          const targetLabel = node('label', '回退目标');
          const targets = node('select');
          targets.append(new Option('选定确认有缺陷的实现任务', ''));
          for (const id of candidates) targets.append(new Option(id + ' · ' + tasks.get(id).title, id));
          if (candidates.length === 1) targets.value = candidates[0];
          targetLabel.append(targets);
          enhanceSelect(targets);
          const impact = node('p', '', 'hint');
          const rollback = button('回退并要求重验', () => {
            try {
              const id = targets.value;
              const update = rollbackTask(task, id, note.value, runtime, arrangement);
              autoMessage = '';
              resetAffected(update);
              log(task.id, '回退到 ' + id, note.value.trim() + '。需重新验证：' + update.affected.join('、'),
                {rollbackTarget: id, affected: update.affected});
              recordEvent({event_type: EVENT_TYPES.HUMAN_INTERVENTION, entity_ref: id, t_id: id,
                batch_id: batchIdFor(id, arrangement), subtype: HUMAN_INTERVENTION_TYPES.ROLLBACK_DECISION,
                reason_code: reasonForCheckpoint(task), actor: 'human',
                payload_ref: 'runtime.' + task.id + '.notes[' + (runtime[task.id].notes.length - 1) + '].note',
                evidence_ref: 'runtime.' + task.id + '.status'});
              noteDrafts.delete(task.id);
              suppressExecStagger = true;
              refreshExecution();
            } catch (issue) { error.textContent = issue.message; }
          });
          rollback.className = 'btn-warn-soft';
          const showImpact = () => {
            rollback.disabled = Boolean(autoRun) || !targets.value;
            impact.textContent = targets.value ? '修复 ' + targets.value + ' 后重新验证 ' +
              rollbackScope(targets.value, arrangement).join('、') + '。' : '选定实现任务后可预览影响范围。';
            if (targets.value) recordEvent({event_type: EVENT_TYPES.ROLLBACK_PREVIEW,
              entity_ref: targets.value, t_id: targets.value, batch_id: batchIdFor(targets.value, arrangement),
              affected_task_ids: rollbackScope(targets.value, arrangement),
              reason_code: reasonForCheckpoint(task), actor: 'human',
              evidence_ref: 'runtime.' + task.id + '.status'});
          };
          targets.addEventListener('change', () => {
            if (targets.value) recordEvent({event_type: EVENT_TYPES.ROLLBACK_TARGET_SELECTED,
              entity_ref: targets.value, t_id: targets.value, batch_id: batchIdFor(targets.value, arrangement),
              actor: 'human', reason_code: reasonForCheckpoint(task),
              evidence_ref: 'runtime.' + task.id + '.status'});
          });
          targets.addEventListener('change', showImpact);
          showImpact();
          rollbackBox.append(targetLabel, impact);
          card.append(rollbackBox);
          actions.append(rollback);
        }
        if (agentErrors.has(task.id)) error.textContent = agentErrors.get(task.id);
        card.append(label, actions, error);
      }
      const list = node('ul', '', 'execution-history');
      for (const item of runtime[task.id]?.notes || []) list.append(node('li',
        new Date(item.time).toLocaleTimeString('zh-CN') + ' · ' + historyText(item)));
      if (list.childElementCount) card.append(list);
      container.append(card);
    });
    prevExecStates = new Map(taskEntries.map(e => [e.task.id, e.state]));
  }

  document.getElementById('export-task-md').addEventListener('click', () => {
    const result = getResult();
    if (!result) return;
    const arrangement = getArrangement();
    const lines = ['# ' + result.plan.project + ' · task.md', '', '执行记录包含人工处理与 Agent 检验。静态检验不代表实际测试结果。', ''];
    for (const task of result.plan.tasks) {
      lines.push('## ' + task.id + ' · ' + task.title, '',
        '- 工种：' + task.role, '- 执行 Agent：' + agentForTask(task).name,
        '- 工作类型：' + taskStage(task), '- 需求：' + task.requirements.join('、'),
        '- 设计：' + (task.designs?.join('、') || '已有设计规格'),
        '- 输入：' + (task.inputs.join('、') || '设计规格'),
        '- 前置任务：' + (arrangement.dependencies[task.id].join('、') || '无'),
        '- 交付物：' + task.output, '- 验收：' + task.acceptance,
        '- 执行状态：' + stateLabels[taskState(task.id, runtime, arrangement)], '');
      if (task.test) lines.push('- 测试层次：' + testLevelLabels[task.test.level],
        '- 验证及失败定位范围：' + task.test.targets.join('、'));
      if (task.review) lines.push('- 评审对象：' + task.review.target);
      const output = currentAgentOutput(runtime[task.id]);
      if (output) lines.push('- Agent 产物：' + output.artifacts.map(file => file.path).join('、'),
        '- 模型：DeepSeek · ' + output.model);
      if (output?.stage) lines.push(output.stage === 'script' ? '- 脚本已审批，待实测' : '- 草稿待复核，尚未交付');
      if (output?.inspection) lines.push('- 检验 Agent：' + verdictLabels[output.inspection.verdict] + ' · ' +
        output.inspection.reason, ...output.inspection.files.map(file => '  - ' + file.path + ' · ' + file.finding));
      const testPlan = result.pipeline?.testPlan ?? result.testPlan;
      for (const test of testPlan?.cases.filter(test => test.task === task.id) ?? []) {
        lines.push('', '### ' + test.id + ' · ' + test.title, '',
          '前置条件：' + test.setup, '',
          ...test.steps.map((step, index) => (index + 1) + '. ' + step), '', '预期结果：' + test.expected, '');
      }
      for (const item of runtime[task.id]?.notes || []) lines.push('- ' + historyText(item));
      lines.push('');
    }
    download('task.md', lines.join('\n'), 'text/markdown;charset=utf-8');
  });
  document.getElementById('export-activity').addEventListener('click', () => {
    download('运行与交互记录.json', JSON.stringify({events, runtime, discussion,
      structured_events: getStructuredEvents(), summary: buildSummary()},null,2), 'application/json');
  });
  renderDistill();
  return {
    recordUsage(stage,endpoint,usage,round) {
      if (!usage?.calls) return;
      const kind = endpoint === 'task-agent' ? '生成' : endpoint === 'task-check' ? '检验' : '规划';
      log(stage, kind + '用量', usageLine(usage), {usage,round});
    },
    log, renderExecution,
    getRuntime() { return runtime; },
    reset() { events = []; this.resetRuntime(); discussion = undefined; discussionResult.replaceChildren();
      renderDistill(); renderActivity(); },
    resetRuntime() { lastRound = null; autoRun = null; autoMessage = ''; runtime = {}; execFilter = 'all'; prevExecStates.clear(); suppressExecStagger = false; pendingAgents.clear(); agentErrors.clear(); noteDrafts.clear(); },
    snapshot() { return structuredClone({events, runtime, discussion}); },
    restore(value, plan, arrangement) {
      const restored = value || {events:[], runtime:{}};
      if (!Array.isArray(restored.events) || restored.events.length > 10000 ||
          restored.events.some(event => typeof event.stage !== 'string' || typeof event.message !== 'string' ||
            typeof event.status !== 'string' || typeof event.time !== 'string')) throw new Error('运行日志格式无效');
      validateRuntime(restored.runtime, plan, arrangement);
      if (restored.discussion) {
        if (typeof restored.discussion.transcript !== 'string') throw new Error('讨论原文无效');
        validateDiscussion(restored.discussion, restored.discussion.transcript);
        validateConsensus(restored.discussion);
      }
      this.resetRuntime();
      events = restored.events; runtime = restored.runtime; discussion = restored.discussion;
      // 旧版静态通过的测试仍可能误用契约。只重开命中确定问题的未实测脚本，保留原文件。
      const contracts = new Set(plan.tasks.filter(t => t.kind === 'contract' || t.role === '产品设计').map(t => t.id));
      for (const task of plan.tasks) {
        const record = runtime[task.id];
        if (task.role !== '测试' || !provisional(record)) continue;
        const files = contextIds(task.id,plan,arrangement).filter(id => contracts.has(id))
          .flatMap(id => currentAgentOutput(runtime[id])?.artifacts ?? []);
        const issues = testContractIssues(task,record.agentOutput,files);
        if (!issues.length) continue;
        const reason = ('旧脚本复核：' + issues.join(' ')).slice(0,2000);
        resetAffected(invalidateDependents(task.id, reason, runtime, arrangement));
        const repairs = record.repairs ?? (record.agentOutput.repaired ? 1 : 0);
        const candidate = {...record, agentOutput:{...record.agentOutput,inspection:undefined,stage:undefined}};
        runtime[task.id] = repairs < MAX_REPAIRS ?
          {...candidate,repairs:repairs+1,repairPending:reason} :
          {...candidate,status:'failed',notes:[...candidate.notes,{action:'fail',note:reason,time:new Date().toISOString()}]};
        log(task.id, repairs < MAX_REPAIRS ? '待返修' : '转人工处理',reason);
      }
      if (discussion) transcript.value = discussion.transcript;
      renderActivity(); renderDiscussion(); renderDistill();
    },
  };
}
