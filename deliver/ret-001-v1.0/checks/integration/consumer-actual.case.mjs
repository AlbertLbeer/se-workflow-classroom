/*
 * T20 / TC7 集成测试 —— 申请(T2) → 资格(T3) → 验货与决策(T4) 联调
 * 需求：R1、R2、R3、R7、R8；验收：TC7、AC-01/02/03/04/05/06
 *
 * 隔离方式：
 *  - 内存持久层（无 DB、无网络），可控时钟，纯 Node 内置 node:test / node:assert
 *  - 固定买家 buyer-1，订单行 OL-200：amountFen=12900、签收于 167 小时前、returnable=true
 *  - 仓库账号 wh-1 / 客服账号 cs-1，身份来自 resolveIdentity 模拟身份服务
 *
 * 本轮修订（T20）：
 *  - T2 outbox 初始事件由真实消费器 src/application/eligibilityCheckConsumer.js 消费
 *    （processEligibilityEvents / consumeReturnEligibility），不再由测试内桥接器代替。
 *  - 资格评估使用申请时刻 submittedAt（R2 纯函数语义）；167h 申请 → WAIT_INSPECTION，
 *    第 168h 边界以 T3 evaluate 与“迟到/重复事件不重复推进”验证，不再断言自状态迁移。
 *  - 仍待负责人确认：资格固化与状态推进的最终归属任务（当前落在 eligibilityCheckConsumer）。
 *
 * 运行：node --test checks/integration/TC7.applicationEligibilityInspectionDecision.case.mjs
 * 依赖 Node >= 18 内置 node:test（无新增第三方依赖）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
const require = createRequire(import.meta.url);

const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const appSvc = require(path.join(ROOT, 'src', 'application', 'returnApplicationService.js'));
const eligibility = require(path.join(ROOT, 'src', 'return_eligibility_evaluator.js'));
const consumer = require(path.join(ROOT, 'src', 'application', 'eligibilityCheckConsumer.js'));
const inspSvc = require(path.join(ROOT, 'src', 'application', 'inspectionDecisionService.js'));
const httpInsp = require(path.join(ROOT, 'src', 'api', 'httpInspectionDecisionHandler.js'));
const { InMemoryInspectionStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryInspectionStore.js'));

const {
  ReturnStatus,
  ReturnReasonCode,
  EligibilityReasonCode,
  InspectionResult,
  CustomerDecision,
  ErrorCode,
  INITIAL_VERSION,
} = contract;

/* =========================================================================
 * 固定测试数据与身份
 * ========================================================================= */

const BUYER_ID = 'buyer-1';
const OL = 'OL-200';
const AMOUNT_FEN = 12900;
const POLICY_VERSION = 'POL-1.0';

const T_SIGN = '2025-01-01T00:00:00.000Z';
const T_167H = new Date(Date.parse(T_SIGN)+167*3600000).toISOString(); // 签收后 167 小时 → 申请时刻
const T_168H = '2025-01-08T00:00:00.000Z'; // 签收后第 168 小时整

const IDENTITY_BUYER = { userId: BUYER_ID, roles: ['BUYER'] };
const IDENTITY_BUYER_2 = { userId: 'buyer-2', roles: ['BUYER'] };
const IDENTITY_WAREHOUSE = { userId: 'wh-1', roles: ['WAREHOUSE'] };
const IDENTITY_CS = { userId: 'cs-1', roles: ['CUSTOMER_SERVICE'] };

function makeStore() {
  return new InMemoryInspectionStore({
    seedOrderLines: [
      {
        orderLineId: OL,
        buyerId: BUYER_ID,
        amountFen: AMOUNT_FEN,
        signedAt: T_SIGN,
        returnable: true,
        policyVersion: POLICY_VERSION,
      },
      {
        orderLineId: 'OL-201',
        buyerId: BUYER_ID,
        amountFen: 5000,
        signedAt: null,
        returnable: true,
        policyVersion: POLICY_VERSION,
      },
      {
        orderLineId: 'OL-202',
        buyerId: BUYER_ID,
        amountFen: 8800,
        signedAt: T_SIGN,
        returnable: false,
        policyVersion: POLICY_VERSION,
      },
      {
        orderLineId: 'OL-203',
        buyerId: BUYER_ID,
        amountFen: 12900,
        signedAt: T_SIGN,
        returnable: true,
        policyVersion: POLICY_VERSION,
      },
    ],
  });
}

/** 调用包装：把 HttpError 统一成 { status, body } */
async function call(fn) {
  try {
    const r = await fn();
    return { status: r.status, body: r.body };
  } catch (err) {
    return {
      status: err && typeof err.http === 'number' ? err.http : 500,
      body: typeof err.toJSON === 'function' ? err.toJSON() : { error: { code: 'UNEXPECTED' } },
    };
  }
}

/** 走真实消费器把 outbox 中的资格检查事件交给 T3（时钟可控） */
async function drainEligibility({ store, at }) {
  const res = await consumer.processEligibilityEvents({
    store,
    clock: () => new Date(at),
  });
  return res;
}

/* =========================================================================
 * TC7-A：第 168 小时资格边界（T3 纯函数）
 * ========================================================================= */

test('TC7-A AC-03: 签收后第 168 小时整允许，多 1 毫秒拒绝', (t) => {
  const snapshot = {
    orderLineId: OL,
    buyerId: BUYER_ID,
    amountFen: AMOUNT_FEN,
    signedAt: T_SIGN,
    returnable: true,
    snapshotAt: T_167H,
  };

  const atBoundary = eligibility.evaluate(snapshot, T_168H);
  assert.deepEqual(atBoundary, {
    eligible: true,
    reasonCode: EligibilityReasonCode.ELIGIBLE,
    policyVersion: eligibility.ELIGIBILITY_POLICY_VERSION,
  });

  const overBy1Ms = eligibility.evaluate(snapshot, '2025-01-08T00:00:00.001Z');
  assert.equal(overBy1Ms.eligible, false);
  assert.equal(overBy1Ms.reasonCode, EligibilityReasonCode.OUT_OF_WINDOW);

  const solid = eligibility.solidifyEligibilityResult(atBoundary, 'RET-TEST-1', T_168H);
  assert.equal(solid.returnId, 'RET-TEST-1');
  assert.equal(solid.eligible, true);
  assert.equal(solid.evaluatedAt, T_168H);

  t.diagnostic('TC7-A boundary168h ' + JSON.stringify({ atBoundary, overBy1Ms }));
});

/* =========================================================================
 * TC7-B：未签收 / 不可退拒绝且不进入仓库流程；跨买家 404
 * ========================================================================= */

test('TC7-B AC-04/AC-02 未签收、不可退订单行资格拒绝且不得进入仓库流程；跨买家 404', async (t) => {
  const store = makeStore();
  const clock = () => new Date(T_167H);

  const createFor = (orderLineId, key) => call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER,
    headers: { 'Idempotency-Key': key },
    body: { orderLineId, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base,
    clock,
  }));

  // 未签收 OL-201
  const r1 = await createFor('OL-201', 'idem-tc7-b1');
  assert.equal(r1.status, 201);
  const drain1 = await drainEligibility({ store, at: T_167H });
  assert.equal(drain1.processed, 1);
  const e1Outcome = drain1.outcomes[0];
  assert.equal(e1Outcome.action, 'APPLIED');
  assert.equal(e1Outcome.solidified.reasonCode, EligibilityReasonCode.NOT_SIGNED);
  assert.equal(e1Outcome.solidified.eligible, false);
  assert.equal(e1Outcome.status, ReturnStatus.REJECTED);
  assert.equal(eligibility.mayCreateRefundInstruction(e1Outcome.result), false);
  const e1 = await store.getReturnById(r1.body.returnId);
  assert.equal(e1.eligible, false);
  assert.equal(e1.eligibilityReasonCode, EligibilityReasonCode.NOT_SIGNED);

  // 不可退 OL-202
  const r2 = await createFor('OL-202', 'idem-tc7-b2');
  assert.equal(r2.status, 201);
  const drain2 = await drainEligibility({ store, at: T_167H });
  assert.equal(drain2.processed, 1);
  const e2Outcome = drain2.outcomes[0];
  assert.equal(e2Outcome.solidified.reasonCode, EligibilityReasonCode.PRODUCT_NOT_RETURNABLE);
  assert.equal(e2Outcome.status, ReturnStatus.REJECTED);
  assert.equal(eligibility.mayCreateRefundInstruction(e2Outcome.result), false);

  // 已拒绝的申请不得再接受仓库验货（拒绝后不进入仓库流程、不生成退款指令）
  const lateInspection = await call(() => inspSvc.recordInspection({
    identity: IDENTITY_WAREHOUSE,
    returnId: r2.body.returnId,
    body: { eventId: 'E-rej-1', result: InspectionResult.PASS, version: e2Outcome.version },
    store,
    clock: () => new Date(T_168H),
  }));
  assert.equal(lateInspection.status, 200);
  assert.equal(lateInspection.body.lateEvent,true);
  assert.equal(lateInspection.body.status,ReturnStatus.REJECTED);
  assert.equal(lateInspection.body.version,e2Outcome.version);
  const audits=await store.listAudits(r2.body.returnId);
  assert.equal(audits.filter(x=>x.eventId==='E-rej-1' && x.lateEvent).length,1);
  const staleLate = await call(()=>inspSvc.recordInspection({identity:IDENTITY_WAREHOUSE,
    returnId:r2.body.returnId,body:{eventId:'E-rej-2',result:InspectionResult.PASS,version:e2Outcome.version-1},store}));
  assert.equal(staleLate.status,409);
  assert.equal(staleLate.body.error.code,ErrorCode.VERSION_CONFLICT.code);
  assert.equal((await store.getReturnById(r2.body.returnId)).status,ReturnStatus.REJECTED);

  // 跨买家访问他人订单行：404，且响应不泄露订单详情
  const cross = await call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER_2,
    headers: { 'Idempotency-Key': 'idem-tc7-cross' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base,
    clock,
  }));
  assert.equal(cross.status, ErrorCode.NOT_FOUND.http);
  const crossJson = JSON.stringify(cross.body);
  assert.equal(crossJson.includes(String(AMOUNT_FEN)), false);
  assert.equal(crossJson.includes(OL), false);

  t.diagnostic('TC7-B rejected ' + JSON.stringify({
    notSigned: { status: e1Outcome.status, reason: e1Outcome.solidified.reasonCode },
    notReturnable: { status: e2Outcome.status, reason: e2Outcome.solidified.reasonCode },
    lateInspection: lateInspection.status,
    crossBuyer: cross.status,
  }));
});

/* =========================================================================
 * TC7 主链路
 * ========================================================================= */

test('TC7 主链路：申请→outbox资格事件→T3消费进 WAIT_INSPECTION→验货(含重放)→过期/正确版本决策→金额与版本一致', async (t) => {
  const store = makeStore();
  const log = [];
  const now = (iso) => () => new Date(iso);

  /* ---------- 步骤 1：买家提交申请（可控时钟 167h） ---------- */
  const created = await call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER,
    headers: { 'Idempotency-Key': 'idem-701' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base,
    clock: now(T_167H),
  }));
  log.push({ step: 'create', status: created.status, body: created.body });

  assert.equal(created.status, 201);
  const returnId = created.body.returnId;
  assert.equal(created.body.status, ReturnStatus.CHECKING);
  assert.equal(created.body.version, INITIAL_VERSION);

  /* ---------- 步骤 2：初始事件投递，供 T3 消费 ---------- */
  const events0 = await store.listEventsByReturn(returnId);
  assert.equal(events0.length, 1, '只应投递一条初始资格检查事件');
  assert.equal(events0[0].eventType, consumer.ELIGIBILITY_EVENT_TYPE);
  assert.equal(events0[0].delivered, false);

  // 真实消费：outbox 事件 → T3 evaluate(submittedAt=167h) → 固化 → CHECKING→WAIT_INSPECTION
  const drain = await drainEligibility({ store, at: T_167H });
  assert.equal(drain.processed, 1, '应消费 1 条待投递资格事件');
  const outcome = drain.outcomes[0];
  assert.equal(outcome.returnId, returnId);
  assert.equal(outcome.action, 'APPLIED');
  log.push({
    step: 'eligibility@submittedAt',
    result: outcome.result,
    solidified: outcome.solidified,
    status: outcome.status,
    version: outcome.version,
  });

  // 资格结果按 returnId 固化且 eligible=true（申请时刻 167h 在 168h 窗口内）
  assert.equal(outcome.result.eligible, true);
  assert.equal(outcome.result.reasonCode, EligibilityReasonCode.ELIGIBLE);
  assert.equal(outcome.solidified.returnId, returnId);
  assert.equal(outcome.solidified.evaluatedAt, T_167H);
  assert.equal(outcome.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(outcome.version, INITIAL_VERSION + 1);
  assert.equal(store.events[0].delivered, true, '事件应被标记为已投递');

  const afterElig = await store.getReturnById(returnId);
  assert.equal(afterElig.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(afterElig.version, 2);
  assert.equal(afterElig.eligible, true);
  assert.equal(afterElig.eligibilityReasonCode, EligibilityReasonCode.ELIGIBLE);
  assert.equal(afterElig.eligibilityPolicyVersion, eligibility.ELIGIBILITY_POLICY_VERSION);
  assert.equal(afterElig.eligibilityEvaluatedAt, T_167H);
  assert.equal(afterElig.inspectionStartedAt, T_167H, '等待验货从进入 WAIT_INSPECTION 计时');
  assert.equal(afterElig.amountFen, AMOUNT_FEN);

  /* ---------- 步骤 3：消息重复 + 时钟推进到第 168 小时整 ---------- */
  // 3a) 重复投递同一初始事件（模拟消息重复）：不重复推进，不新增审计
  const auditsBeforeDup = (await store.listAudits(returnId)).length;
  assert.equal(auditsBeforeDup, 1, '资格推进写一条审计');
  const dupOutcome = await consumer.consumeReturnEligibility({
    store, returnId, clock: now(T_168H),
  });
  assert.equal(dupOutcome.action, 'DUPLICATE', '已离开 CHECKING 的申请重复消费应以 DUPLICATE 结束');
  assert.equal(dupOutcome.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(dupOutcome.version, 2, '重复消费不得推进 version');

  // 3b) 时钟推进到 168h 整：资格评估本身仍允许（AC-03），但已进入仓库流程不再迁移
  const snapshot = {
    orderLineId: OL,
    buyerId: BUYER_ID,
    amountFen: AMOUNT_FEN,
    signedAt: T_SIGN,
    returnable: true,
    snapshotAt: T_167H,
  };
  const at168 = eligibility.evaluate(snapshot, T_168H);
  assert.equal(at168.eligible, true, '第 168 小时整必须允许');
  assert.equal(at168.reasonCode, EligibilityReasonCode.ELIGIBLE);

  const at168Plus1ms = eligibility.evaluate(snapshot, '2025-01-08T00:00:00.001Z');
  assert.equal(at168Plus1ms.eligible, false);
  assert.equal(at168Plus1ms.reasonCode, EligibilityReasonCode.OUT_OF_WINDOW);

  const afterRepeat = await store.getReturnById(returnId);
  assert.equal(afterRepeat.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(afterRepeat.version, 2, '时钟推进与重复消费均不得推进版本');
  assert.equal((await store.listAudits(returnId)).length, auditsBeforeDup, '重复消费不得新增审计');

  /* ---------- 步骤 4：仓库验货 PASS（eventId=E-701, version=2），随后重放相同 eventId ---------- */
  const versionForInspection = afterRepeat.version;
  assert.equal(versionForInspection, 2);

  const inspection = await call(() => inspSvc.recordInspection({
    identity: IDENTITY_WAREHOUSE,
    returnId,
    body: { eventId: 'E-701', result: InspectionResult.PASS, version: versionForInspection },
    store,
    clock: now(T_168H),
  }));
  log.push({ step: 'inspection', status: inspection.status, body: inspection.body });

  assert.equal(inspection.status, 200);
  assert.equal(inspection.body.returnId, returnId);
  assert.equal(inspection.body.status, ReturnStatus.APPROVED);
  assert.equal(inspection.body.version, versionForInspection + 1);
  assert.equal(inspection.body.duplicate, undefined);

  const replay = await call(() => inspSvc.recordInspection({
    identity: IDENTITY_WAREHOUSE,
    returnId,
    body: { eventId: 'E-701', result: InspectionResult.PASS, version: versionForInspection },
    store,
    clock: now(T_168H),
  }));
  log.push({ step: 'inspection-replay', status: replay.status, body: replay.body });

  assert.equal(replay.status, 200, '重复验货事件不报错、不重复推进');
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.status, ReturnStatus.APPROVED);
  assert.equal(replay.body.version, inspection.body.version, '重复事件不得再次推进 version');

  const auditsAfterInspection = await store.listAudits(returnId);
  assert.equal(auditsAfterInspection.length, 2, '资格迁移 + 验货各一条审计，重放不新增');

  /* ---------- 步骤 5：客服基于过期 version 决策 → 409；再用正确版本决策 ---------- */
  // 决策接口只接受 REVIEW 前置状态，这里用另一张申请演示“验货不合格 → REVIEW → 决策”
  const store2 = makeStore();
  const created2 = await call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER,
    headers: { 'Idempotency-Key': 'idem-702' },
    body: { orderLineId: 'OL-203', reasonCode: ReturnReasonCode.DAMAGED },
    store: store2.base,
    clock: now(T_167H),
  }));
  assert.equal(created2.status, 201);
  const returnId2 = created2.body.returnId;
  const drain2 = await drainEligibility({ store: store2, at: T_167H });
  assert.equal(drain2.outcomes[0].status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(drain2.outcomes[0].version, 2);

  // 验货 FAIL → REVIEW（version 2 → 3）
  const failInspection = await call(() => inspSvc.recordInspection({
    identity: IDENTITY_WAREHOUSE,
    returnId: returnId2,
    body: { eventId: 'E-702', result: InspectionResult.FAIL, version: 2 },
    store: store2,
    clock: now(T_168H),
  }));
  assert.equal(failInspection.status, 200);
  assert.equal(failInspection.body.status, ReturnStatus.REVIEW);
  assert.equal(failInspection.body.version, 3);

  // 过期版本（version=2）客服决策：409 VERSION_CONFLICT，不覆盖
  const staleDecision = await call(() => inspSvc.recordDecision({
    identity: IDENTITY_CS,
    returnId: returnId2,
    body: { decision: CustomerDecision.APPROVE, reason: '过期版本不应生效', version: 2, eventId: 'D-702-stale' },
    store: store2,
    clock: now(T_168H),
  }));
  log.push({ step: 'decision-stale', status: staleDecision.status, body: staleDecision.body });

  assert.equal(staleDecision.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal(staleDecision.body.error.code, ErrorCode.VERSION_CONFLICT.code);
  const afterStale = await store2.getReturnById(returnId2);
  assert.equal(afterStale.status, ReturnStatus.REVIEW, '过期版本不得覆盖/推进状态');
  assert.equal(afterStale.version, 3);
  assert.ok(!(await store2.listAuditEventIds(returnId2)).includes('D-702-stale'), '冲突事件不得占用 eventId');

  // 正确版本（version=3）客服批准：成功推进到 APPROVED
  const decision = await call(() => inspSvc.recordDecision({
    identity: IDENTITY_CS,
    returnId: returnId2,
    body: { decision: CustomerDecision.APPROVE, reason: '  验货视频确认商品完好  ', version: 3, eventId: 'D-702' },
    store: store2,
    clock: now(T_168H),
  }));
  log.push({ step: 'decision', status: decision.status, body: decision.body });

  assert.equal(decision.status, 200);
  assert.equal(decision.body.returnId, returnId2);
  assert.equal(decision.body.status, ReturnStatus.APPROVED);
  assert.equal(decision.body.version, 4);
  const audits2 = await store2.listAudits(returnId2);
  assert.equal(audits2[audits2.length - 1].reason, '验货视频确认商品完好', '依据去首尾空白入库');
  assert.equal(audits2[audits2.length - 1].operatorId, 'cs-1');

  // 决策重放不重复推进
  const decisionReplay = await call(() => inspSvc.recordDecision({
    identity: IDENTITY_CS,
    returnId: returnId2,
    body: { decision: CustomerDecision.APPROVE, reason: '  验货视频确认商品完好  ', version: 3, eventId: 'D-702' },
    store: store2,
    clock: now(T_168H),
  }));
  assert.equal(decisionReplay.status, 200);
  assert.equal(decisionReplay.body.duplicate, true);
  assert.equal(decisionReplay.body.version, 4);

  /* ---------- 步骤 6：金额与版本一致性、未生成退款指令 ---------- */
  const final1 = await store.getReturnById(returnId);
  const final2 = await store2.getReturnById(returnId2);
  assert.equal(final1.amountFen, AMOUNT_FEN, '金额始终为服务端快照 12900 分');
  assert.equal(final1.status, ReturnStatus.APPROVED);
  assert.equal(final1.version, 3);
  assert.equal(final2.amountFen, AMOUNT_FEN);
  assert.equal(final2.status, ReturnStatus.APPROVED);
  assert.equal(final2.version, 4);

  // 不出现客户端金额注入（申请接口拒绝 amountFen）
  const inject = await call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER,
    headers: { 'Idempotency-Key': 'idem-701-inject' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE, amountFen: 1 },
    store: store.base,
    clock: now(T_167H),
  }));
  assert.equal(inject.status, ErrorCode.AMOUNT_NOT_ALLOWED.http);
  assert.equal(inject.body.error.code, ErrorCode.AMOUNT_NOT_ALLOWED.code);

  // 未批准前不生成退款指令；批准后无 M4 参与也不得自动推进到 REFUNDING/REFUNDED
  assert.equal(final1.status, ReturnStatus.APPROVED, '无退款模块参与时不得自动进入 REFUNDING/REFUNDED');
  assert.notEqual(final1.status, ReturnStatus.REFUNDED);
  assert.equal(final2.status, ReturnStatus.APPROVED);

  // 跨模块传递的 returnId / amountFen 一致
  assert.equal(inspection.body.returnId, returnId);
  assert.equal(decision.body.returnId, returnId2);
  assert.equal(afterElig.amountFen, AMOUNT_FEN);
  assert.equal(final2.amountFen, final1.amountFen);

  // HTTP 层同样保持身份顺序与字段一致（仓库提交验货走适配层；重放去重）
  const handler = httpInsp.makeInspectionHandler({ store: store2, clock: now(T_168H), resolveIdentity: () => IDENTITY_WAREHOUSE });
  const httpRes = await handler({ params: { id: returnId2 }, body: { eventId: 'E-702', result: InspectionResult.FAIL, version: 3 }, headers: {} });
  assert.equal(httpRes.status, 200);
  const httpBody = JSON.parse(httpRes.body);
  assert.equal(httpBody.duplicate, true, 'HTTP 层重放同一验货事件仍应去重');

  t.diagnostic('TC7 evidence ' + JSON.stringify({
    returnId,
    amountFen: final1.amountFen,
    finalStatus: final1.status,
    finalVersion: final1.version,
    returnId2,
    finalStatus2: final2.status,
    finalVersion2: final2.version,
    log: log.slice(0, 6),
  }));
});

/* =========================================================================
 * TC7-C：异常与权限
 * ========================================================================= */

test('TC7-C R7/R1 异常处理：缺身份 401、角色不符 403、同键同参重放不重复建单', async (t) => {
  const store = makeStore();
  const now = () => new Date(T_167H);

  // 缺身份 → 401
  const noIdentity = await call(() => appSvc.createReturn({
    identity: null,
    headers: { 'Idempotency-Key': 'idem-703' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base,
    clock: now,
  }));
  assert.equal(noIdentity.status, ErrorCode.UNAUTHORIZED.http);
  assert.equal(noIdentity.body.error.code, ErrorCode.UNAUTHORIZED.code);

  // 仓库角色调用买家申请接口 → 403
  const wrongRole = await call(() => appSvc.createReturn({
    identity: IDENTITY_WAREHOUSE,
    headers: { 'Idempotency-Key': 'idem-704' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base,
    clock: now,
  }));
  assert.equal(wrongRole.status, ErrorCode.FORBIDDEN_ROLE.http);
  assert.equal(wrongRole.body.error.code, ErrorCode.FORBIDDEN_ROLE.code);

  // 首次申请 + 同键同参重放：复用同一 returnId，不新增记录/事件
  const first = await call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER,
    headers: { 'Idempotency-Key': 'idem-705' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base,
    clock: now,
  }));
  assert.equal(first.status, 201);

  const replay = await call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER,
    headers: { 'Idempotency-Key': 'idem-705' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base,
    clock: now,
  }));
  assert.equal(replay.status, 201);
  assert.equal(replay.body.returnId, first.body.returnId);
  assert.equal(store.returnsById.size, 1, '重放不得新增退货单');
  assert.equal((await store.listEventsByReturn(first.body.returnId)).length, 1, '重放不得新增事件');

  // 同键异参 → 409
  const conflict = await call(() => appSvc.createReturn({
    identity: IDENTITY_BUYER,
    headers: { 'Idempotency-Key': 'idem-705' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.OTHER },
    store: store.base,
    clock: now,
  }));
  assert.equal(conflict.status, ErrorCode.IDEMPOTENCY_CONFLICT.http);
  assert.equal(conflict.body.error.code, ErrorCode.IDEMPOTENCY_CONFLICT.code);

  // 客服不能通过 M3 接口标记支付成功（无该能力；调用决定接口但非 REVIEW 状态应 409）
  const csMarkPaid = await call(() => inspSvc.recordDecision({
    identity: IDENTITY_CS,
    returnId: first.body.returnId,
    body: { decision: CustomerDecision.APPROVE, reason: '代标记支付成功', version: 1, eventId: 'D-705' },
    store,
    clock: now,
  }));
  assert.equal(csMarkPaid.status, ErrorCode.INVALID_TRANSITION.http);
  const stillChecking = await store.getReturnById(first.body.returnId);
  assert.equal(stillChecking.status, ReturnStatus.CHECKING, '客服操作不得改变未到 REVIEW 的申请');
  assert.equal(stillChecking.version, INITIAL_VERSION);

  t.diagnostic('TC7-C errors ' + JSON.stringify({
    noIdentity: noIdentity.status,
    wrongRole: wrongRole.status,
    replaySameId: replay.body.returnId === first.body.returnId,
    conflict: conflict.status,
    csDecisionOnChecking: csMarkPaid.status,
  }));
});
