/*
 * T10 / TC3 单元测试 —— M3 验货事件与客服决策状态机（目标 T4）
 * 覆盖：AC-05、AC-06、R7（写接口角色约束）。
 * 依赖：node:test、node:assert/strict；T1 契约常量；T4 的 service / inMemory 仓储 / HTTP 适配层。
 *
 * 运行：node --test checks/TC3.inspectionDecision.unit.case.js
 *
 * 隔离方式：内存仓储 + 可控时钟；每条用例自建 store 与 returnId=R-200、
 * status=WAIT_INSPECTION、version=3，时钟固定为进入 WAIT_INSPECTION 后 14 天整。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const svc = require(path.join(ROOT, 'src', 'application', 'inspectionDecisionService.js'));
const http = require(path.join(ROOT, 'src', 'api', 'httpInspectionDecisionHandler.js'));
const { InMemoryInspectionStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryInspectionStore.js'));

const {
  ReturnStatus,
  InspectionResult,
  CustomerDecision,
  ErrorCode,
  INSPECTION_TIMEOUT_MS,
} = contract;

const RETURN_ID = 'R-200';
const ORDER_LINE = 'OL-200';
const STARTED_AT = '2025-01-18T00:00:00.000Z'; // 进入 WAIT_INSPECTION
const NOW = '2025-02-01T00:00:00.000Z'; // STARTED_AT + 14 天整

const WAREHOUSE = { userId: 'wh-1', roles: ['WAREHOUSE'] };
const CS = { userId: 'cs-1', roles: ['CUSTOMER_SERVICE'] };
const BUYER = { userId: 'buyer-1', roles: ['BUYER'] };

/** 每条用例独立 store：status=WAIT_INSPECTION、version=3（来自 TC3 setup） */
function makeStore(overrides) {
  const store = new InMemoryInspectionStore();
  const rec = Object.assign({
    returnId: RETURN_ID,
    orderLineId: ORDER_LINE,
    buyerId: 'buyer-1',
    amountFen: 12900,
    signedAt: '2025-01-01T00:00:00.000Z',
    submittedAt: '2025-01-16T00:00:00.000Z',
    status: ReturnStatus.WAIT_INSPECTION,
    version: 3,
    policyVersion: 'POL-1.0',
    inspectionStartedAt: STARTED_AT,
    updatedAt: STARTED_AT,
  }, overrides || {});
  store.base.returnsById.set(rec.returnId, rec);
  return store;
}

/** 固定时钟：进入 WAIT_INSPECTION 后 14 天整 */
function fixedClock(iso) {
  const at = iso || NOW;
  return () => new Date(at);
}

/** 将 service 抛出的 HttpError 转成可断言的 {status, code} */
async function call(fn) {
  try {
    const r = await fn();
    return { status: r.status, body: r.body, code: null };
  } catch (err) {
    return {
      status: err && typeof err.http === 'number' ? err.http : 500,
      body: err && typeof err.toJSON === 'function' ? err.toJSON() : null,
      code: err && err.code,
    };
  }
}

/* =========================================================================
 * AC-05 重复验货不重复推进
 * ========================================================================= */

test('AC-05 首次 PASS 推进到 APPROVED；相同 eventId=E-1 重放不再推进、不重复写事件', async (t) => {
  const store = makeStore();
  const body = { eventId: 'E-1', result: InspectionResult.PASS, version: 3 };

  const first = await svc.recordInspection({
    identity: WAREHOUSE, returnId: RETURN_ID, body, store, clock: fixedClock(),
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, ReturnStatus.APPROVED);
  assert.equal(first.body.version, 4, 'version 每次状态改变加 1');
  assert.equal(first.body.duplicate, undefined);

  const auditCount = (await store.listAudits(RETURN_ID)).length;
  assert.equal(auditCount, 1, '首次验收写一条审计');

  const replay = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: RETURN_ID, body, store, clock: fixedClock(),
  }));
  assert.equal(replay.status, 200, '同 eventId 重放返回当前视图，不应 409');
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.status, ReturnStatus.APPROVED);
  assert.equal(replay.body.version, 4, '重复验货不得再推进 version');
  assert.equal((await store.listAudits(RETURN_ID)).length, auditCount, '重复事件不得重复写审计');

  const rec = await store.getReturnById(RETURN_ID);
  assert.equal(rec.status, ReturnStatus.APPROVED);
  assert.equal(rec.version, 4);

  t.diagnostic('AC-05 duplicate-inspection ' + JSON.stringify({
    status: replay.body.status, version: replay.body.version, duplicate: replay.body.duplicate,
  }));
});

test('AC-05 同一 eventId=E-1 并发提交只推进一次，另一方返回当前视图', async () => {
  const store = makeStore();
  const body = { eventId: 'E-1', result: InspectionResult.PASS, version: 3 };
  const submit = () => call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: RETURN_ID, body, store, clock: fixedClock(),
  }));

  const [a, b] = await Promise.all([submit(), submit()]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200, '同 eventId 并发不应返回 409');
  assert.equal([a.body, b.body].filter((x) => x.duplicate === true).length, 1);
  assert.equal([a.body.version, b.body.version].every((v) => v === 4), true);

  const rec = await store.getReturnById(RETURN_ID);
  assert.equal(rec.status, ReturnStatus.APPROVED);
  assert.equal(rec.version, 4);
  assert.equal((await store.listAudits(RETURN_ID)).length, 1, '并发同 eventId 只写一条审计');
});

/* =========================================================================
 * AC-05 过期版本返回 409，且不覆盖新决策
 * ========================================================================= */

test('AC-05 过期 version=2 提交客服决策/验货返回 409，不覆盖版本 3 的新决策', async () => {
  // 先让客服以 version=3 作出 APPROVED 决策（REVIEW -> APPROVED，version=4）
  const store = makeStore({ status: ReturnStatus.REVIEW, version: 3 });
  const decided = await svc.recordDecision({
    identity: CS, returnId: RETURN_ID,
    body: { decision: CustomerDecision.APPROVE, reason: '验货视频确认商品完好', version: 3, eventId: 'D-1' },
    store, clock: fixedClock(),
  });
  assert.equal(decided.status, 200);
  assert.equal(decided.body.status, ReturnStatus.APPROVED);
  assert.equal(decided.body.version, 4);

  // 过期版本 version=2 的客服决策
  const staleDecision = await call(() => svc.recordDecision({
    identity: CS, returnId: RETURN_ID,
    body: { decision: CustomerDecision.REJECT, reason: '过期版本不应生效', version: 2, eventId: 'D-2' },
    store, clock: fixedClock(),
  }));
  assert.equal(staleDecision.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal(staleDecision.code, ErrorCode.VERSION_CONFLICT.code);

  // 过期版本 version=2 的验货事件
  const staleInspection = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: RETURN_ID,
    body: { eventId: 'E-2', result: InspectionResult.FAIL, version: 2 },
    store, clock: fixedClock(),
  }));
  assert.equal(staleInspection.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal(staleInspection.code, ErrorCode.VERSION_CONFLICT.code);

  const rec = await store.getReturnById(RETURN_ID);
  assert.equal(rec.status, ReturnStatus.APPROVED, '新决策不得被过期版本覆盖');
  assert.equal(rec.version, 4, '过期版本不得推进 version');
  assert.equal((await store.listAudits(RETURN_ID)).length, 1, '过期请求不得写入业务审计');
  assert.ok(!(await store.listAuditEventIds(RETURN_ID)).includes('E-2'), '冲突事件不得占用 eventId');
});

/* =========================================================================
 * AC-06 满 14 天无症状转人工（REVIEW）
 * ========================================================================= */

test('AC-06 等待验货满 14 天无结果转 REVIEW；差 1ms 保持 WAIT_INSPECTION', async () => {
  const store = new InMemoryInspectionStore();
  const base = {
    orderLineId: ORDER_LINE, buyerId: 'buyer-1', amountFen: 12900,
    signedAt: '2025-01-01T00:00:00.000Z', submittedAt: '2025-01-16T00:00:00.000Z',
    status: ReturnStatus.WAIT_INSPECTION, version: 3, policyVersion: 'POL-1.0',
  };
  // 恰好 14 天整
  store.base.returnsById.set(RETURN_ID, {
    ...base, returnId: RETURN_ID, inspectionStartedAt: STARTED_AT, updatedAt: STARTED_AT,
  });
  // 差 1ms（恰好时长 +1ms 才算满）
  const almostIso = new Date(new Date(STARTED_AT).getTime() + 1).toISOString();
  store.base.returnsById.set('R-201', {
    ...base, returnId: 'R-201', inspectionStartedAt: almostIso, updatedAt: almostIso,
  });
  assert.equal(INSPECTION_TIMEOUT_MS, 14 * 24 * 60 * 60 * 1000, '契约常量应为 14 天');

  const moved = await svc.sweepInspectionTimeouts({ store, clock: fixedClock() });
  assert.deepEqual(moved, [RETURN_ID], '恰好满 14 天转人工，差 1ms 者不动');

  const r1 = await store.getReturnById(RETURN_ID);
  assert.equal(r1.status, ReturnStatus.REVIEW);
  assert.equal(r1.version, 4);

  const r2 = await store.getReturnById('R-201');
  assert.equal(r2.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(r2.version, 3);

  const audits = await store.listAudits(RETURN_ID);
  assert.equal(audits.length, 1, '转人工写一条审计');
  assert.equal(audits[0].toStatus, ReturnStatus.REVIEW);
});

test('AC-06 超时处理与验货先成功写入者生效，后到验货返回 409', async () => {
  // 分支一：验货先成功，超时扫描不再迁移
  const storeA = makeStore();
  const insA = await svc.recordInspection({
    identity: WAREHOUSE, returnId: RETURN_ID,
    body: { eventId: 'E-A', result: InspectionResult.PASS, version: 3 },
    store: storeA, clock: fixedClock(),
  });
  assert.equal(insA.status, 200);
  const movedA = await svc.sweepInspectionTimeouts({ store: storeA, clock: fixedClock() });
  assert.deepEqual(movedA, []);
  const recA = await storeA.getReturnById(RETURN_ID);
  assert.equal(recA.status, ReturnStatus.APPROVED);
  assert.equal(recA.version, 4);

  // 分支二：超时先转人工，迟到验货 409
  const storeB = makeStore();
  const movedB = await svc.sweepInspectionTimeouts({ store: storeB, clock: fixedClock() });
  assert.deepEqual(movedB, [RETURN_ID]);
  const lateInsB = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: RETURN_ID,
    body: { eventId: 'E-B', result: InspectionResult.PASS, version: 3 },
    store: storeB, clock: fixedClock(),
  }));
  assert.equal(lateInsB.status, ErrorCode.VERSION_CONFLICT.http);
  const recB = await storeB.getReturnById(RETURN_ID);
  assert.equal(recB.status, ReturnStatus.REVIEW, '超时转人工结论不得被覆盖');
  assert.equal(recB.version, 4);
});

/* =========================================================================
 * AC-06 客服缺理由不能批准
 * ========================================================================= */

test('AC-06 REVIEW 下缺/空白理由的批准被拒绝（422 MISSING_REASON），状态不变', async () => {
  for (const reason of [undefined, null, '', '   ', '\t\n ']) {
    const store = makeStore({ status: ReturnStatus.REVIEW, version: 3 });
    const res = await call(() => svc.recordDecision({
      identity: CS, returnId: RETURN_ID,
      body: { decision: CustomerDecision.APPROVE, reason, version: 3, eventId: 'D-3' },
      store, clock: fixedClock(),
    }));
    assert.equal(res.status, ErrorCode.MISSING_REASON.http, `reason=${JSON.stringify(reason)} 应被拒绝`);
    assert.equal(res.code, ErrorCode.MISSING_REASON.code);

    const rec = await store.getReturnById(RETURN_ID);
    assert.equal(rec.status, ReturnStatus.REVIEW, '被拒请求不得改变状态');
    assert.equal(rec.version, 3, '被拒请求不得推进 version');
    assert.equal((await store.listAudits(RETURN_ID)).length, 0, '被拒请求不得写审计');
  }
});

test('AC-06 带依据的批准成功，依据去首尾空白入库且审计可追溯', async () => {
  const store = makeStore({ status: ReturnStatus.REVIEW, version: 3 });
  const ok = await svc.recordDecision({
    identity: CS, returnId: RETURN_ID,
    body: { decision: CustomerDecision.APPROVE, reason: '  验货视频确认商品完好  ', version: 3, eventId: 'D-4' },
    store, clock: fixedClock(),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, ReturnStatus.APPROVED);
  assert.equal(ok.body.version, 4);

  const audits = await store.listAudits(RETURN_ID);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].operatorId, 'cs-1');
  assert.equal(audits[0].reason, '验货视频确认商品完好');
  assert.equal(audits[0].fromStatus, ReturnStatus.REVIEW);
  assert.equal(audits[0].toStatus, ReturnStatus.APPROVED);
});

/* =========================================================================
 * R7 角色不符返回 403；缺身份 401
 * ========================================================================= */

test('R7 买家角色调用决策接口返回 403，且不改变状态、不写审计', async () => {
  const store = makeStore({ status: ReturnStatus.REVIEW, version: 3 });
  const res = await call(() => svc.recordDecision({
    identity: BUYER, returnId: RETURN_ID,
    body: { decision: CustomerDecision.APPROVE, reason: '买家自行批准', version: 3, eventId: 'D-5' },
    store, clock: fixedClock(),
  }));
  assert.equal(res.status, ErrorCode.FORBIDDEN_ROLE.http);
  assert.equal(res.code, ErrorCode.FORBIDDEN_ROLE.code);

  const rec = await store.getReturnById(RETURN_ID);
  assert.equal(rec.status, ReturnStatus.REVIEW);
  assert.equal(rec.version, 3);
  assert.equal((await store.listAudits(RETURN_ID)).length, 0);
});

test('R7 能力边界：客服不可写验货、仓库不可写决策、缺身份 401', async () => {
  const store = makeStore();
  const csInspection = await call(() => svc.recordInspection({
    identity: CS, returnId: RETURN_ID,
    body: { eventId: 'E-5', result: InspectionResult.PASS, version: 3 },
    store, clock: fixedClock(),
  }));
  assert.equal(csInspection.status, ErrorCode.FORBIDDEN_ROLE.http);

  const whDecision = await call(() => svc.recordDecision({
    identity: WAREHOUSE, returnId: RETURN_ID,
    body: { decision: CustomerDecision.APPROVE, reason: '仓库越权', version: 3, eventId: 'D-6' },
    store, clock: fixedClock(),
  }));
  assert.equal(whDecision.status, ErrorCode.FORBIDDEN_ROLE.http);

  const anonymous = await call(() => svc.recordInspection({
    identity: null, returnId: RETURN_ID,
    body: { eventId: 'E-6', result: InspectionResult.PASS, version: 3 },
    store, clock: fixedClock(),
  }));
  assert.equal(anonymous.status, ErrorCode.UNAUTHORIZED.http);
  assert.equal(anonymous.code, ErrorCode.UNAUTHORIZED.code);

  const rec = await store.getReturnById(RETURN_ID);
  assert.equal(rec.status, ReturnStatus.WAIT_INSPECTION, '越权请求不得改变状态');
  assert.equal(rec.version, 3);
  assert.equal((await store.listAudits(RETURN_ID)).length, 0);
});

/* =========================================================================
 * HTTP 适配层：先鉴权后取路径参数（R7 判定顺序）
 * ========================================================================= */

test('R7 HTTP 层：缺身份 401 优先；角色不符 403 优先；有权限缺 {id} 才 404', async () => {
  const store = makeStore();
  const noIdentity = http.makeDecisionHandler({ store, clock: fixedClock(), resolveIdentity: () => null });
  const decisionAnon = await noIdentity({ params: {}, body: {} });
  assert.equal(decisionAnon.status, ErrorCode.UNAUTHORIZED.http);

  const buyer = http.makeDecisionHandler({ store, clock: fixedClock(), resolveIdentity: () => BUYER });
  const decisionBuyer = await buyer({ params: { id: RETURN_ID }, body: {} });
  assert.equal(decisionBuyer.status, ErrorCode.FORBIDDEN_ROLE.http);

  const wh = http.makeInspectionHandler({ store, clock: fixedClock(), resolveIdentity: () => WAREHOUSE });
  const missingId = await wh({ params: {}, body: {} });
  assert.equal(missingId.status, ErrorCode.NOT_FOUND.http);

  const rec = await store.getReturnById(RETURN_ID);
  assert.equal(rec.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(rec.version, 3);
});

/* =========================================================================
 * 非允许状态转换：409 INVALID_TRANSITION
 * ========================================================================= */

test('非 WAIT_INSPECTION 状态接收验货返回 409 INVALID_TRANSITION，状态不变', async () => {
  const store = makeStore({ status: ReturnStatus.REVIEW, version: 3 });
  const res = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: RETURN_ID,
    body: { eventId: 'E-7', result: InspectionResult.PASS, version: 3 },
    store, clock: fixedClock(),
  }));
  assert.equal(res.status, ErrorCode.INVALID_TRANSITION.http);
  assert.equal(res.code, ErrorCode.INVALID_TRANSITION.code);

  const rec = await store.getReturnById(RETURN_ID);
  assert.equal(rec.status, ReturnStatus.REVIEW);
  assert.equal(rec.version, 3);
});
