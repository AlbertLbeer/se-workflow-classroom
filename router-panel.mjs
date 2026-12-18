import campusExample from './examples/router-spec.json';
import retExample from './examples/ret-001-router-spec.json';
import travelExample from './spec/cases/travel/spec.confirmed.json';
import { createProjectRouter, beginModuleDispatch, finishModuleDispatch, mockModuleRunner, pauseModule, resumeModule, requestModuleChange, resolveModuleChange } from './project-router.mjs';
import { createRouterStore, openRouterDatabase } from './router-store.mjs';
import { statusBadge } from './status.mjs';
import { importConfirmedSpec } from './travel-spec.mjs';

const preferenceKey = 'se-workflow.router.preferences.v1';
const examples = {ret001: retExample, travel: travelExample, campus: campusExample};
const statusLabels = {
  ready: ['ready', '可调度'],
  waiting: ['waiting', '等待依赖'],
  running: ['running', '执行中'],
  completed: ['done', '已完成'],
  failed: ['failed', '执行失败'],
  suspended: ['waiting', '变更挂起'],
  paused: ['waiting', '已暂停'],
};
const changeLabels = {pending: '待人工决策', approved: '已批准', rejected: '已拒绝'};
const eventLabels = {
  spec_confirmed: '确认规格', module_dispatched: '调度模块', module_completed: '交付通过',
  module_failed: '交付失败', module_paused: '暂停模块', module_resumed: '恢复模块', change_requested: '提交变更', change_approved: '批准变更', change_rejected: '拒绝变更',
};

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function list(items, ordered = false) {
  const node = element(ordered ? 'ol' : 'ul');
  node.append(...items.map(text => element('li', text)));
  return node;
}

function detail(label, ...children) {
  const node = element('details', '', 'router-detail');
  node.append(element('summary', label), ...children);
  return node;
}

function evidenceView(evidence) {
  const files = evidence.files.map(file => detail(file.path, element('pre', file.content)));
  const items = evidence.acceptance.map(item => {
    const row = element('li');
    row.append(element('strong', (item.result === 'passed' ? '通过 · ' : '失败 · ') + item.criterion),
      element('p', item.evidence));
    return row;
  });
  const acceptance = element('ul');
  acceptance.append(...items);
  const source = evidence.provenance === 'mixed' ? '混合调试交付' :
    evidence.executor === 'mock' ? '模拟交付' : '真实 Agent 交付与自检';
  return detail(source + ' · v' + evidence.revision, element('p', evidence.summary), ...files, acceptance);
}

function moduleView(module, modulesById, changePause, busy) {
  const node = element('article', '', 'router-module');
  const heading = element('div', '', 'router-module-head');
  heading.append(element('h4', module.id + ' · ' + module.title), statusBadge(...statusLabels[module.status]));
  const dependencies = module.dependencies.map(id => modulesById.get(id));
  const description = dependencies.map(item => item.id + ' ' + item.title + '（' + statusLabels[item.status][1] + '）');
  const contracts = (module.contractDependencies ?? []).map(id => modulesById.get(id));
  if (['ready', 'waiting', 'failed', 'running', 'paused'].includes(module.status)) {
    const button = element('button', module.status === 'paused' ? '恢复' : '暂停');
    button.type = 'button';
    button.disabled = busy;
    button.addEventListener('click', () => changePause(module.id, module.status === 'paused'));
    heading.append(button);
  }
  node.append(heading,
    element('p', '运行修订 v' + module.revision + ' · 规格 ' + (module.specVersion ?? 'v1.0') + ' · 执行 ' + module.attempts + ' 次', 'hint'),
    element('p', '交付依赖：' + (description.join('、') || '无'), 'router-dependencies'));
  if (contracts.length) {
    node.append(detail('契约引用 · ' + contracts.map(item => item.id + ' ' + item.title).join('、'),
      element('p', '调度时读取当前接口约定，无需等待对应模块交付。'),
      ...contracts.map(item => detail(item.id + ' · 运行修订 v' + item.revision, element('p', item.contract)))));
  }
  node.append(detail('设计内容、接口约定与验收条件', element('p', module.design), element('p', module.contract),
    list(module.acceptance)));
  if (module.error) node.append(element('p', module.error, 'error'));
  if (module.evidence) node.append(evidenceView(module.evidence));
  return node;
}

function changeView(change, resolve, busy) {
  const node = element('article', '', 'router-change');
  const heading = element('div', '', 'router-module-head');
  heading.append(element('h4', change.id + ' · ' + change.moduleId),
    element('span', changeLabels[change.status], 'router-tag'));
  node.append(heading, element('p', change.summary),
    element('p', '影响模块：' + change.affectedModuleIds.join('、'), 'hint'),
    element('p', '规格版本：' + (change.previousSpecVersion ?? 'v1.0') + ' → ' +
      (change.resultingSpecVersion ?? '待决策'), 'hint'),
    change.rule ? detail('业务规则差异', element('p', change.rule.label + '：' + change.rule.previousValue + ' ' +
      change.rule.unit + ' → ' + change.rule.value + ' ' + change.rule.unit),
      element('p', '适用新申请；关联 ' + change.rule.acceptanceId + '。接口约定继续使用冻结契约。')) :
      detail('变更前后的接口约定', element('h5', '原接口约定'), element('p', change.previousContract),
        element('h5', '新接口约定'), element('p', change.contract)));
  if (change.invalidated.length) {
    node.append(detail('已失效交付 · ' + change.invalidated.map(item => item.moduleId + ' v' + item.revision).join('、'),
      ...change.invalidated.map(item => detail(item.moduleId + ' v' + item.revision, evidenceView(item.evidence)))));
  }
  if (change.decision) node.append(element('p', change.decision.actor + ' · ' + changeLabels[change.status] + ' · ' + change.decision.reason, 'hint'));
  if (change.status === 'pending') {
    const reason = element('input');
    reason.placeholder = '审核理由';
    reason.setAttribute('aria-label', '审核理由');
    node.append(reason);
    const actions = element('div', '', 'router-actions');
    for (const [approved, label] of [[true, '批准'], [false, '拒绝']]) {
      const button = element('button', label, approved ? 'btn-solid' : '');
      button.type = 'button';
      button.disabled = busy;
      button.addEventListener('click', () => resolve(change, approved, reason.value));
      actions.append(button);
    }
    node.append(actions);
  }
  return node;
}

function eventView(event) {
  const entry = element('li');
  const time = element('time', new Date(event.at).toLocaleString('zh-CN', {hour12: false}), 'hint');
  time.dateTime = event.at;
  const moduleVersion = event.revision ? event.moduleId + ' v' + event.revision : event.moduleId;
  const scope = [eventLabels[event.type], moduleVersion, event.changeId, event.actor].filter(Boolean).join(' · ');
  entry.append(element('strong', scope), element('p', event.detail), time);
  return entry;
}

function projectStatus(modules, changes) {
  if (changes.some(change => change.status === 'pending')) return '待人工决策';
  if (modules.every(module => module.status === 'completed')) return '已完成';
  if (modules.some(module => module.status === 'failed')) return '有模块失败';
  if (modules.some(module => module.attempts > 0)) return '调度中';
  return '待运行';
}

function fillSelect(select, entries, selected) {
  select.replaceChildren(...entries.map(([value, label]) => new Option(label, value, false, value === selected)));
}

function parseSpec(source) {
  try { return JSON.parse(source); } catch { throw new Error('设计规格不是有效的 JSON。'); }
}

function dispatchable(module) {
  return module.status === 'ready' || module.status === 'failed';
}

export function createRouterPanel(root, {runAgent} = {}) {
  const byId = id => root.querySelector('#router-' + id);
  const importInput = byId('import');
  const exampleSelect = byId('example-case');
  const modeSelect = byId('mode');
  const exampleButton = byId('example');
  const newExampleButton = byId('new-example');
  const projectSelect = byId('project');
  const moduleSelect = byId('change-module');
  const dispatchSelect = byId('dispatch-module');
  const changeForm = byId('change-form');
  const reasonInput = byId('change-reason');
  const contractInput = byId('change-contract');
  const kindInput = byId('change-kind');
  const ruleSelect = byId('change-rule');
  const ruleValue = byId('rule-value');
  const exportButton = byId('export');
  const stepButton = byId('step');
  const draft = byId('draft');
  const draftForm = byId('draft-form');
  const draftJson = byId('draft-json');
  const draftConfirm = byId('draft-confirm');
  const feedback = byId('message');
  const errorText = byId('error');
  const store = createRouterStore({getItem: key => localStorage.getItem(key)}, () => openRouterDatabase(indexedDB));
  let projects = new Map();
  let active;
  let open;
  let busy = false;
  let initializing = true;

  function readPreference(provider) {
    try { return JSON.parse(provider().getItem(preferenceKey)); } catch { return null; }
  }

  function savePreference() {
    const value = JSON.stringify({active, open});
    for (const provider of [() => sessionStorage, () => localStorage]) {
      try { provider().setItem(preferenceKey, value); } catch { /* 视图偏好不影响运行记录。 */ }
    }
  }

  function refresh(cache) {
    projects = new Map(cache.projects.map(run => [run.id, run]));
    if (!projects.has(active)) active = projects.keys().next().value ?? '';
  }

  const preference = readPreference(() => sessionStorage) ?? readPreference(() => localStorage) ?? store.legacyPreference;
  active = preference.active;
  open = preference.open === true;

  function render() {
    const run = projects.get(active);
    const state = run?.state;
    byId('empty').hidden = initializing || Boolean(state);
    byId('workspace').hidden = !state;
    byId('project-select').hidden = !state;
    importInput.disabled = exampleSelect.disabled = modeSelect.disabled = exampleButton.disabled = newExampleButton.disabled = projectSelect.disabled =
      draftForm.querySelector('button[type="submit"]').disabled = busy || initializing;
    if (!state) return;

    const {spec, modules, changes, events} = state;
    const counts = new Map();
    for (const {state} of projects.values()) {
      const name = state.spec.project;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const indexes = new Map();
    fillSelect(projectSelect, [...projects.values()].map(run => {
      const name = run.state.spec.project;
      const index = (indexes.get(name) ?? 0) + 1;
      indexes.set(name, index);
      return [run.id, counts.get(name) > 1 ? name + ' · 运行 ' + index : name];
    }), active);
    byId('project-name').textContent = spec.project;
    byId('project-summary').textContent = spec.summary;
    byId('project-status').textContent = projectStatus(modules, changes) + ' · ' +
      (state.mode === 'agent' ? '真实 Agent' : '模拟演练') + ' · ' + (state.specVersion ?? 'v1.0');
    const baseline = byId('baseline');
    baseline.hidden = !spec.source;
    baseline.replaceChildren();
    if (spec.source) {
      const {specId, version, digest, confirmedBy, confirmedAt} = spec.source;
      const label = '确认规格基线 · ' + specId + ' · ' + version;
      baseline.append(detail(label, element('p', [confirmedBy, confirmedAt].filter(Boolean).join(' · ')),
        element('p', '确认规格摘要'), element('code', digest)));
    }
    const complete = modules.filter(module => module.status === 'completed').length;
    const available = modules.filter(dispatchable);
    const waiting = modules.filter(module => module.status === 'waiting' || module.status === 'suspended').length;
    byId('modules-summary').textContent = complete + ' / ' + modules.length + ' 个模块已完成 · ' +
      available.length + ' 个可派发或重试 · ' + waiting + ' 个等待或挂起';
    const availableOptions = available.map(module => [module.id, module.id + ' · ' + module.title +
      (module.status === 'failed' ? '（可重试）' : '')]);
    const selectedDispatch = available.find(module => module.id === dispatchSelect.value) ??
      available.find(module => module.status === 'ready') ?? available[0];
    fillSelect(dispatchSelect, availableOptions.length ? availableOptions : [['', '暂无可派发模块']], selectedDispatch?.id);
    stepButton.disabled = dispatchSelect.disabled = busy || !available.length;
    stepButton.textContent = state.mode === 'agent' ? '派发真实 Agent' : '运行模拟 Worker';
    const modulesById = new Map(modules.map(module => [module.id, module]));
    byId('modules').replaceChildren(...modules.map(module => moduleView(module, modulesById, (id, resume) =>
      action(() => commit(run, state => resume ? resumeModule(state,id) : pauseModule(state,id),
        resume ? '已恢复模块' : '已暂停模块')), busy)));
    for (const control of changeForm.elements) control.disabled = busy;
    if (moduleSelect.options.length !== modules.length ||
        Array.from(moduleSelect.options).some((option, index) => option.value !== modules[index].id)) {
      fillSelect(moduleSelect, modules.map(module => [module.id, module.id + ' · ' + module.title]));
    }
    updateRuleFields();
    const resolve = (change, approved, reason) => decide(run, change, approved, reason);
    byId('changes').replaceChildren(...[...changes].reverse().map(change => changeView(change, resolve, busy)));
    byId('events').replaceChildren(...[...events].reverse().map(eventView));
  }

  function updateRuleFields() {
    const module = projects.get(active)?.state.modules.find(item => item.id === moduleSelect.value);
    const rules = module?.rules ?? [];
    const selected = ruleSelect.value;
    fillSelect(ruleSelect, rules.map(rule => [rule.id, rule.label]), selected);
    kindInput.options[1].disabled = !rules.length;
    if (!rules.length) kindInput.value = 'contract';
    const isRule = kindInput.value === 'rule';
    byId('rule-fields').hidden = !isRule;
    byId('contract-fields').hidden = isRule;
    contractInput.required = !isRule;
    ruleValue.required = isRule;
    const rule = rules.find(item => item.id === ruleSelect.value);
    byId('rule-before').textContent = rule ? '当前值 ' + rule.value + ' ' + rule.unit : '';
  }

  async function commit(run, change, message) {
    const {cache, conflict} = await store.update(run, change);
    refresh(cache);
    if (conflict) throw new Error('此运行已在另一个标签页更新。已同步最新状态，请核对后重新操作。');
    feedback.textContent = message;
  }

  function selectProject(id, message) {
    active = id;
    changeForm.reset();
    moduleSelect.replaceChildren();
    dispatchSelect.replaceChildren();
    feedback.textContent = message;
    savePreference();
  }

  async function loadSpec(input, {fresh = false} = {}) {
    const spec = await importConfirmedSpec(input);
    const {cache, id, existing, sameName} = await store.open(createProjectRouter(spec, {mode:modeSelect.value}), {fresh});
    refresh(cache);
    const message = sameName ? '已建立独立运行，原有运行可在项目列表中打开。' : '已导入确认规格并建立模块依赖。';
    selectProject(id, existing ? '已打开此规格的最近一次运行。' : message);
  }

  async function action(fn) {
    if (busy || initializing) return false;
    busy = true;
    errorText.textContent = store.warning;
    render();
    try {
      await fn();
      return true;
    } catch (error) {
      feedback.textContent = '';
      errorText.textContent = error.message;
      return false;
    } finally {
      busy = false;
      render();
    }
  }

  async function step() {
    if (busy || initializing) return;
    const run = projects.get(active);
    const {state} = run;
    const nextModule = state.modules.find(module => module.id === dispatchSelect.value && dispatchable(module));
    if (!nextModule) return;
    await action(async () => {
      const executor = state.mode === 'agent' ? 'agent' : 'mock';
      const started = beginModuleDispatch(state, nextModule.id, {executor});
      await commit(run, () => started.state, '已派发 ' + nextModule.id + '，等待交付');
      render();
      let response;
      try {
        response = {result:executor === 'agent' ? await runAgent(started.job) : mockModuleRunner(started.job)};
      } catch (error) { response = {error}; }
      refresh(await store.read());
      const current = projects.get(run.id);
      const next = finishModuleDispatch(current.state, started.job, response);
      const module = next.modules.find(item => item.id === nextModule.id);
      await commit(current, () => next, module.id + ' · ' + statusLabels[module.status][1]);
    });
    if (!stepButton.disabled) stepButton.focus({preventScroll: true});
  }

  async function decide(run, change, approved, reason) {
    const saved = await action(() => commit(run, state => resolveModuleChange(state, change.id, approved, {reason}),
      '变更 ' + change.id + (approved ? ' 已批准，受影响模块按依赖重新排队。' : ' 已拒绝，已解除此次变更造成的挂起。')));
    if (saved && approved && !stepButton.disabled) stepButton.focus({preventScroll: true});
  }

  exampleButton.addEventListener('click', () => action(() => loadSpec(examples[exampleSelect.value])));
  newExampleButton.addEventListener('click', () => action(() => loadSpec(examples[exampleSelect.value], {fresh: true})));
  importInput.addEventListener('change', () => {
    const file = importInput.files[0];
    importInput.value = '';
    if (!file) return;
    void action(async () => {
      if (file.size > 1024 * 1024) throw new Error('设计规格 JSON 最大为 1 MB。');
      const source = (await file.text()).replace(/^\uFEFF/, '');
      await loadSpec(parseSpec(source));
    });
  });
  projectSelect.addEventListener('change', () => {
    const id = projectSelect.value;
    void action(async () => {
      refresh(await store.read());
      if (projects.has(id)) selectProject(id, '已切换项目。');
    });
  });
  stepButton.addEventListener('click', step);
  moduleSelect.addEventListener('change', () => {ruleValue.value = ''; updateRuleFields();});
  kindInput.addEventListener('change', updateRuleFields);
  ruleSelect.addEventListener('change', () => {ruleValue.value = ''; updateRuleFields();});
  exportButton.addEventListener('click', () => {
    const state = projects.get(active).state;
    const payload = JSON.stringify(state, null, 2);
    const url = URL.createObjectURL(new Blob([payload], {type:'application/json'}));
    const link = element('a');
    link.href = url;
    link.download = 'router-' + state.runId + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  changeForm.addEventListener('submit', event => {
    event.preventDefault();
    const run = projects.get(active);
    void action(async () => {
      const request = {moduleId: moduleSelect.value, summary: reasonInput.value, ...(kindInput.value === 'rule' ?
        {ruleId:ruleSelect.value, value:Number(ruleValue.value)} : {contract:contractInput.value})};
      await commit(run, state => requestModuleChange(state, request), '已提交变更，受影响模块等待人工决策。');
      changeForm.reset();
    });
  });
  draftForm.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !draftConfirm.checked) return;
    void action(async () => {
      const spec = parseSpec(draftJson.value);
      await loadSpec({...spec, confirmed: true});
      draft.open = false;
      draft.hidden = true;
    });
  });

  feedback.textContent = '正在读取协调进度。';
  render();
  void store.ready.then(cache => {
    refresh(cache);
    initializing = false;
    feedback.textContent = '';
    errorText.textContent = store.warning;
    render();
  });
  return {
    wasOpen: () => open,
    setOpen(value) {
      if (open === value) return;
      open = value;
      savePreference();
    },
    openDraft(spec) {
      draftJson.value = JSON.stringify(spec, null, 2);
      draftConfirm.checked = false;
      draft.hidden = false;
      draft.open = true;
      draftJson.focus();
    },
  };
}
