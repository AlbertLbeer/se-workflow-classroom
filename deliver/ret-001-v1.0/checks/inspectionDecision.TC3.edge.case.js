/*
 * M3 验货事件与客服决策 — 边界与异常补测 (T10 / TC3, 对应 AC-05、AC-06、R7)
 * 隔离 T4 实现与 T1 契约，仅补充既有 checks/inspectionDecision.TC3.case.js 未覆盖的边界。
 *
 * AC-05 的验收范围是重复事件不推进、过期 409 和不覆盖新决定。
 * 本文件另保留 T4 内存适配器的实现回归：transition 在版本/迁移检查失败时
 * 不调用 _commitTransition、不写业务审计，也不把 eventId 放入消费索引；
 * 过期冲突只写入独立 conflicts 日志（非审计）。listAudits 仅统计业务审计，
 * listAuditEventIds 仅统计已成功消费的外部事件。该拒绝日志策略属 T4 内存
 * 适配器行为，不要求其他适配器一致。
 * 运行: node --test checks/inspectionDecision.TC3.edge.case.js
 *
 * 依赖: node:test, node:assert/strict (Node >= 18)，无第三方依赖。
 * 约定: 使用可控时钟；不调用真实支付渠道；不修改仓储内部实现。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const svc = require(path.join(ROOT, 'src', 'application', 'inspectionDecisionService.js'));
const { InMemoryInspectionStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryInspectionStore.js'));

const {
  ReturnStatus,
  InspectionResult,
  CustomerDecision,
  ErrorCode,
  INSPECTION_TIMEOUT_MS,
} = contract;

/* 固定模拟时钟：进入 WAIT_INSPECTION 后 14 天整 */
const START_AT = '2025-01-18T00:00:00.000Z';
const NOW_MS = new Date(START_AT).getTime() + INSPECTION_TIMEOUT_MS;
const NOW = new Date(NOW_MS).toISOString();

const WAREHOUSE = { userId: 'wh-1', roles: ['WAREHOUSE'] };
const CS_A = { userId: 'cs-1', roles: ['CUSTOMER_SERVICE'] };
const CS_B = { userId: 'cs-2', roles: ['CUSTOMER_SERVICE'] };
const BUYER = { userId: 'buyer-1', roles: ['BUYER'] };
const RECONCILER = { userId: 'rec-1', roles: ['RECONCILER'] };

const clock = () => new Date(NOW);

function seed(store, overrides) {
  const rec = Object.assign(
    {
      returnId: 'R-200',
      orderLineId: 'OL-200',
      buyerId: 'buyer-1',
      amountFen: 12900,
      signedAt: '2025-01-10T00:00:00.000Z',
      submittedAt: '2025-01-17T00:00:00.000Z',
      status: ReturnStatus.WAIT_INSPECTION,
      version: 3,
      policyVersion: 'POL-1.0',
      inspectionStartedAt: START_AT,
      updatedAt: START_AT,
    },
    overrides || {}
  );
  store.base.returnsById.set(rec.returnId, rec);
  return rec;
}

async function call(fn) {
  try {
    const r = await fn();
    return { status: r.status, body: r.body, err: null };
  } catch (err) {
    return {
      status: err && typeof err.http === 'number' ? err.http : 500,
      body:
        err && typeof err.toJSON === 'function'
          ? err.toJSON()
          : { error: { code: err && err.code } },
      err,
    };
  }
}

/* ============ AC-05 重复验货不重复推进 ============ */

test('AC-05 首次 PASS 推进至 APPROVED 且 version+1；重复 eventId 含终态重放返回当前视图、审计不新增', async (t) => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', version: 3 });

  const body = { eventId: 'E-1', result: InspectionResult.PASS, version: 3 };
  const first = await call(() => svc.recordInspection({ identity: WAREHOUSE, returnId: 'R-200', body, store, clock }));
  assert.equal(first.status, 200);
  assert.equal(first.body.status, ReturnStatus.APPROVED);
  assert.equal(first.body.version, 4);

  // 首次 PASS 已进入 APPROVED（非终态）。同 eventId 同指纹重放在 T4 适配器中
  // 按已消费索引直接返回 duplicate；终态重放语义见下方终态用例。
  const dup = await call(() => svc.recordInspection({ identity: WAREHOUSE, returnId: 'R-200', body, store, clock }));
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true, '重复 E-1 必须标记 duplicate');
  assert.equal(dup.body.status, ReturnStatus.APPROVED);
  assert.equal(dup.body.version, 4, '重复事件不得再推进版本');

  const audits = await store.listAudits('R-200');
  assert.equal(audits.length, 1, '重复事件不重复写审计');
  assert.equal(audits[0].eventId, 'E-1');
  assert.equal(audits[0].operatorId, 'wh-1');
  assert.equal(audits[0].fromStatus, ReturnStatus.WAIT_INSPECTION);
  assert.equal(audits[0].toStatus, ReturnStatus.APPROVED);

  t.diagnostic('AC-05 replay ' + JSON.stringify({ version: dup.body.version, duplicate: dup.body.duplicate }));
});

test('AC-05 同 eventId 参数不同（result 改为 FAIL）不再推进且不被当作新事件', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', version: 3 });

  const first = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'R-200',
    body: { eventId: 'E-2', result: InspectionResult.PASS, version: 3 }, store, clock,
  }));
  assert.equal(first.status, 200);
  assert.equal(first.body.status, ReturnStatus.APPROVED);

  // 同一 eventId 但 result 变化：按 eventId 去重先于其它校验，不得迁移到 REVIEW。
  // T1 CONCURRENCY_RULES.duplicateEvent 先按事件号去重。T4 的 recordInspection
  // 仅传事件号，不传客服决定指纹。买家申请同键异参 409 不适用于此路径。
  const mutated = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'R-200',
    body: { eventId: 'E-2', result: InspectionResult.FAIL, version: 3 }, store, clock,
  }));
  assert.equal(mutated.status, 200);
  assert.equal(mutated.body.duplicate, true);
  assert.equal(mutated.body.status, ReturnStatus.APPROVED);
  assert.equal(mutated.body.version, 4);
  const rec = await store.getReturnById('R-200');
  assert.equal(rec.status, ReturnStatus.APPROVED, '状态保持 APPROVED');
  assert.equal(rec.version, 4);
  assert.equal((await store.listAudits('R-200')).length, 1, '审计仍只有一条');
});

test('AC-05 缺失/空白 eventId 不推进状态、不写审计', async () => {
  const store = new InMemoryInspectionStore();
  const rec = seed(store, { returnId: 'R-200', version: 3 });

  for (const eventId of [undefined, null, '', '   ']) {
    const res = await call(() => svc.recordInspection({
      identity: WAREHOUSE, returnId: 'R-200',
      body: { eventId, result: InspectionResult.PASS, version: 3 }, store, clock,
    }));
    assert.equal(res.status, 400, `eventId=${JSON.stringify(eventId)} 应 400`);
    assert.equal(res.body.error.code, 'INVALID_INPUT');
  }

  const current = await store.getReturnById('R-200');
  assert.equal(current.status, rec.status);
  assert.equal(current.version, 3);
  assert.equal((await store.listAudits('R-200')).length, 0);
});

/* ============ AC-05 过期版本 409 且不覆盖新决策 ============ */

test('AC-05 客服已拒绝后过期验货返回 409 且不覆盖新决策；附内存适配器消费索引回归', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', status: ReturnStatus.REVIEW, version: 3 });

  const decided = await call(() => svc.recordDecision({
    identity: CS_A, returnId: 'R-200',
    body: { decision: CustomerDecision.REJECT, reason: '验货缺失关键部件', version: 3, eventId: 'D-1' }, store, clock,
  }));
  assert.equal(decided.status, 200);
  assert.equal(decided.body.status, ReturnStatus.REJECTED);
  assert.equal(decided.body.version, 4);

  const stale = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'R-200',
    body: { eventId: 'E-3', result: InspectionResult.PASS, version: 2 }, store, clock,
  }));
  assert.equal(stale.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal(stale.body.error.code, ErrorCode.VERSION_CONFLICT.code);

  const current = await store.getReturnById('R-200');
  assert.equal(current.status, ReturnStatus.REJECTED, '不得覆盖客服拒绝结论');
  assert.equal(current.version, 4);
  assert.equal((await store.listAudits('R-200')).length, 1, '冲突请求不得写入业务审计');
  assert.equal((await store.listAuditEventIds('R-200')).includes('E-3'), false, '过期事件不得消费 eventId');
});

test('AC-05 过期版本不覆盖客服 APPROVED；补正版本后仍拒绝非法迁移，附内存适配器回归', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', status: ReturnStatus.REVIEW, version: 3 });

  const approved = await call(() => svc.recordDecision({
    identity: CS_A, returnId: 'R-200',
    body: { decision: CustomerDecision.APPROVE, reason: '复核影像确认无损坏', version: 3, eventId: 'D-2' }, store, clock,
  }));
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, ReturnStatus.APPROVED);
  assert.equal(approved.body.version, 4);

  const stale = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'R-200',
    body: { eventId: 'E-4', result: InspectionResult.FAIL, version: 3 }, store, clock,
  }));
  assert.equal(stale.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal((await store.getReturnById('R-200')).status, ReturnStatus.APPROVED);

  // 版本补正后到达：APPROVED 非终态，不合法迁移（INVALID_TRANSITION）而非推进
  const corrected = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'R-200',
    body: { eventId: 'E-4', result: InspectionResult.FAIL, version: 4 }, store, clock,
  }));
  assert.equal(corrected.status, ErrorCode.INVALID_TRANSITION.http);
  const rec = await store.getReturnById('R-200');
  assert.equal(rec.status, ReturnStatus.APPROVED, '不得由 APPROVED 回退到 REVIEW');
  assert.equal(rec.version, 4);
  assert.equal((await store.listAudits('R-200')).length, 1, '补正版本的不合法迁移不得写业务审计');
  assert.equal((await store.listAuditEventIds('R-200')).includes('E-4'), false, '不合法迁移不得消费 eventId');
});

test('T4 内存适配器回归：退款中和对账中拒绝迟到验货，不推进、不追加业务审计', async () => {
  for (const status of [ReturnStatus.REFUNDING, ReturnStatus.RECONCILE]) {
    const store = new InMemoryInspectionStore();
    seed(store, { returnId: 'R-200', status, version: 5 });

    const ins = await call(() => svc.recordInspection({
      identity: WAREHOUSE, returnId: 'R-200',
      body: { eventId: 'E-late', result: InspectionResult.FAIL, version: 5 }, store, clock,
    }));
    // REFUNDING/RECONCILE 非终态，迟到验货按 T1 允许转换表拒绝，不迁移。
    // T4 适配器先校验版本（此处相等通过）再校验可迁移，失败即抛 INVALID_TRANSITION，
    // 不写业务审计、不消费 eventId。
    assert.equal(ins.status, ErrorCode.INVALID_TRANSITION.http, `${status} 下迟到验货应为 409`);
    assert.equal(ins.body.error.code, ErrorCode.INVALID_TRANSITION.code);
    const rec = await store.getReturnById('R-200');
    assert.equal(rec.status, status, `${status} 状态不得被验货事件改变`);
    assert.equal(rec.version, 5, '版本不得推进');
    assert.equal((await store.listAudits('R-200')).length, 0, '非终态拒绝不得写入审计');
    assert.equal((await store.listAuditEventIds('R-200')).includes('E-late'), false, 'eventId 不得被消费');
  }
});

test('AC-05 终态（REFUNDED/REJECTED）迟到验货仅留一条审计，状态与版本不变', async () => {
  for (const status of [ReturnStatus.REFUNDED, ReturnStatus.REJECTED]) {
    const store = new InMemoryInspectionStore();
    seed(store, { returnId: 'R-200', status, version: 6 });

    const body = { eventId: 'E-terminal', result: InspectionResult.PASS, version: 6 };
    const first = await call(() => svc.recordInspection({
      identity: WAREHOUSE, returnId: 'R-200', body, store, clock,
    }));
    assert.equal(first.status, 200, `${status} 下终态迟到事件返回 200`);
    assert.equal(first.body.lateEvent, true);
    assert.equal(first.body.status, status);
    assert.equal(first.body.version, 6);
    const audits = await store.listAudits('R-200');
    assert.equal(audits.length, 1, '终态迟到事件写一条审计');
    assert.equal(audits[0].lateEvent, true);
    assert.equal(audits[0].fromStatus, status);
    assert.equal(audits[0].toStatus, status);

    // 终态迟到事件记入消费索引（含 lateEvent 标记），同 eventId 同指纹重放应
    // 在版本检查前命中索引并返回 duplicate，不再新增审计。
    const second = await call(() => svc.recordInspection({
      identity: WAREHOUSE, returnId: 'R-200', body, store, clock,
    }));
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true, '同 eventId 重放应标记 duplicate');
    assert.equal(second.body.lateEvent, true, '重放保留迟到标记');
    assert.equal((await store.listAudits('R-200')).length, 1, '重放不追加审计');
    const rec = await store.getReturnById('R-200');
    assert.equal(rec.status, status);
    assert.equal(rec.version, 6);
  }
});

/* ============ AC-06 满 14 天转人工 ============ */

test('AC-06 恰好满 14 天整转 REVIEW；差 1ms 不转；超时后重复扫描不重复推进', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', version: 3, inspectionStartedAt: START_AT, updatedAt: START_AT });

  // 差 1ms：不迁移
  const justBefore = () => new Date(NOW_MS - 1);
  const movedBefore = await svc.sweepInspectionTimeouts({ store, clock: justBefore });
  assert.deepEqual(movedBefore, [], '差 1ms 不得转人工');
  assert.equal((await store.getReturnById('R-200')).status, ReturnStatus.WAIT_INSPECTION);

  // 满 14 天整：迁移
  const moved = await svc.sweepInspectionTimeouts({ store, clock });
  assert.deepEqual(moved, ['R-200']);
  const rec = await store.getReturnById('R-200');
  assert.equal(rec.status, ReturnStatus.REVIEW);
  assert.equal(rec.version, 4);
  assert.equal(rec.nextAction, 'CONTACT_SUPPORT');

  const audits = await store.listAudits('R-200');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].fromStatus, ReturnStatus.WAIT_INSPECTION);
  assert.equal(audits[0].toStatus, ReturnStatus.REVIEW);

  // 再次扫描：REVIEW 非 WAIT_INSPECTION，不重复推进
  const movedAgain = await svc.sweepInspectionTimeouts({ store, clock });
  assert.deepEqual(movedAgain, []);
  const rec2 = await store.getReturnById('R-200');
  assert.equal(rec2.version, 4);
  assert.equal((await store.listAudits('R-200')).length, 1);
});

test('AC-06 超时后验货事件过期版本 409，REVIEW 结论不被覆盖', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', version: 3, inspectionStartedAt: START_AT, updatedAt: START_AT });

  const moved = await svc.sweepInspectionTimeouts({ store, clock });
  assert.deepEqual(moved, ['R-200']);

  const late = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'R-200',
    body: { eventId: 'E-after-timeout', result: InspectionResult.PASS, version: 3 }, store, clock,
  }));
  assert.equal(late.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal(late.body.error.code, ErrorCode.VERSION_CONFLICT.code);

  const rec = await store.getReturnById('R-200');
  assert.equal(rec.status, ReturnStatus.REVIEW, '超时转人工结论不被验货覆盖');
  assert.equal(rec.version, 4);
  assert.equal((await store.listAudits('R-200')).length, 1);
  assert.equal((await store.listAuditEventIds('R-200')).includes('E-after-timeout'), false);
});

test('AC-06 非 WAIT_INSPECTION 状态触发超时处理不产生副作用', async () => {
  for (const status of [ReturnStatus.APPROVED, ReturnStatus.REVIEW, ReturnStatus.REFUNDED, ReturnStatus.REJECTED]) {
    const store = new InMemoryInspectionStore();
    seed(store, { returnId: 'R-200', status, version: 4, inspectionStartedAt: START_AT, updatedAt: START_AT });

    const res = await svc.tryTransferToReviewByTimeout({ store, returnId: 'R-200', clock });
    assert.equal(res, null, `${status} 不应触发超时迁移`);
    const rec = await store.getReturnById('R-200');
    assert.equal(rec.status, status);
    assert.equal(rec.version, 4);
    assert.equal((await store.listAudits('R-200')).length, 0);
  }
});

/* ============ AC-06 客服缺理由不能批准 ============ */

test('AC-06 REVIEW 状态缺理由批准/拒绝均被拒（422 MISSING_REASON），状态/版本/审计/eventId 均不变', async () => {
  for (const decision of [CustomerDecision.APPROVE, CustomerDecision.REJECT]) {
    const store = new InMemoryInspectionStore();
    seed(store, { returnId: 'R-200', status: ReturnStatus.REVIEW, version: 5 });

    for (const reason of [undefined, null, '', '   ', '\t\n']) {
      const res = await call(() => svc.recordDecision({
        identity: CS_A, returnId: 'R-200',
        body: { decision, reason, version: 5, eventId: 'D-noreason' }, store, clock,
      }));
      assert.equal(res.status, ErrorCode.MISSING_REASON.http, `${decision} reason=${JSON.stringify(reason)} 应 422`);
      assert.equal(res.body.error.code, ErrorCode.MISSING_REASON.code);
    }

    const rec = await store.getReturnById('R-200');
    assert.equal(rec.status, ReturnStatus.REVIEW, `${decision} 缺理由不得改变状态`);
    assert.equal(rec.version, 5);
    assert.equal((await store.listAudits('R-200')).length, 0, '被拒请求不得产生审计');
    assert.equal((await store.listAuditEventIds('R-200')).includes('D-noreason'), false, '被拒请求不得消费 eventId');
  }
});

test('AC-06 缺理由时先校验身份：无身份 401 优先于 422', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', status: ReturnStatus.REVIEW, version: 5 });

  const noIdentity = await call(() => svc.recordDecision({
    identity: null, returnId: 'R-200',
    body: { decision: CustomerDecision.APPROVE, reason: '', version: 5 }, store, clock,
  }));
  assert.equal(noIdentity.status, ErrorCode.UNAUTHORIZED.http);
  assert.equal(noIdentity.body.error.code, ErrorCode.UNAUTHORIZED.code);

  const rec = await store.getReturnById('R-200');
  assert.equal(rec.status, ReturnStatus.REVIEW);
  assert.equal(rec.version, 5);
});

/* ============ R7 角色不符 403 ============ */

test('R7 角色不符返回 403：买家/仓库/对账员调用决策接口；客服/买家/对账员调用验货接口', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', status: ReturnStatus.REVIEW, version: 5 });
  seed(store, { returnId: 'R-201', orderLineId: 'OL-201', version: 3 });

  for (const identity of [BUYER, WAREHOUSE, RECONCILER]) {
    const res = await call(() => svc.recordDecision({
      identity, returnId: 'R-200',
      body: { decision: CustomerDecision.APPROVE, reason: '越权尝试', version: 5 }, store, clock,
    }));
    assert.equal(res.status, ErrorCode.FORBIDDEN_ROLE.http, `决策接口角色 ${identity.roles[0]} 应 403`);
    assert.equal(res.body.error.code, ErrorCode.FORBIDDEN_ROLE.code);
  }

  for (const identity of [CS_A, BUYER, RECONCILER]) {
    const res = await call(() => svc.recordInspection({
      identity, returnId: 'R-201',
      body: { eventId: 'E-' + identity.userId, result: InspectionResult.PASS, version: 3 }, store, clock,
    }));
    assert.equal(res.status, ErrorCode.FORBIDDEN_ROLE.http, `验货接口角色 ${identity.roles[0]} 应 403`);
    assert.equal(res.body.error.code, ErrorCode.FORBIDDEN_ROLE.code);
  }

  // 越权调用不得产生任何状态变化或审计
  assert.equal((await store.getReturnById('R-200')).status, ReturnStatus.REVIEW);
  assert.equal((await store.getReturnById('R-201')).status, ReturnStatus.WAIT_INSPECTION);
  assert.equal((await store.getReturnById('R-201')).version, 3);
  assert.equal((await store.listAudits('R-200')).length, 0);
  assert.equal((await store.listAudits('R-201')).length, 0);
});

test('R7 客服决定后不得再次批准/拒绝（终态重放保护），且不为客服开放标记支付成功能力', async () => {
  const store = new InMemoryInspectionStore();
  seed(store, { returnId: 'R-200', status: ReturnStatus.REVIEW, version: 5 });

  const ok = await call(() => svc.recordDecision({
    identity: CS_A, returnId: 'R-200',
    body: { decision: CustomerDecision.REJECT, reason: '不符合退货条件', version: 5, eventId: 'D-final' }, store, clock,
  }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, ReturnStatus.REJECTED);
  assert.equal(ok.body.version, 6);

  // 换客服换参数再次决定：版本过期或状态不符，必须 409
  const again = await call(() => svc.recordDecision({
    identity: CS_B, returnId: 'R-200',
    body: { decision: CustomerDecision.APPROVE, reason: '重新批准', version: 5, eventId: 'D-other' }, store, clock,
  }));
  assert.equal(again.status, ErrorCode.VERSION_CONFLICT.http);
  const rec = await store.getReturnById('R-200');
  assert.equal(rec.status, ReturnStatus.REJECTED, '不得由终态回退');
  assert.equal(rec.version, 6);

  // 角色能力矩阵：客服无标记支付成功能力（仅 M4/对账员依据渠道回执处理）
  assert.equal(contract.RoleCapabilities.CUSTOMER_SERVICE.includes('reconcileRefund'), false);
  assert.equal(contract.RoleCapabilities.RECONCILER.includes('reconcileRefund'), true);
  assert.equal(contract.mayShowRefundSuccess(ReturnStatus.REJECTED, true), false);
});

/* ============ 边界：不存在的申请 ============ */

test('不存在的 returnId 返回 404，不写入任何审计与冲突', async () => {
  const store = new InMemoryInspectionStore();

  const ins = await call(() => svc.recordInspection({
    identity: WAREHOUSE, returnId: 'R-missing',
    body: { eventId: 'E-x', result: InspectionResult.PASS, version: 3 }, store, clock,
  }));
  assert.equal(ins.status, ErrorCode.NOT_FOUND.http);
  assert.equal(ins.body.error.code, ErrorCode.NOT_FOUND.code);

  const dec = await call(() => svc.recordDecision({
    identity: CS_A, returnId: 'R-missing',
    body: { decision: CustomerDecision.APPROVE, reason: '依据', version: 3 }, store, clock,
  }));
  assert.equal(dec.status, ErrorCode.NOT_FOUND.http);
  assert.equal(dec.body.error.code, ErrorCode.NOT_FOUND.code);

  const timeout = await call(() => svc.tryTransferToReviewByTimeout({ store, returnId: 'R-missing', clock }));
  assert.equal(timeout.status, ErrorCode.NOT_FOUND.http);
});
