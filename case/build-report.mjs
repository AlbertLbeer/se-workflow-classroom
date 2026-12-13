// 把两种模式的运行记录渲染成一份可直接讲解的 HTML 报告。
import {readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';

const recordsDir = fileURLToPath(new URL('./records/', import.meta.url));
const v1Dir = fileURLToPath(new URL('./dev/v1/', import.meta.url));
const appDir = fileURLToPath(new URL('./app/', import.meta.url));

const layered = JSON.parse(await readFile(new URL('./records/layered-dev/run.json', import.meta.url), 'utf8'));
const single = JSON.parse(await readFile(new URL('./records/single-dev/run.json', import.meta.url), 'utf8'));

function formatStamp(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value ?? '');
  const part = number => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${part(date.getMonth() + 1)}-${part(date.getDate())} ${part(date.getHours())}:${part(date.getMinutes())}`;
}

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function badge(text, kind = '') {
  return `<span class="badge ${kind}">${esc(text)}</span>`;
}

function fileRows(files, {sources = false} = {}) {
  if (!files?.length) return '<p class="muted">无文件输入。</p>';
  return `<table class="files"><thead><tr><th>文件</th>${sources ? '<th>来源</th>' : ''}<th>大小</th><th>sha256</th></tr></thead><tbody>${
    files.map(file => `<tr><td><code>${esc(file.path)}</code></td>${sources ? `<td>${esc(file.source ?? '')}</td>` : ''}` +
      `<td>${file.bytes ? `${file.bytes} B` : ''}</td><td class="hash">${esc(file.sha256 ?? '')}</td></tr>`).join('')
  }</tbody></table>`;
}

function assertionList(assertions) {
  if (!assertions?.length) return '<p class="muted">没有断言记录。</p>';
  return `<ul class="assertions">${assertions.map(assertion => `<li class="${assertion.passed ? 'pass' : 'fail'}">
    <span class="mark">${assertion.passed ? '✓' : '✗'}</span>
    <span class="assert-name">${esc(assertion.name)}</span>
    ${assertion.detail ? `<span class="assert-detail">${esc(assertion.detail)}</span>` : ''}
  </li>`).join('')}</ul>`;
}

function instructionBlock(handoff) {
  return `<div class="handoff-meta">
    <div><span class="muted">契约版本</span><strong>${esc(handoff.contractVersion)}</strong></div>
    <div><span class="muted">交接类型</span><strong>${handoff.kind === 'task-handoff' ? '按任务交接' : '累计上下文'}</strong></div>
    <div><span class="muted">输入文件</span><strong>${handoff.inputs.length}</strong></div>
    <div><span class="muted">验收编号</span><strong>${esc(handoff.acceptance.join('、'))}</strong></div>
  </div>
  <h5>任务说明</h5><p class="prose">${esc(handoff.instructions)}</p>
  <h5>本任务收到的接口约定</h5><pre class="code">${esc(handoff.contract)}</pre>
  ${handoff.upstreamContracts?.length ? `<h5>上游冻结契约</h5>${handoff.upstreamContracts.map(item =>
    `<p class="muted">${esc(item.moduleId)} v${item.revision}</p><pre class="code">${esc(item.contract)}</pre>`).join('')}` : ''}
  <h5>边界与共享约束</h5><ul class="boundaries">${handoff.boundaries.map(item => `<li>${esc(item)}</li>`).join('')}</ul>
  <h5>交接输入（任务实际收到的文件）</h5>${fileRows(handoff.inputs, {sources: handoff.kind === 'task-handoff'})}
  ${handoff.inputs.length ? `<details class="nested"><summary>展开文件正文</summary>${handoff.inputs.map(file =>
    `<h6>${esc(file.path)} <span class="muted">· ${esc(file.source)} · ${file.bytes} B</span></h6><pre class="code">${esc(file.content)}</pre>`).join('')}</details>` : ''}`;
}

function taskCard(task) {
  const check = task.delivery.selfCheck;
  return `<article class="task ${task.status}">
    <header class="task-head">
      <div class="task-id">${esc(task.id)}</div>
      <div class="task-title"><h4>${esc(task.title)}</h4><p class="muted">${esc(task.owner)}</p></div>
      <div class="task-metrics">
        ${badge(`${task.handoff.contractVersion} · 输入 ${task.handoff.inputs.length} 个文件`, 'blue')}
        ${badge(`自检 ${check.passedCount}/${check.total}`, check.passed ? 'green' : 'red')}
        ${badge(task.status === 'completed' ? '已完成' : '失败', task.status === 'completed' ? 'green-soft' : 'red-soft')}
      </div>
    </header>
    <details class="nested">
      <summary>查看交接内容、交付文件与自检证据</summary>
      ${instructionBlock(task.handoff)}
      <h5>交付文件</h5>
      ${fileRows(task.delivery.files)}
      <h5>自检输出</h5>
      ${assertionList(check.assertions)}
    </details>
  </article>`;
}

function moduleRunCard(run) {
  const mainDev = run.mainDev.length ? `<div class="main-dev">
    <h4>${esc(run.mainDev[0].actor)} 的执行步骤</h4>
    <ol class="steps">${run.mainDev.map(step => `<li><strong>${esc(step.action)}</strong><p>${esc(step.detail)}</p></li>`).join('')}</ol>
  </div>` : '<p class="note">单 DEV 模式下没有独立的主 DEV 步骤，任务说明直接来自规格与任务清单。</p>';
  const review = run.review ? `<div class="review ${run.review.verdict === '通过' ? 'ok' : 'bad'}">
    <strong>主 DEV 复核：${esc(run.review.verdict)}</strong>
    <ul>${run.review.findings.map(finding => `<li>${finding.passed ? '✓' : '✗'} ${esc(finding.detail)}</li>`).join('')}</ul>
  </div>` : '';
  return `<section class="module-run" data-module="${esc(run.moduleId)}" data-revision="${run.revision}">
    <header class="module-head">
      <div><p class="eyebrow">模块派发</p><h3>${esc(run.moduleId)} · ${esc(run.moduleTitle)} <span class="muted">v${run.revision}</span></h3></div>
      <div class="module-badges">
        ${badge(run.mode === 'layered' ? '主 DEV + Worker' : '单 DEV', 'blue')}
        ${badge(`自检 ${run.tasks.reduce((sum, task) => sum + task.delivery.selfCheck.passedCount, 0)}/${run.tasks.reduce((sum, task) => sum + task.delivery.selfCheck.total, 0)}`, 'green')}
      </div>
    </header>
    ${mainDev}
    <div class="task-list">${run.tasks.map(taskCard).join('')}</div>
    ${review}
  </section>`;
}

function diffOps(before, after) {
  const left = before.split('\n');
  const right = after.split('\n');
  const rows = left.length + 1;
  const cols = right.length + 1;
  const table = Array.from({length: rows}, () => new Uint16Array(cols));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i][j] = left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      ops.push({type: 'same', text: left[i]});
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      ops.push({type: 'del', text: left[i]});
      i += 1;
    } else {
      ops.push({type: 'add', text: right[j]});
      j += 1;
    }
  }
  while (i < left.length) ops.push({type: 'del', text: left[i++]});
  while (j < right.length) ops.push({type: 'add', text: right[j++]});
  return ops;
}

function renderDiff(before, after, context = 2) {
  const ops = diffOps(before, after);
  const keep = new Set();
  ops.forEach((op, index) => {
    if (op.type === 'same') return;
    for (let cursor = Math.max(0, index - context); cursor <= Math.min(ops.length - 1, index + context); cursor += 1) {
      keep.add(cursor);
    }
  });
  const lines = [];
  let skipped = 0;
  ops.forEach((op, index) => {
    if (keep.has(index)) {
      if (skipped) {
        lines.push(`<span class="diff-skip">⋯ 省略 ${skipped} 行</span>`);
        skipped = 0;
      }
      lines.push(`<span class="diff-${op.type}">${op.type === 'add' ? '+ ' : op.type === 'del' ? '- ' : '  '}${esc(op.text)}</span>`);
    } else {
      skipped += 1;
    }
  });
  if (skipped) lines.push(`<span class="diff-skip">⋯ 省略 ${skipped} 行</span>`);
  return `<pre class="diff">${lines.join('')}</pre>`;
}

function contractBlocks(change) {
  return `<div class="contracts">
    <div><h4>变更前 · quota.v1</h4><pre class="code">${esc(change.beforeContract)}</pre></div>
    <div><h4>变更后 · quota.v2</h4><pre class="code">${esc(change.afterContract)}</pre></div>
  </div>`;
}

const quotaStoreV1 = await readFile(`${v1Dir}/modules/activity/quota-store.mjs`, 'utf8');
const quotaStoreV2 = await readFile(`${appDir}/modules/activity/quota-store.mjs`, 'utf8');
const registrationV1 = await readFile(`${v1Dir}/modules/registration/registration-service.mjs`, 'utf8');
const registrationV2 = await readFile(`${appDir}/modules/registration/registration-service.mjs`, 'utf8');

function changeSection(change) {
  const invalidated = change.invalidated.map(item => `${item.moduleId} v${item.revision}（${item.files.length} 个文件）`).join('、');
  const redelivery = change.redelivery.map(item => `<tr><td>${esc(item.moduleId)}</td><td>v${item.revision}</td><td>第 ${item.attempt} 次</td><td>${esc(item.status)}</td><td>${item.files.length}</td><td>${item.acceptance.filter(a => a.result === 'passed').length}/${item.acceptance.length}</td></tr>`).join('');
  return `<section class="section section-change">
    <h2>名额接口变更 CR1</h2>
    <p class="lead">${esc(change.summary)}</p>
    <div class="change-meta">
      <div><span class="muted">提案人</span><strong>${esc(change.actor)}</strong></div>
      <div><span class="muted">待审状态</span><strong>${Object.entries(change.pendingStatuses).map(([id, status]) => `${id}=${status}`).join('，')}</strong></div>
      <div><span class="muted">影响模块</span><strong>${esc(change.affectedModuleIds.join('、'))}</strong></div>
      <div><span class="muted">决策</span><strong>${esc(change.decision.actor)} · 批准</strong></div>
    </div>
    ${contractBlocks(change)}
    <div class="grid-2">
      <div class="mini-card"><h4>已失效交付</h4><p>${esc(invalidated)}</p><p class="muted">批准后 v1 证据保留在变更记录里，可回查。</p></div>
      <div class="mini-card"><h4>下游消费端改造</h4><p>D2-T1 从 <code>result === 'reserved'</code> 改为读取 <code>{ result, remaining }</code>；D2-T2 名单字段不变，按 v2 重新验收。</p></div>
    </div>
    <h3>变更后重交</h3>
    <table class="data"><thead><tr><th>模块</th><th>版本</th><th>派发</th><th>状态</th><th>文件</th><th>验收通过</th></tr></thead><tbody>${redelivery}</tbody></table>
    <h3>代码差异</h3>
    <p class="muted">只显示与 CR1 相关的差异行，前后各保留 2 行上下文。</p>
    <div class="diffs">
      <div><h4>活动管理 · quota-store.mjs</h4>${renderDiff(quotaStoreV1, quotaStoreV2)}</div>
      <div><h4>报名管理 · registration-service.mjs</h4>${renderDiff(registrationV1, registrationV2)}</div>
    </div>
  </section>`;
}

function excerptFunction(content, marker) {
  const start = content.indexOf(marker);
  if (start < 0) return '';
  let depth = 0;
  let opened = false;
  for (let index = start; index < content.length; index += 1) {
    if (content[index] === '{') {
      depth += 1;
      opened = true;
    } else if (content[index] === '}') {
      depth -= 1;
      if (opened && depth === 0) return content.slice(start, index + 1);
    }
  }
  return content.slice(start);
}

function handoffExhibit(run) {
  const task = run.tasks.find(item => item.id === 'D2-T1');
  const quota = task.handoff.inputs.find(file => file.path === 'modules/activity/quota-store.mjs');
  const registration = task.delivery.files.find(file => file.path === 'modules/registration/registration-service.mjs');
  const quotaSnippet = quota
    ? [excerptFunction(quota.content, 'function read(activityId)'),
      excerptFunction(quota.content, 'reserve(activityId, studentId)')].filter(Boolean).join('\n\n// ⋯\n\n')
    : '';
  return `<section class="section section-handoff">
    <h2>任务实际收到的交接内容</h2>
    <p class="lead">示例取自分层模式 v2 的 D2-T1。主 DEV 把 D1 当前版本的文件、冻结契约、任务说明和边界一起交给报名 Worker；Worker 自检时 import 的正是这份 D1 文件。</p>
    <div class="handoff-layout">
      <div class="handoff-panel">
        <header class="panel-head"><h3>D2-T1 · 报名提交与名额占用</h3>${badge(`v2 · ${task.handoff.inputs.length} 个输入文件`, 'blue')}</header>
        ${instructionBlock(task.handoff)}
      </div>
      <div class="handoff-panel">
        <h3>Worker 交付与自检</h3>
        <h4>报名服务适配 v2</h4>
        <pre class="code">${esc(registration?.content ?? '')}</pre>
        <h4>自检断言</h4>
        ${assertionList(task.delivery.selfCheck.assertions)}
        <h4>D1 名额存储 v2 · read / reserve 节选</h4>
        <pre class="code">${esc(quotaSnippet)}</pre>
        <p class="muted">完整文件（含 create / release 与错误类型）见任务交接中的文件正文，sha256 已记录。</p>
      </div>
    </div>
  </section>`;
}

function overview() {
  const l = layered.totals;
  const s = single.totals;
  const rows = [
    ['执行者结构', '活动管理、报名管理各 1 名主 DEV，共 6 个 Worker 任务', '1 名 DEV 串行完成 6 个任务'],
    ['任务切换', '主 DEV 冻结契约 → 派发 Worker → 复核 → 集成自检', '同一执行者连续完成，无独立复核'],
    ['每个任务的上下文', '只带依赖闭包内的上游文件与冻结契约（按任务交接）', '带当前工作区全部文件（累计上下文）'],
    ['交接输入文件次数', `${l.allHandoffFiles} 次（按任务依赖闭包）`, `${s.allHandoffFiles} 次（当前工作区全部文件）`],
    ['主 DEV 复核', '有，逐任务列 findings', '无'],
    ['模块集成自检', '有，重跑集成任务', '有，逐模块自检'],
    ['名额接口变更', '主 DEV 提案 → 人工批准 → D1/D2 重交', '同一 DEV 串行改 D1 → D2 并重验'],
    ['最终案例应用', '同一份（case/app）', '同一份（case/app）'],
  ];
  return `<section class="section section-overview">
    <div class="kpis">
      <div class="kpi"><span>${layered.totals.tasks}</span><p>任务执行记录</p><small>2 个模块 × 3 个任务 × 2 个修订版</small></div>
      <div class="kpi"><span>${layered.totals.assertionsPassed}/${layered.totals.assertions}</span><p>自检断言通过</p><small>两种模式各跑同一套断言</small></div>
      <div class="kpi"><span>${layered.totals.dispatches}</span><p>模块派发次数</p><small>D1/D2 各 2 次（v1 + v2）</small></div>
      <div class="kpi"><span>1</span><p>名额接口变更</p><small>CR1：quota.v1 → v2，含下游改造</small></div>
    </div>
    <div class="callout">
      <strong>结论：</strong>两种模式交付同一份可启动应用，通过同一套 73 条自检；差异体现在执行者结构、每次任务拿到的交接内容，以及变更后的重交路径。
    </div>
    <h2>两种模式对照</h2>
    <table class="compare"><thead><tr><th>维度</th><th>分层 DEV（主 DEV + Worker）</th><th>单 DEV 串行</th></tr></thead><tbody>${rows.map(row => `<tr><th>${esc(row[0])}</th><td>${esc(row[1])}</td><td>${esc(row[2])}</td></tr>`).join('')}</tbody></table>
    <div class="links">
      <a href="layered-dev/run.json">分层模式 run.json</a>
      <a href="single-dev/run.json">单 DEV 模式 run.json</a>
      <a href="layered-dev/summary.md">分层模式 summary.md</a>
      <a href="single-dev/summary.md">单 DEV summary.md</a>
      <a href="../app/server.mjs">案例应用 server.mjs</a>
    </div>
  </section>`;
}

function layeredSection() {
  return `<section class="section section-layered">
    <h2>分层 DEV 执行链</h2>
    <p class="lead">每个模块由主 DEV 接单、冻结契约并派发 3 个 Worker 任务；Worker 只拿到任务声明的输入，主 DEV 复核后重跑集成自检。CR1 批准后两个模块按 v2 重新走一遍。</p>
    ${layered.moduleRuns.map(run => moduleRunCard(run)).join('')}
  </section>`;
}

function singleSection() {
  const rows = single.moduleRuns.flatMap(run => run.tasks.map(task =>
    `<tr><td>${esc(run.moduleId)} v${run.revision}</td><td>${esc(task.id)}</td><td>${esc(task.title)}</td><td>${task.handoff.inputs.length}</td><td>${task.delivery.selfCheck.passedCount}/${task.delivery.selfCheck.total}</td></tr>`));
  return `<section class="section section-single">
    <h2>单 DEV 串行执行</h2>
    <p class="lead">一名 DEV 按任务顺序连续编码，每次都拿到当前工作区的全部文件，并在每项任务后自检。没有主 DEV 复核步骤，也没有按任务裁剪的交接包。</p>
    <table class="data"><thead><tr><th>模块 / 版本</th><th>任务</th><th>标题</th><th>累计上下文文件</th><th>自检</th></tr></thead><tbody>${rows.join('')}</tbody></table>
    <p class="note">本例只有 6 个任务，两种模式最终拿到的文件集相同（各 ${single.totals.allHandoffFiles} 次输入）；差别在执行记录：分层模式为每次派发固定契约、任务说明、边界与上游文件清单，并留下主 DEV 复核；单 DEV 只记录累计工作区。</p>
  </section>`;
}

function eventsSection(layeredRecord, singleRecord) {
  const render = (record, title) => `<h3>${title}</h3><table class="data events"><thead><tr><th>#</th><th>时间</th><th>事件</th><th>模块</th><th>说明</th></tr></thead><tbody>${
    record.router.events.map(event => `<tr><td>${event.id}</td><td class="hash">${esc(event.at.replace('T', ' ').slice(0, 19))}</td><td>${esc(event.type)}</td><td>${esc(event.moduleId ?? '')}</td><td>${esc(event.detail ?? '')}</td></tr>`).join('')
  }</tbody></table>`;
  return `<section class="section section-events">
    <h2>Router 事件日志</h2>
    ${render(layeredRecord, '分层 DEV')}
    ${render(singleRecord, '单 DEV')}
  </section>`;
}

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>三号交付 · 单 DEV 与分层 DEV 执行</title>
<style>
:root{--ink:#1c2430;--muted:#68758a;--line:#e3e8f0;--canvas:#f2f5fa;--blue:#2457d6;--blue-soft:#eaf0ff;--green:#0f7b52;--green-soft:#e6f6ee;--red:#b42318;--red-soft:#fdecea;--amber:#8a5a00;--amber-soft:#fff4d6;--mono:"Cascadia Code",Consolas,monospace}
*{box-sizing:border-box}
body{margin:0;background:var(--canvas);color:var(--ink);font:14.5px/1.55 "Segoe UI","Microsoft YaHei",system-ui,sans-serif}
a{color:var(--blue);text-decoration:none}
a:hover{text-decoration:underline}
.hero{background:linear-gradient(120deg,#10213f,#1f3f7a 55%,#2457d6);color:#fff;padding:34px 40px 30px}
.hero-inner{max-width:1240px;margin:0 auto}
.hero .tag{display:inline-block;padding:4px 10px;border:1px solid rgba(255,255,255,.35);border-radius:999px;font-size:12px;letter-spacing:.08em}
.hero h1{margin:12px 0 6px;font-size:31px;letter-spacing:.01em}
.hero p{margin:0;color:#c9d8f5;max-width:820px}
.hero-meta{display:flex;gap:18px;flex-wrap:wrap;margin-top:16px;color:#dbe6fb;font-size:12.5px}
.nav{position:sticky;top:0;z-index:5;background:rgba(255,255,255,.95);border-bottom:1px solid var(--line);backdrop-filter:blur(8px)}
.nav-inner{max-width:1240px;margin:0 auto;padding:9px 40px;display:flex;gap:16px;flex-wrap:wrap;font-size:13px}
.nav a{color:var(--muted)}
.nav a.active{color:var(--blue);font-weight:600}
main{max-width:1240px;margin:0 auto;padding:26px 40px 60px}
.section{background:#fff;border:1px solid var(--line);border-radius:16px;padding:24px 26px;margin-bottom:22px;box-shadow:0 10px 30px rgba(29,45,80,.06)}
.section h2{margin:0 0 8px;font-size:21px}
.section h3{margin:22px 0 10px;font-size:16px}
.section h4{margin:16px 0 6px;font-size:14px}
.lead{margin:0 0 18px;color:var(--muted);max-width:950px}
.muted{color:var(--muted)}
.note{margin-top:14px;padding:11px 13px;border-left:3px solid var(--blue);background:#f7f9fe;color:var(--muted);font-size:13px}
.callout{margin:18px 0;padding:14px 16px;border-radius:11px;background:var(--blue-soft);border:1px solid #cfdcff;color:#1c356b}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.kpi{padding:15px 16px;border:1px solid var(--line);border-radius:12px;background:#fbfcff}
.kpi span{display:block;font-size:26px;font-weight:700;color:var(--blue)}
.kpi p{margin:2px 0 0;font-weight:600}
.kpi small{color:var(--muted);font-size:11.5px}
.compare{width:100%;border-collapse:separate;border-spacing:0;border:1px solid var(--line);border-radius:11px;overflow:hidden;font-size:13.5px}
.compare th,.compare td{padding:9px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.compare thead th{background:#f7f9fd;color:var(--muted);font-size:12px}
.compare tbody th{width:170px;background:#fcfdff;font-weight:600}
.compare tr:last-child td,.compare tr:last-child th{border-bottom:none}
.links{display:flex;gap:14px;flex-wrap:wrap;margin-top:16px;font-size:13px}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;white-space:nowrap;background:#eef2f8;color:#46536b}
.badge.blue{background:var(--blue-soft);color:var(--blue)}
.badge.green{background:var(--green-soft);color:var(--green)}
.badge.green-soft{background:#f2f8f5;color:var(--green)}
.badge.red{background:var(--red-soft);color:var(--red)}
.badge.red-soft{background:#fff6f5;color:var(--red)}
.module-run{border-top:1px dashed var(--line);padding-top:18px;margin-top:22px}
.module-run:first-of-type{border-top:none;margin-top:8px}
.module-head{display:flex;justify-content:space-between;gap:16px;align-items:flex-start}
.module-head h3{margin:2px 0 0}
.eyebrow{margin:0;color:var(--muted);font-size:11.5px;letter-spacing:.12em;text-transform:uppercase}
.module-badges{display:flex;gap:6px;flex-wrap:wrap}
.main-dev{margin-top:12px;padding:13px 15px;border-radius:11px;background:#f8faff;border:1px solid #e0e8f8}
.main-dev h4{margin:0 0 6px}
.steps{margin:0;padding-left:20px;color:#33415c;font-size:13px}
.steps li{margin:4px 0}
.steps p{margin:1px 0 0;color:var(--muted)}
.task-list{display:grid;gap:10px;margin-top:14px}
.task{border:1px solid var(--line);border-radius:12px;background:#fff;overflow:hidden}
.task-head{display:grid;grid-template-columns:70px 1fr auto;gap:12px;align-items:center;padding:11px 14px}
.task-id{font-family:var(--mono);font-size:12.5px;color:var(--blue);font-weight:700}
.task-title h4{margin:0;font-size:14.5px}
.task-title p{margin:1px 0 0;font-size:12px}
.task-metrics{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
details.nested{border-top:1px solid var(--line)}
details.nested>summary{cursor:pointer;padding:8px 14px;color:var(--blue);font-size:12.5px;background:#fbfcff}
details.nested[open]>summary{border-bottom:1px solid var(--line)}
details.nested>div,details.nested>h5,details.nested>p,details.nested>ul,details.nested>table,details.nested>pre{margin-left:16px;margin-right:16px}
details.nested h5{margin-top:14px;margin-bottom:5px;font-size:13px;color:#33415c}
details.nested h6{margin:12px 16px 4px;font-size:12px}
.handoff-meta{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:14px 16px 4px}
.handoff-meta div{padding:8px 10px;border-radius:9px;background:#f7f9fd;border:1px solid var(--line)}
.handoff-meta span{display:block;font-size:11px}
.handoff-meta strong{font-size:13px}
.prose{margin:0 16px 8px;color:#33415c}
.boundaries{margin:0 16px 10px;padding-left:18px;color:#46536b;font-size:13px}
.files,.data{width:100%;border-collapse:separate;border-spacing:0;border:1px solid var(--line);border-radius:9px;overflow:hidden;font-size:12.5px;margin:6px 0 8px}
.files th,.files td,.data th,.data td{padding:7px 10px;border-bottom:1px solid var(--line);text-align:left}
.files thead th,.data thead th{background:#f7f9fd;color:var(--muted);font-size:11.5px}
.files tr:last-child td,.data tr:last-child td{border-bottom:none}
.files code{font-family:var(--mono);font-size:11.5px}
.hash{font-family:var(--mono);font-size:10.8px;color:#7b879c;word-break:break-all}
.code{margin:6px 16px 10px;padding:10px 12px;border-radius:9px;background:#f6f8fc;border:1px solid #e5ebf5;font-family:var(--mono);font-size:11.8px;line-height:1.5;white-space:pre-wrap;word-break:break-word;color:#243449}
.assertions{list-style:none;margin:6px 16px 10px;padding:0}
.assertions li{display:grid;grid-template-columns:20px 1fr;gap:2px 8px;padding:6px 0;border-bottom:1px dashed #edf1f7;font-size:12.5px}
.assertions li:last-child{border-bottom:none}
.assertions .mark{font-weight:700}
.assertions li.pass .mark{color:var(--green)}
.assertions li.fail .mark{color:var(--red)}
.assert-name{font-weight:600}
.assert-detail{grid-column:2;color:var(--muted);font-size:11.8px;word-break:break-word}
.review{margin-top:12px;padding:11px 14px;border-radius:10px;font-size:13px}
.review.ok{background:var(--green-soft);border:1px solid #bfe3d1}
.review.bad{background:var(--red-soft);border:1px solid #f3c6c2}
.review ul{margin:6px 0 0;padding-left:18px;color:#33415c}
.grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:14px 0}
.mini-card{padding:13px 15px;border:1px solid var(--line);border-radius:10px;background:#fbfcff;font-size:13px}
.mini-card h4{margin:0 0 5px}
.change-meta{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:12px 0}
.change-meta div{padding:9px 11px;border-radius:9px;background:#f7f9fd;border:1px solid var(--line)}
.change-meta span{display:block;font-size:11px}
.contracts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:12px}
.contracts h4{margin:0 0 5px}
.contracts .code{margin:0}
.diffs{display:grid;gap:14px}
.diff{margin:0;padding:10px 12px;border-radius:9px;background:#0f1b2d;color:#d8e2f2;font-family:var(--mono);font-size:11.8px;line-height:1.55;overflow:visible;max-height:none}
.diff span{display:block;white-space:pre}\n.diff-skip{color:#64748b;padding:2px 0}
.diff-add{color:#a6f2c4;background:rgba(35,134,54,.22)}
.diff-del{color:#ffb7b0;background:rgba(248,81,73,.18)}
.handoff-layout{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.handoff-panel{border:1px solid var(--line);border-radius:12px;padding:14px 16px;background:#fcfdff;min-width:0}
.handoff-panel>.panel-head{display:flex;align-items:center;justify-content:space-between;gap:10px;border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:8px}
.handoff-panel h3{margin:0}
.handoff-panel .code{margin:6px 0 10px}
.handoff-panel details.nested{margin:0 -16px}
.handoff-panel .files{margin:6px 0}
.events td{vertical-align:top}
footer{max-width:1240px;margin:0 auto;padding:0 40px 40px;color:#8a95a8;font-size:11.5px}
body[data-section] .section{display:none}
body[data-section="overview"] .section-overview,body[data-section="layered"] .section-layered,
body[data-section="single"] .section-single,body[data-section="change"] .section-change,
body[data-section="handoff"] .section-handoff,body[data-section="events"] .section-events{display:block}
@media (max-width:980px){
  .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .handoff-layout,.contracts,.grid-2{grid-template-columns:1fr}
  .change-meta,.handoff-meta{grid-template-columns:repeat(2,minmax(0,1fr))}
  .hero,main,nav .nav-inner{padding-left:18px;padding-right:18px}
  .task-head{grid-template-columns:1fr}
  .task-metrics{justify-content:flex-start}
}
</style>
</head>
<body>
<header class="hero">
  <div class="hero-inner">
    <span class="tag">三号交付 · 单 DEV 与分层 DEV 执行</span>
    <h1>同一份契约，两种执行方式</h1>
    <p>把二号交接的活动管理与报名管理接到 Router：单 DEV 串行编码与自检，以及模块主 DEV + Worker 的分层执行；随后完成一次名额接口变更并重新交付。</p>
    <div class="hero-meta">
      <span>生成 ${esc(formatStamp(layered.generatedAt))}</span>
      <span>案例应用：校园活动报名</span>
      <span>执行器：本机确定性 DEV（不调用 DeepSeek）</span>
      <span>自检 ${layered.totals.assertionsPassed}/${layered.totals.assertions} 通过</span>
    </div>
  </div>
</header>
<nav class="nav"><div class="nav-inner">
  <a href="?section=overview">总览</a>
  <a href="?section=layered">分层 DEV</a>
  <a href="?section=handoff">交接内容</a>
  <a href="?section=change">名额变更</a>
  <a href="?section=single">单 DEV</a>
  <a href="?section=events">事件日志</a>
  <a href="./report.html">完整报告</a>
</div></nav>
<main>
  ${overview()}
  ${layeredSection()}
  ${handoffExhibit(layered.moduleRuns.find(run => run.moduleId === 'D2' && run.revision === 2))}
  ${changeSection(layered.change)}
  ${singleSection()}
  ${eventsSection(layered, single)}
</main>
<footer>运行 case/run-layered-dev.mjs 与 case/run-single-dev.mjs 可重现记录；启动案例应用：node case/app/server.mjs。记录中的 executor=agent 表示真实文件交付与自检，非模拟 Worker。</footer>
<script>
const params = new URLSearchParams(location.search);
const section = params.get('section');
if (section) document.body.dataset.section = section;
const onlyModule = params.get('module');
const onlyRevision = params.get('revision');
if (onlyModule || onlyRevision) {
  for (const run of document.querySelectorAll('.module-run')) {
    if ((onlyModule && run.dataset.module !== onlyModule) || (onlyRevision && run.dataset.revision !== onlyRevision)) {
      run.hidden = true;
    }
  }
}
</script>
</body>
</html>`;

await writeFile(new URL('report.html', new URL('./records/', import.meta.url)), html, 'utf8');
console.log('报告已生成：case/records/report.html');
