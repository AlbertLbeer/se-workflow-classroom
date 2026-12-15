/*
 * T20 / TC7 集成测试 —— 申请(T2) → 资格(T3) → 验货与决策(T4) 联调
 * 需求：R1、R2、R3、R7、R8；验收：TC7、AC-01/02/03/04/05/06
 *
 * 隔离：内存持久层（无 DB、无网络）、可控时钟、纯 node:test / node:assert。
 * 固定买家 buyer-1，订单行 OL-200：amountFen=12900、签收于 167h 前、returnable=true。
 *
 * 缺口说明：前置交付未提供资格事件消费器；本文件以 store 幂等写 + T3 纯函数模拟
 * 消费（drainEligibility），仅用于验证接口与数据传递。最终归属任务待负责人确认。
 *
 * 运行：node --test checks/integration/TC7.applicationEligibilityInspectionDecision.case.mjs
 * 依赖 Node >= 18 内置 node:test，无新增第三方依赖。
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
const inspSvc = require(path.join(ROOT, 'src', 'application', 'inspectionDecisionService.js'));
const httpInsp = require(path.join(ROOT, 'src', 'api', 'httpInspectionDecisionHandler.js'));
const { InMemoryInspectionStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryInspectionStore.js'));

const {
  ReturnStatus, ReturnReasonCode, EligibilityReasonCode,
  InspectionResult, CustomerDecision, ErrorCode, INITIAL_VERSION,
} = contract;

/* ===================== 固定数据与身份 ===================== */

const BUYER_ID = 'buyer-1';
const OL = 'OL-200';
const AMOUNT_FEN = 12900;
const POLICY_VERSION = 'POL-1.0';
const T_SIGN = '2025-01-01T00:00:00.000Z';
const T_167H = new Date(Date.parse(T_SIGN) + 167 * 3600000).toISOString();
const T_168H = '2025-01-08T00:00:00.000Z';

const ID_BUYER = { userId: BUYER_ID, roles: ['BUYER'] };
const ID_BUYER_2 = { userId: 'buyer-2', roles: ['BUYER'] };
const ID_WH = { userId: 'wh-1', roles: ['WAREHOUSE'] };
const ID_CS = { userId: 'cs-1', roles: ['CUSTOMER_SERVICE'] };

const line = (orderLineId, over) => Object.assign({
  orderLineId, buyerId: BUYER_ID, amountFen: AMOUNT_FEN,
  signedAt: T_SIGN, returnable: true, policyVersion: POLICY_VERSION,
}, over || {});

function makeStore() {
  return new InMemoryInspectionStore({
    seedOrderLines: [
      line(OL),
      line('OL-201', { amountFen: 5000, signedAt: null }),
      line('OL-202', { amountFen: 8800, returnable: false }),
      line('OL-203'),
    ],
  });
}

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

const at = (iso) => () => new Date(iso);

/** 测试内资格消费适配：读取 outbox 事件 → T3 evaluate(submittedAt) → 固化并迁移 CHECKING→WAIT_INSPECTION/REJECTED */
async function drainEligibility({ store, submittedAt }) {
  const outcomes = [];
  for (const evt of store.events) {
    if (evt.delivered) continue;
    if (evt.eventType !== 'RETURN_ELIGIBILITY_CHECK_REQUESTED') continue;
    const rec = await store.getReturnById(evt.returnId);
    if (!rec || rec.status !== ReturnStatus.CHECKING) {
      outcomes.push({ returnId: evt.returnId, action: 'DUPLICATE', status: rec?.status, version: rec?.version });
      continue;
    }
    const result = eligibility.evaluate({
      orderLineId: rec.orderLineId, buyerId: rec.buyerId, amountFen: rec.amountFen,
      signedAt: rec.signedAt, returnable: rec.returnable, snapshotAt: submittedAt,
    }, submittedAt);
    const solidified = eligibility.solidifyEligibilityResult(result, rec.returnId, submittedAt);
    const toStatus = eligibility.suggestedNextStatus(result, ReturnStatus);
    assert.ok(eligibility !== null && eligibility.mayEnterWarehouseFlow(result) === (toStatus === ReturnStatus.WAIT_INSPECTION));
    const patch = {
      eligible: result.eligible,
      eligibilityReasonCode: result.reasonCode,
      eligibilityPolicyVersion: result.policyVersion,
      eligibilityEvaluatedAt: submittedAt,
    };
    if (toStatus === ReturnStatus.WAIT_INSPECTION) {
      patch.inspectionStartedAt = submittedAt;
      patch.nextAction = contract.NextAction.WAIT_INSPECTION;
    } else {
      patch.nextAction = contract.NextAction.REJECTED;
    }
    const updated = await store.transition({
      returnId: rec.returnId,
      expectedVersion: rec.version,
      expectedStatus: ReturnStatus.CHECKING,
      toStatus,
      patch,
      audit: {
        operatorId: 'SYSTEM_ELIGIBILITY',
        businessAt: submittedAt,
        fromStatus: ReturnStatus.CHECKING,
        toStatus,
        reason: result.reasonCode,
        requestId: `ELIG-${rec.returnId}`,
        evidenceRef: `eligibility:${result.reasonCode}@${submittedAt}`,
      },
    });
    evt.delivered = true;
    outcomes.push({
      returnId: rec.returnId, action: 'APPLIED', result, solidified,
      status: updated.status, version: updated.version,
    });
  }
  return { processed: outcomes.filter((o) => o.action === 'APPLIED').length, outcomes };
}

/* ===================== TC7-A：168h 边界（T3 纯函数） ===================== */

test('TC7-A AC-03: 签收后第 168 小时整允许，多 1 毫秒拒绝', (t) => {
  const snapshot = {
    orderLineId: OL, buyerId: BUYER_ID, amountFen: AMOUNT_FEN,
    signedAt: T_SIGN, returnable: true, snapshotAt: T_167H,
  };
  const ok = eligibility.evaluate(snapshot, T_168H);
  assert.deepEqual(ok, {
    eligible: true,
    reasonCode: EligibilityReasonCode.ELIGIBLE,
    policyVersion: eligibility.ELIGIBILITY_POLICY_VERSION,
  });
  const over = eligibility.evaluate(snapshot, '2025-01-08T00:00:00.001Z');
  assert.equal(over.eligible, false);
  assert.equal(over.reasonCode, EligibilityReasonCode.OUT_OF_WINDOW);
  const solid = eligibility.solidifyEligibilityResult(ok, 'RET-TEST-1', T_168H);
  assert.equal(solid.returnId, 'RET-TEST-1');
  assert.equal(solid.eligible, true);
  assert.equal(solid.evaluatedAt, T_168H);
  t.diagnostic('TC7-A ' + JSON.stringify({ ok, over }));
});

/* ===================== TC7-B：拒绝不进入仓库流程；跨买家 404 ===================== */

test('TC7-B AC-04/AC-02 未签收、不可退拒绝且不进入仓库流程；跨买家 404', async (t) => {
  const store = makeStore();
  const createFor = (orderLineId, key) => call(() => appSvc.createReturn({
    identity: ID_BUYER, headers: { 'Idempotency-Key': key },
    body: { orderLineId, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base, clock: at(T_167H),
  }));

  const r1 = await createFor('OL-201', 'idem-tc7-b1');
  assert.equal(r1.status, 201);
  const r2 = await createFor('OL-202', 'idem-tc7-b2');
  assert.equal(r2.status, 201);
  const drain = await drainEligibility({ store, submittedAt: T_167H });
  assert.equal(drain.processed, 2);
  const o1 = drain.outcomes.find((o) => o.returnId === r1.body.returnId);
  const o2 = drain.outcomes.find((o) => o.returnId === r2.body.returnId);
  assert.equal(o1.solidified.reasonCode, EligibilityReasonCode.NOT_SIGNED);
  assert.equal(o1.result.eligible, false);
  assert.equal(o1.status, ReturnStatus.REJECTED);
  assert.equal(eligibility.mayCreateRefundInstruction(o1.result), false);
  assert.equal(o2.solidified.reasonCode, EligibilityReasonCode.PRODUCT_NOT_RETURNABLE);
  assert.equal(o2.status, ReturnStatus.REJECTED);
  assert.equal(eligibility.mayCreateRefundInstruction(o2.result), false);
  const e1 = await store.getReturnById(r1.body.returnId);
  assert.equal(e1.eligible, false);
  assert.equal(e1.eligibilityReasonCode, EligibilityReasonCode.NOT_SIGNED);

  // 已拒绝的申请不接受仓库推进：终态迟到仅审计，过期版本 409
  const late = await call(() => inspSvc.recordInspection({
    identity: ID_WH, returnId: r2.body.returnId,
    body: { eventId: 'E-rej-1', result: InspectionResult.PASS, version: o2.version },
    store, clock: at(T_168H),
  }));
  assert.equal(late.status, 200);
  assert.equal(late.body.lateEvent, true);
  assert.equal(late.body.status, ReturnStatus.REJECTED);
  assert.equal(late.body.version, o2.version);
  const audits = await store.listAudits(r2.body.returnId);
  assert.equal(audits.filter((x) => x.eventId === 'E-rej-1' && x.lateEvent).length, 1);
  const staleLate = await call(() => inspSvc.recordInspection({
    identity: ID_WH, returnId: r2.body.returnId,
    body: { eventId: 'E-rej-2', result: InspectionResult.PASS, version: o2.version - 1 },
    store, clock: at(T_168H),
  }));
  assert.equal(staleLate.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal((await store.getReturnById(r2.body.returnId)).status, ReturnStatus.REJECTED);

  // 跨买家访问他人订单行：404 且不泄露订单详情
  const cross = await call(() => appSvc.createReturn({
    identity: ID_BUYER_2, headers: { 'Idempotency-Key': 'idem-tc7-cross' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base, clock: at(T_167H),
  }));
  assert.equal(cross.status, ErrorCode.NOT_FOUND.http);
  const crossJson = JSON.stringify(cross.body);
  assert.equal(crossJson.includes(String(AMOUNT_FEN)), false);
  assert.equal(crossJson.includes(OL), false);

  t.diagnostic('TC7-B ' + JSON.stringify({ notSigned: o1.status, notReturnable: o2.status, cross: cross.status }));
});

/* ===================== TC7 主链路 ===================== */

test('TC7 主链路：申请→资格固化→验货(含重放)→过期/正确版本决策→金额与版本一致', async (t) => {
  const store = makeStore();
  assert.equal(ReturnReasonCode.QUALITY_ISSUE, 'QUALITY_ISSUE');
  const log = [];

  /* 1) 买家提交申请 */
  const created = await call(() => appSvc.createReturn({
    identity: ID_BUYER, headers: { 'Idempotency-Key': 'idem-701' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base, clock: at(T_168H),
  }));
  log.push({ step: 'create', status: created.status, body: created.body });
  assert.equal(created.status, 201);
  const returnId = created.body.returnId;
  assert.equal(created.body.status, ReturnStatus.CHECKING);
  assert.equal(created.body.version, INITIAL_VERSION);

  /* 2) 初始事件投递 + 资格评估移交 */
  const events0 = await store.listEventsByReturn(returnId);
  assert.equal(events0.length, 1, '只应投递一条初始资格检查事件');
  assert.equal(events0[0].eventType, 'RETURN_ELIGIBILITY_CHECK_REQUESTED');
  assert.equal(events0[0].delivered, false);

  const drain = await drainEligibility({ store, submittedAt: T_168H });
  assert.equal(drain.processed, 1, '应消费 1 条待投递资格事件');
  const outcome = drain.outcomes[0];
  assert.equal(outcome.returnId, returnId);
  assert.equal(outcome.result.eligible, true);
  assert.equal(outcome.result.reasonCode, EligibilityReasonCode.ELIGIBLE);
  assert.equal(outcome.solidified.returnId, returnId);
  assert.equal(outcome.solidified.evaluatedAt, T_168H);
  assert.equal(outcome.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(outcome.version, INITIAL_VERSION + 1);
  assert.equal(store.events[0].delivered, true);
  log.push({ step: 'eligibility', result: outcome.result, status: outcome.status, version: outcome.version });

  const afterElig = await store.getReturnById(returnId);
  assert.equal(afterElig.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(afterElig.version, 2);
  assert.equal(afterElig.eligible, true);
  assert.equal(afterElig.eligibilityReasonCode, EligibilityReasonCode.ELIGIBLE);
  assert.equal(afterElig.eligibilityPolicyVersion, eligibility.ELIGIBILITY_POLICY_VERSION);
  assert.equal(afterElig.eligibilityEvaluatedAt, T_168H);
  assert.equal(afterElig.inspectionStartedAt, T_168H, '等待验货从进入 WAIT_INSPECTION 计时');
  assert.equal(afterElig.amountFen, AMOUNT_FEN);

  /* 3) 重复投递 + 时钟推进到 168h 整 */
  const auditsBeforeDup = (await store.listAudits(returnId)).length;
  assert.equal(auditsBeforeDup, 1);
  const drained = await drainEligibility({ store, submittedAt: T_168H });
  assert.deepEqual(drained.outcomes, [], '正常重复扫描已交付事件，队列为空');
  // 显式模拟中间件重复投递同一消息。
  store.events.push({...store.events[0], delivered:false});
  const dup = await drainEligibility({ store, submittedAt: T_168H });
  assert.equal(dup.processed, 0, '已离开 CHECKING 的申请不再推进');
  assert.equal(dup.outcomes[0].action, 'DUPLICATE');
  assert.equal(dup.outcomes[0].version, 2);

  const snapshot = {
    orderLineId: OL, buyerId: BUYER_ID, amountFen: AMOUNT_FEN,
    signedAt: T_SIGN, returnable: true, snapshotAt: T_167H,
  };
  const at168 = eligibility.evaluate(snapshot, T_168H);
  assert.equal(at168.eligible, true, '第 168 小时整必须允许');
  assert.equal(eligibility.evaluate(snapshot, '2025-01-08T00:00:00.001Z').reasonCode, EligibilityReasonCode.OUT_OF_WINDOW);

  const afterRepeat = await store.getReturnById(returnId);
  assert.equal(afterRepeat.status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(afterRepeat.version, 2, '重复消费与时钟推进均不得推进版本');
  assert.equal((await store.listAudits(returnId)).length, auditsBeforeDup);

  /* 4) 仓库验货 PASS（eventId=E-701, version=2）并重放 */
  assert.equal(afterRepeat.version, 2);
  const inspection = await call(() => inspSvc.recordInspection({
    identity: ID_WH, returnId,
    body: { eventId: 'E-701', result: InspectionResult.PASS, version: 2 },
    store, clock: at(T_168H),
  }));
  log.push({ step: 'inspection', status: inspection.status, body: inspection.body });
  assert.equal(inspection.status, 200);
  assert.equal(inspection.body.returnId, returnId);
  assert.equal(inspection.body.status, ReturnStatus.APPROVED);
  assert.equal(inspection.body.version, 3);
  assert.equal(inspection.body.duplicate, undefined);

  const replay = await call(() => inspSvc.recordInspection({
    identity: ID_WH, returnId,
    body: { eventId: 'E-701', result: InspectionResult.PASS, version: 2 },
    store, clock: at(T_168H),
  }));
  log.push({ step: 'inspection-replay', status: replay.status, body: replay.body });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.status, ReturnStatus.APPROVED);
  assert.equal(replay.body.version, 3, '重复事件不得再次推进 version');
  assert.equal((await store.listAudits(returnId)).length, 2, '资格迁移 + 验货各一条审计，重放不新增');

  /* 5) 客服决策：过期 version 409，正确 version 成功（另起一单走 FAIL→REVIEW） */
  const store2 = makeStore();
  const created2 = await call(() => appSvc.createReturn({
    identity: ID_BUYER, headers: { 'Idempotency-Key': 'idem-702' },
    body: { orderLineId: 'OL-203', reasonCode: ReturnReasonCode.DAMAGED },
    store: store2.base, clock: at(T_167H),
  }));
  assert.equal(created2.status, 201);
  const returnId2 = created2.body.returnId;
  const drain2 = await drainEligibility({ store: store2, submittedAt: T_167H });
  assert.equal(drain2.outcomes[0].status, ReturnStatus.WAIT_INSPECTION);
  assert.equal(drain2.outcomes[0].version, 2);

  const failInspection = await call(() => inspSvc.recordInspection({
    identity: ID_WH, returnId: returnId2,
    body: { eventId: 'E-702', result: InspectionResult.FAIL, version: 2 },
    store: store2, clock: at(T_168H),
  }));
  assert.equal(failInspection.status, 200);
  assert.equal(failInspection.body.status, ReturnStatus.REVIEW);
  assert.equal(failInspection.body.version, 3);

  const staleDecision = await call(() => inspSvc.recordDecision({
    identity: ID_CS, returnId: returnId2,
    body: { decision: CustomerDecision.APPROVE, reason: '过期版本不应生效', version: 2, eventId: 'D-702-stale' },
    store: store2, clock: at(T_168H),
  }));
  log.push({ step: 'decision-stale', status: staleDecision.status, body: staleDecision.body });
  assert.equal(staleDecision.status, ErrorCode.VERSION_CONFLICT.http);
  assert.equal(staleDecision.body.error.code, ErrorCode.VERSION_CONFLICT.code);
  const afterStale = await store2.getReturnById(returnId2);
  assert.equal(afterStale.status, ReturnStatus.REVIEW, '过期版本不得覆盖/推进状态');
  assert.equal(afterStale.version, 3);
  assert.ok(!(await store2.listAuditEventIds(returnId2)).includes('D-702-stale'), '冲突事件不得占用 eventId');

  const decision = await call(() => inspSvc.recordDecision({
    identity: ID_CS, returnId: returnId2,
    body: { decision: CustomerDecision.APPROVE, reason: '  验货视频确认商品完好  ', version: 3, eventId: 'D-702' },
    store: store2, clock: at(T_168H),
  }));
  log.push({ step: 'decision', status: decision.status, body: decision.body });
  assert.equal(decision.status, 200);
  assert.equal(decision.body.returnId, returnId2);
  assert.equal(decision.body.status, ReturnStatus.APPROVED);
  assert.equal(decision.body.version, 4);
  const audits2 = await store2.listAudits(returnId2);
  assert.equal(audits2.at(-1).reason, '验货视频确认商品完好', '依据去首尾空白入库');
  assert.equal(audits2.at(-1).operatorId, 'cs-1');

  const decisionReplay = await call(() => inspSvc.recordDecision({
    identity: ID_CS, returnId: returnId2,
    body: { decision: CustomerDecision.APPROVE, reason: '  验货视频确认商品完好  ', version: 3, eventId: 'D-702' },
    store: store2, clock: at(T_168H),
  }));
  assert.equal(decisionReplay.status, 200);
  assert.equal(decisionReplay.body.duplicate, true);
  assert.equal(decisionReplay.body.version, 4);

  /* 6) 金额与版本一致性、未生成退款指令 */
  const final1 = await store.getReturnById(returnId);
  const final2 = await store2.getReturnById(returnId2);
  assert.equal(final1.amountFen, AMOUNT_FEN, '金额始终为服务端快照 12900 分');
  assert.equal(final1.status, ReturnStatus.APPROVED);
  assert.equal(final1.version, 3);
  assert.equal(final2.amountFen, AMOUNT_FEN);
  assert.equal(final2.status, ReturnStatus.APPROVED);
  assert.equal(final2.version, 4);

  const inject = await call(() => appSvc.createReturn({
    identity: ID_BUYER, headers: { 'Idempotency-Key': 'idem-701-inject' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE, amountFen: 1 },
    store: store.base, clock: at(T_167H),
  }));
  assert.equal(inject.status, ErrorCode.AMOUNT_NOT_ALLOWED.http);
  assert.equal(inject.body.error.code, ErrorCode.AMOUNT_NOT_ALLOWED.code);

  assert.equal(final1.status, ReturnStatus.APPROVED, '无退款模块参与时不得自动进入 REFUNDING/REFUNDED');
  assert.notEqual(final1.status, ReturnStatus.REFUNDED);
  assert.equal(inspection.body.returnId, returnId);
  assert.equal(decision.body.returnId, returnId2);

  const handler = httpInsp.makeInspectionHandler({ store: store2, clock: at(T_168H), resolveIdentity: () => ID_WH });
  const httpRes = await handler({ params: { id: returnId2 }, body: { eventId: 'E-702', result: InspectionResult.FAIL, version: 3 }, headers: {} });
  assert.equal(httpRes.status, 200);
  assert.equal(JSON.parse(httpRes.body).duplicate, true, 'HTTP 层重放同一验货事件仍应去重');

  t.diagnostic('TC7 evidence ' + JSON.stringify({
    returnId, amountFen: final1.amountFen, status: final1.status, version: final1.version,
    returnId2, status2: final2.status, version2: final2.version, log,
  }));
});

/* ===================== TC7-C：异常与权限 ===================== */

test('TC7-C R7/R1 异常处理：401/403/404、同键同参重放、异参 409、客服越权无支付成功能力', async (t) => {
  const store = makeStore();

  const noIdentity = await call(() => appSvc.createReturn({
    identity: null, headers: { 'Idempotency-Key': 'idem-703' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base, clock: at(T_167H),
  }));
  assert.equal(noIdentity.status, ErrorCode.UNAUTHORIZED.http);
  assert.equal(noIdentity.body.error.code, ErrorCode.UNAUTHORIZED.code);

  const wrongRole = await call(() => appSvc.createReturn({
    identity: ID_WH, headers: { 'Idempotency-Key': 'idem-704' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base, clock: at(T_167H),
  }));
  assert.equal(wrongRole.status, ErrorCode.FORBIDDEN_ROLE.http);
  assert.equal(wrongRole.body.error.code, ErrorCode.FORBIDDEN_ROLE.code);

  const first = await call(() => appSvc.createReturn({
    identity: ID_BUYER, headers: { 'Idempotency-Key': 'idem-705' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base, clock: at(T_167H),
  }));
  assert.equal(first.status, 201);

  const replay = await call(() => appSvc.createReturn({
    identity: ID_BUYER, headers: { 'Idempotency-Key': 'idem-705' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.QUALITY_ISSUE },
    store: store.base, clock: at(T_167H),
  }));
  assert.equal(replay.status, 201);
  assert.equal(replay.body.returnId, first.body.returnId);
  assert.equal(store.returnsById.size, 1, '重放不得新增退货单');
  assert.equal((await store.listEventsByReturn(first.body.returnId)).length, 1, '重放不得新增事件');

  const conflict = await call(() => appSvc.createReturn({
    identity: ID_BUYER, headers: { 'Idempotency-Key': 'idem-705' },
    body: { orderLineId: OL, reasonCode: ReturnReasonCode.OTHER },
    store: store.base, clock: at(T_167H),
  }));
  assert.equal(conflict.status, ErrorCode.IDEMPOTENCY_CONFLICT.http);
  assert.equal(conflict.body.error.code, ErrorCode.IDEMPOTENCY_CONFLICT.code);

  // 客服对非 REVIEW 状态调用决策：前置状态不符 → 409 INVALID_TRANSITION；申请保持 CHECKING
  const csMarkPaid = await call(() => inspSvc.recordDecision({
    identity: ID_CS, returnId: first.body.returnId,
    body: { decision: CustomerDecision.APPROVE, reason: '代标记支付成功', version: 1, eventId: 'D-705' },
    store, clock: at(T_167H),
  }));
  assert.equal(csMarkPaid.status, ErrorCode.INVALID_TRANSITION.http);
  assert.equal(csMarkPaid.body.error.code, ErrorCode.INVALID_TRANSITION.code);
  const still = await store.getReturnById(first.body.returnId);
  assert.equal(still.status, ReturnStatus.CHECKING, '客服操作不得改变未到 REVIEW 的申请');
  assert.equal(still.version, INITIAL_VERSION);
  assert.equal((await store.listAuditEventIds(first.body.returnId)).includes('D-705'), false);

  t.diagnostic('TC7-C ' + JSON.stringify({
    noIdentity: noIdentity.status, wrongRole: wrongRole.status,
    replaySameId: replay.body.returnId === first.body.returnId,
    conflict: conflict.status, csDecision: csMarkPaid.status,
  }));
});
