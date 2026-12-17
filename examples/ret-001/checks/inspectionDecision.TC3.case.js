/* M3 仓库验货与客服决定，覆盖 AC-05、AC-06、R7。 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const svc = require(path.join(ROOT, 'src', 'application', 'inspectionDecisionService.js'));
const http = require(path.join(ROOT, 'src', 'api', 'httpInspectionDecisionHandler.js'));
const { InMemoryInspectionStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryInspectionStore.js'));

const { ReturnStatus, InspectionResult, CustomerDecision, ErrorCode } = contract;

const NOW = '2025-02-01T00:00:00.000Z';
const START_AT = '2025-01-18T00:00:00.000Z';
const WAREHOUSE = { userId: 'wh-1', roles: ['WAREHOUSE'] };
const CS = { userId: 'cs-1', roles: ['CUSTOMER_SERVICE'] };
const BUYER = { userId: 'buyer-1', roles: ['BUYER'] };

function seedReturn(store, overrides) {
  const rec = Object.assign({
    returnId: 'RET-000001',
    orderLineId: 'OL-100',
    buyerId: 'buyer-1',
    amountFen: 12900,
    signedAt: '2025-01-01T00:00:00.000Z',
    submittedAt: '2025-01-17T00:00:00.000Z',
    status: ReturnStatus.WAIT_INSPECTION,
    version: 2,
    policyVersion: 'POL-1.0',
    inspectionStartedAt: START_AT,
    updatedAt: START_AT,
  }, overrides || {});
  store.base.returnsById.set(rec.returnId, rec);
  return rec;
}

async function invoke(fn) {
  try {
    const r = await fn();
    return { status: r.status, body: r.body, error: null };
  } catch (err) {
    return {
      status: err && typeof err.http === 'number' ? err.http : 500,
      body: err && typeof err.toJSON === 'function' ? err.toJSON() : { error: { code: 'UNEXPECTED' } },
      error: { code: err && err.code },
    };
  }
}

const clock = () => new Date(NOW);

/* ---------------- AC-05 重复验货 ---------------- */

test('AC-05 重复验货事件仅首次推进，重复返回当前视图且 version 不再 +1', async (t) => {
  const store = new InMemoryInspectionStore();
  seedReturn(store);

  const first = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-1', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  assert.equal(first.status, 200);
  assert.equal(first.body.status, ReturnStatus.APPROVED);
  assert.equal(first.body.version, 3);

  const dup = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-1', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.version, 3, '重复事件不得再次推进 version');
  assert.equal((await store.listAudits('RET-000001')).length, 1, '审计仅一次');

  t.diagnostic('AC-05 duplicate-inspection ' + JSON.stringify({ version: dup.body.version, duplicate: dup.body.duplicate }));
});

test('AC-05 同一 eventId 并发提交只推进一次，另一方返回当前视图而非 409', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store);

  const call = () => invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-concurrent', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  const [a, b] = await Promise.all([call(), call()]);

  assert.equal(a.status, 200);
  assert.equal(b.status, 200, '同 eventId 并发不应返回 409');
  assert.equal([a, b].filter((r) => r.body.duplicate === true).length, 1, '一方为推进，另一方为去重重放');
  assert.equal([a.body.version, b.body.version].every((v) => v === 3), true, '两方视图版本均为 3');

  const rec = await store.getReturnById('RET-000001');
  assert.equal(rec.status, ReturnStatus.APPROVED);
  assert.equal(rec.version, 3);
  assert.equal((await store.listAudits('RET-000001')).length, 1, '并发同 eventId 只写一条审计');
});

/* ---------------- AC-05 过期版本 ---------------- */

test('AC-05 过期版本返回 409 且不覆盖新的客服决策', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store, { status: ReturnStatus.REVIEW, version: 3 });

  const decided = await invoke(() => svc.recordDecision({
    identity: CS, returnId: 'RET-000001',
    body: { decision: CustomerDecision.REJECT, reason: '质量问题不成立', version: 3, eventId: 'dec-1' }, store, clock,
  }));
  assert.equal(decided.status, 200);
  assert.equal(decided.body.status, ReturnStatus.REJECTED);
  assert.equal(decided.body.version, 4);

  // 终态后的迟到验货：留审计不迁移，版本仍 4，不覆盖决策
  const stale = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-2', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, ErrorCode.VERSION_CONFLICT.code);
  const again = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-2', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  assert.equal(again.status, 409);
  assert.equal(store.conflicts.size,1);
  assert.equal((await store.listAudits('RET-000001')).length,1,'只有原客服决策，无冲突业务审计');
  assert.ok(!(await store.listAuditEventIds('RET-000001')).includes('ev-2'));
  const fixed=await svc.recordInspection({identity:WAREHOUSE,returnId:'RET-000001',
    body:{eventId:'ev-2',result:InspectionResult.PASS,version:4},store,clock});
  assert.equal(fixed.status,200);
  assert.equal(fixed.body.lateEvent,true);
  assert.equal((await store.listAudits('RET-000001')).length,2);
  const current = await store.getReturnById('RET-000001');
  assert.equal(current.status, ReturnStatus.REJECTED, '不得覆盖新决策');
  assert.equal(current.version, 4, '不得推进版本');

  // 非终态过期版本：409
  const store2 = new InMemoryInspectionStore();
  seedReturn(store2, { version: 5 });
  const conflict = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-3', result: InspectionResult.PASS, version: 4 }, store: store2, clock,
  }));
  assert.equal(conflict.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal(conflict.body.error.code, ErrorCode.VERSION_CONFLICT.code);
});

/* ---------------- 终态迟到事件重复提交 ------------- */

test('终态迟到事件重复提交只写一次审计，重复返回 lateEvent 且不再新增审计', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store, { status: ReturnStatus.REFUNDED, version: 6 });

  const body = { eventId: 'ev-late', result: InspectionResult.PASS, version: 6 };
  const first = await invoke(() => svc.recordInspection({ identity: WAREHOUSE, returnId: 'RET-000001', body, store, clock }));
  assert.equal(first.status, 200);
  assert.equal(first.body.lateEvent, true);
  assert.equal(first.body.duplicate, undefined, '首次迟到事件不应标记 duplicate');
  assert.equal((await store.listAudits('RET-000001')).length, 1);

  const second = await invoke(() => svc.recordInspection({ identity: WAREHOUSE, returnId: 'RET-000001', body, store, clock }));
  assert.equal(second.status, 200);
  assert.equal(second.body.lateEvent, true);
  assert.equal(second.body.duplicate, true, '重复迟到事件应标记 duplicate');
  assert.equal((await store.listAudits('RET-000001')).length, 1, '不得重复追加审计');
  const rec = await store.getReturnById('RET-000001');
  assert.equal(rec.status, ReturnStatus.REFUNDED);
  assert.equal(rec.version, 6);
});

/* ---------------- AC-06 满 14 天转人工 ---------------- */

test('AC-06 等待验货满 14 天无结果转 REVIEW；未满不变；恰好 14 天整即转人工', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store, { version: 2 });
  seedReturn(store, {
    returnId: 'RET-000002', orderLineId: 'OL-101', version: 2,
    inspectionStartedAt: '2025-01-18T00:00:00.001Z', updatedAt: '2025-01-18T00:00:00.001Z',
  });

  const moved = await svc.sweepInspectionTimeouts({ store, clock });
  assert.deepEqual(moved, ['RET-000001'], '恰好 14 天整者转人工，差 1ms 者保持');

  const r1 = await store.getReturnById('RET-000001');
  assert.equal(r1.status, ReturnStatus.REVIEW);
  assert.equal(r1.version, 3);
  const r2 = await store.getReturnById('RET-000002');
  assert.equal(r2.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(r2.version, 2);
});

test('AC-06 超时与验货并发：先成功写入者生效，后到验货 409，不重复推进', async () => {
  const storeA = new InMemoryInspectionStore();
  seedReturn(storeA, { version: 2 });
  const insA = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-a', result: InspectionResult.PASS, version: 2 }, store: storeA, clock,
  }));
  assert.equal(insA.status, 200);
  const movedA = await svc.sweepInspectionTimeouts({ store: storeA, clock });
  assert.deepEqual(movedA, [], '验货已生效后超时不再迁移');
  const recA = await storeA.getReturnById('RET-000001');
  assert.equal(recA.status, ReturnStatus.APPROVED);
  assert.equal(recA.version, 3);

  const storeB = new InMemoryInspectionStore();
  seedReturn(storeB, { version: 2 });
  const movedB = await svc.sweepInspectionTimeouts({ store: storeB, clock });
  assert.deepEqual(movedB, ['RET-000001']);
  const lateInsB = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-b', result: InspectionResult.PASS, version: 2 }, store: storeB, clock,
  }));
  assert.equal(lateInsB.status, ErrorCode.VERSION_CONFLICT.http, '后到验货应 409');
  const recB = await storeB.getReturnById('RET-000001');
  assert.equal(recB.status, ReturnStatus.REVIEW, '超时转人工结论不被覆盖');
  assert.equal(recB.version, 3);

  const storeC = new InMemoryInspectionStore();
  seedReturn(storeC, { version: 2 });
  const [rIns, movedC] = await Promise.all([
    invoke(() => svc.recordInspection({
      identity: WAREHOUSE, returnId: 'RET-000001',
      body: { eventId: 'ev-c', result: InspectionResult.FAIL, version: 2 }, store: storeC, clock,
    })),
    svc.sweepInspectionTimeouts({ store: storeC, clock }),
  ]);
  const recC = await storeC.getReturnById('RET-000001');
  assert.equal(recC.version, 3, '只允许一次推进');
  assert.equal((await storeC.listAudits('RET-000001')).length, 1, '状态变化与审计一一对应');
  if (rIns.status === 200) {
    assert.equal(recC.status, ReturnStatus.REVIEW);
    assert.deepEqual(movedC, []);
  } else {
    assert.equal(rIns.status, ErrorCode.VERSION_CONFLICT.http);
    assert.equal(recC.status, ReturnStatus.REVIEW);
  }
});

/* ---------------- AC-06 缺理由无法批准 ---------------- */

test('AC-06 客服未填/空白理由无法批准：422 MISSING_REASON 且状态不变', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store, { status: ReturnStatus.REVIEW, version: 3 });

  for (const reason of ['   ', '', undefined, null, '\t\n ']) {
    const bad = await invoke(() => svc.recordDecision({
      identity: CS, returnId: 'RET-000001',
      body: { decision: CustomerDecision.APPROVE, reason, version: 3, eventId: 'dec-2' }, store, clock,
    }));
    assert.equal(bad.status, ErrorCode.MISSING_REASON.http, `reason=${JSON.stringify(reason)} 应 422`);
    assert.equal(bad.body.error.code, ErrorCode.MISSING_REASON.code);
  }

  const current = await store.getReturnById('RET-000001');
  assert.equal(current.status, ReturnStatus.REVIEW);
  assert.equal(current.version, 3);
  assert.equal((await store.listAudits('RET-000001')).length, 0, '拒绝请求不得写审计');
});

test('拒绝需填写依据；批准带理由成功并去首尾空白入库', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store, { status: ReturnStatus.REVIEW, version: 3 });
  const rej = await invoke(() => svc.recordDecision({
    identity: CS, returnId: 'RET-000001',
    body: { decision: CustomerDecision.REJECT, reason:'  验货不合格  ', version: 3, eventId: 'dec-rej' }, store, clock,
  }));
  assert.equal(rej.status, 200);
  assert.equal((await store.listAudits('RET-000001'))[0].reason, '验货不合格');
  assert.equal(rej.body.status, ReturnStatus.REJECTED);
  assert.equal(rej.body.version, 4);

  const store2 = new InMemoryInspectionStore();
  seedReturn(store2, { status: ReturnStatus.REVIEW, version: 3 });
  const ok = await invoke(() => svc.recordDecision({
    identity: CS, returnId: 'RET-000001',
    body: { decision: CustomerDecision.APPROVE, reason: '  验货视频确认商品完好  ', version: 3, eventId: 'dec-3' }, store: store2, clock,
  }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, ReturnStatus.APPROVED);
  assert.equal(ok.body.version, 4);
  const audits = await store2.listAudits('RET-000001');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].operatorId, 'cs-1');
  assert.equal(audits[0].reason, '验货视频确认商品完好');
});

/* ---------------- R7 权限：401 / 403 / 判定顺序 ---------------- */

test('R7 缺身份 401；买家/仓库越权写 403', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store);

  const noId = await invoke(() => svc.recordInspection({
    identity: null, returnId: 'RET-000001', body: { eventId: 'ev-9', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  assert.equal(noId.status, ErrorCode.UNAUTHORIZED.http);
  assert.equal(noId.body.error.code, ErrorCode.UNAUTHORIZED.code);

  const csWriteInspection = await invoke(() => svc.recordInspection({
    identity: CS, returnId: 'RET-000001', body: { eventId: 'ev-10', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  assert.equal(csWriteInspection.status, ErrorCode.FORBIDDEN_ROLE.http);

  const whWriteDecision = await invoke(() => svc.recordDecision({
    identity: WAREHOUSE, returnId: 'RET-000001', body: { decision: CustomerDecision.APPROVE, reason: 'x', version: 2 }, store, clock,
  }));
  assert.equal(whWriteDecision.status, ErrorCode.FORBIDDEN_ROLE.http);

  const buyerWriteDecision = await invoke(() => svc.recordDecision({
    identity: BUYER, returnId: 'RET-000001', body: { decision: CustomerDecision.APPROVE, reason: 'x', version: 2 }, store, clock,
  }));
  assert.equal(buyerWriteDecision.status, ErrorCode.FORBIDDEN_ROLE.http);
});

test('R7 HTTP 层判定顺序：缺身份且缺路径参数返回 401；无权限返回 403；有权限缺参数 404', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store);

  // 缺身份 + 无 params.id => 401（不是 404）
  const h1 = http.makeInspectionHandler({ store, clock, resolveIdentity: () => null });
  const r1 = await h1({ params: {}, body: {}, headers: {} });
  assert.equal(r1.status, ErrorCode.UNAUTHORIZED.http);

  // 身份正确但角色不符 + 无 params.id => 403
  const h2 = http.makeInspectionHandler({ store, clock, resolveIdentity: () => BUYER });
  const r2 = await h2({ params: {}, body: {}, headers: {} });
  assert.equal(r2.status, ErrorCode.FORBIDDEN_ROLE.http);

  // 仓库身份但缺路径参数 => 404
  const h3 = http.makeInspectionHandler({ store, clock, resolveIdentity: () => WAREHOUSE });
  const r3 = await h3({ params: {}, body: {}, headers: {} });
  assert.equal(r3.status, ErrorCode.NOT_FOUND.http);
});

/* ---------------- 只允许合法状态转换 ---------------- */

test('非 WAIT_INSPECTION 状态接受验货返回 409 INVALID_TRANSITION', async () => {
  const store = new InMemoryInspectionStore();
  seedReturn(store, { status: ReturnStatus.REVIEW, version: 3 });

  const res = await invoke(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'RET-000001',
    body: { eventId: 'ev-11', result: InspectionResult.PASS, version: 3 }, store, clock,
  }));
  assert.equal(res.status, ErrorCode.INVALID_TRANSITION.http);
  assert.equal(res.body.error.code, ErrorCode.INVALID_TRANSITION.code);
});


test('M3 HTTP 拒绝缺依据时返回 422 且无副作用',async()=>{
  const store=new InMemoryInspectionStore();
  const r=seedReturn(store,{status:ReturnStatus.REVIEW,version:3});
  const post=http.makeDecisionHandler({store,clock});
  for (const reason of [undefined,null,'','   ',42]){
    const result=await post({identity:CS,params:{id:r.returnId},body:{decision:'REJECT',reason,version:3}});
    assert.equal(result.status,422);
    assert.equal(JSON.parse(result.body).error.code,ErrorCode.MISSING_REASON.code);
  }
  assert.equal(r.version,3);
  assert.equal(r.status,ReturnStatus.REVIEW);
  assert.deepEqual(await store.listAudits(r.returnId),[]);
});

for (const eventId of [undefined, 'shared-decision']) {
  test('客服并发决定只接受首个写入，重试校验身份、决定和依据 ' + (eventId || '无事件号'), async () => {
    const store = new InMemoryInspectionStore();
    const {returnId} = seedReturn(store, {status:'REVIEW', version:3});
    const decide = (userId,decision,reason='已核实') => invoke(() => svc.recordDecision({
      store,returnId,identity:{...CS,userId},body:{eventId,decision,reason,version:3}
    }));
    const [ok, conflict] = await Promise.all([decide('A','APPROVE'),decide('B','REJECT')]);
    assert.equal(ok.status,200);
    assert.equal(conflict.status,409);
    assert.equal((await decide('A','APPROVE',' 已核实 ')).body.duplicate,true);
    assert.equal((await decide('A','REJECT')).status,409);
    assert.equal((await decide('A','APPROVE','其他依据')).status,409);
    assert.equal((await decide('B','APPROVE')).status,409);
    assert.equal((await store.listAudits(returnId)).length,1);
    assert.equal((await store.getReturnById(returnId)).status,'APPROVED');
  });
}

test('AC-06 历史单缺计时依据时不按申请时间或更新时间提前转人工，资格审计可恢复起点',async()=>{
  const store=new InMemoryInspectionStore();
  const {returnId}=seedReturn(store,{submittedAt:'2025-01-01T00:00:00.000Z',updatedAt:'2025-01-02T00:00:00.000Z',inspectionStartedAt:null});
  const run=ms=>svc.tryTransferToReviewByTimeout({store,returnId,clock:()=>new Date(Date.parse(NOW)+ms)});
  assert.equal(await run(0),null);
  store._pushAudit(returnId,{operatorId:'SYSTEM_ELIGIBILITY',fromStatus:'CHECKING',toStatus:'WAIT_INSPECTION',businessAt:START_AT},true);
  assert.equal(await run(-1),null);
  assert.equal((await run(0)).status,'REVIEW');
  const audit=(await store.listAudits(returnId)).at(-1);
  assert.match(audit.evidenceRef,/eligibility-audit/);
  assert.match(audit.requestId,/^TIMEOUT-/);
  assert.equal(audit.eventId,undefined);
  assert.equal(await run(1),null);
});
