/*
 * M1/M2 资格检查事件消费器（outbox → T3 资格评估 → 固化 → 状态推进）(T20 补充)
 *
 * 背景：T2 只负责把 RETURN_ELIGIBILITY_CHECK_REQUESTED 写入 outbox，T3 只提供纯函数 evaluate/solidify。
 * 此前 TC7 由测试内桥接器直接调 evaluate 并 store.transition，既绕过了事件交接，
 * 也在 submittedAt=167h 时就把单子推进到 WAIT_INSPECTION。本消费器把“消费初始事件 → 评估
 * → 固化资格结果 → 条件更新”收敛为真实模块，供集成测试与后续任务复用。
 *
 * 语义（对齐 T1 契约与 R2）：
 *  - 资格以“申请时刻 submittedAt + 订单快照”评估，与事件消费时刻无关（纯函数 evaluate(snapshot, submittedAt)）。
 *  - 仅当事件已投递且申请未被处理过（仍为 CHECKING 且无 eligibilityReasonCode）才推进。
 *  - 幂等：同一 returnId 的初始事件重复投递不重复推进，不回退状态，不新增审计。
 *  - eligible=true → WAIT_INSPECTION（并写 inspectionStartedAt/updatedAt 供 14 天超时计时）；
 *    eligible=false → REJECTED；两种都按 returnId 固化 eligible/reasonCode/policyVersion/evaluatedAt。
 *  - 迟到事件（申请已离开 CHECKING，例如因时钟推进被人工/其它路径处理）只追加审计，不迁移。
 *  - 每次状态变化基于 version 条件更新；版本过期返回 409 语义由 store 抛出，本层转成失败条目而非静默覆盖。
 */

'use strict';

const path = require('path');
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));
const eligibility = require(path.join(__dirname, '..', 'return_eligibility_evaluator.js'));

const { ReturnStatus, INITIAL_VERSION } = contract;

const ELIGIBILITY_EVENT_TYPE = 'RETURN_ELIGIBILITY_CHECK_REQUESTED';

function clone(v) {
  return v && typeof v === 'object' ? { ...v } : v;
}

/**
 * 由申请记录构造 T3 需要的订单行快照（不引入客户端金额）。
 * amountFen 仅作既有快照数据，不参与资格阈值。
 */
function buildSnapshot(record) {
  return {
    orderLineId: record.orderLineId,
    buyerId: record.buyerId,
    amountFen: record.amountFen,
    signedAt: record.signedAt === undefined ? null : record.signedAt,
    returnable: record.returnable === true,
    snapshotAt: record.submittedAt,
  };
}

/**
 * 评估单个申请并返回 { result, solidified, nextStatus }（纯计算，不写库）。
 * evaluatedAt 取事件消费时刻（可控时钟），submittedAt 不变，符合 R2 纯函数语义。
 */
function evaluateReturn({ record, evaluatedAt }) {
  const snapshot = buildSnapshot(record);
  const result = eligibility.evaluate(snapshot, record.submittedAt);
  const solidified = eligibility.solidifyEligibilityResult(result, record.returnId, evaluatedAt);
  const nextStatus = eligibility.suggestedNextStatus(result, ReturnStatus);
  return { result, solidified, nextStatus };
}

/** 找出某申请尚未交付的资格检查事件 */
async function listPendingEligibilityEvents(store) {
  const rows = store.events || [];
  return rows.filter(
    (e) => e && e.eventType === ELIGIBILITY_EVENT_TYPE && e.delivered !== true
  );
}

/** 幂等键：同一 returnId 只允许一次初始资格推进 */
function eligibilityEventId(returnId) {
  return `ELIG-${returnId}`;
}

/**
 * 消费一条资格检查事件。
 *
 * @returns {Promise<{returnId:string, action:'APPLIED'|'DUPLICATE'|'LATE'|'CONFLICT', status?:string, version?:number}>}
 */
async function consumeEvent({ store, event, evaluatedAt, clock, transition }) {
  const returnId = event.returnId;
  const record = await store.getReturnById(returnId);
  if (!record) {
    return { returnId, action: 'CONFLICT', reason: 'RETURN_NOT_FOUND' };
  }

  // 已经处理过（事件被重复投递）：不重复推进，不回退
  if (record.status !== ReturnStatus.CHECKING || record.eligibilityReasonCode !== undefined) {
    return { returnId, action: 'DUPLICATE', status: record.status, version: record.version };
  }

  const nowIso = evaluatedAt || (clock ? new Date(clock()).toISOString() : record.submittedAt);
  const { result, solidified, nextStatus } = evaluateReturn({ record, evaluatedAt: nowIso });

  const patch = {
    eligible: solidified.eligible,
    eligibilityReasonCode: solidified.reasonCode,
    eligibilityPolicyVersion: solidified.policyVersion,
    eligibilityEvaluatedAt: solidified.evaluatedAt,
    eligibilityEventId: eligibilityEventId(returnId),
    nextAction: solidified.eligible ? 'WAIT_INSPECTION' : 'REJECTED',
  };
  if (solidified.eligible) {
    // 等待验货从进入 WAIT_INSPECTION 计时（供 14 天超时）
    patch.inspectionStartedAt = nowIso;
    patch.updatedAt = nowIso;
  } else {
    patch.updatedAt = nowIso;
  }

  const audit = {
    eventId: eligibilityEventId(returnId),
    operatorId: 'SYSTEM_ELIGIBILITY',
    businessAt: nowIso,
    fromStatus: ReturnStatus.CHECKING,
    toStatus: nextStatus,
    reason: solidified.reasonCode,
    requestId: eligibilityEventId(returnId),
    evidenceRef: `eligibility:${returnId}`,
  };

  const opts = {
    returnId,
    expectedVersion: record.version || INITIAL_VERSION,
    expectedStatus: ReturnStatus.CHECKING,
    toStatus: nextStatus,
    patch,
    audit,
    externalEvent: true,
  };

  const doTransition = typeof transition === 'function'
    ? transition
    : (transitionStore, args) => transitionStore.transition(args);

  try {
    const updated = await doTransition(store, opts);
    // 若 store 检测到同 eventId 重放，视为重复事件，不重复推进
    if (updated && (updated.duplicate === true || updated.lateEvent === true)) {
      return {
        returnId,
        action: updated.lateEvent ? 'LATE' : 'DUPLICATE',
        status: updated.status,
        version: updated.version,
        result,
        solidified,
      };
    }
    return {
      returnId,
      action: 'APPLIED',
      status: updated.status,
      version: updated.version,
      result,
      solidified,
    };
  } catch (err) {
    // store 抛出的冲突（版本/状态）不静默覆盖，交给调用方判断
    return {
      returnId,
      action: 'CONFLICT',
      reason: (err && (err.conflict || err.code)) || 'TRANSITION_FAILED',
      result,
      solidified,
    };
  }
}

/**
 * 处理 outbox 中所有待投递的资格检查事件。
 * 这是 T2 → T3 的实际交接入口。
 */
async function processEligibilityEvents({ store, clock, transition } = {}) {
  if (!store) throw new TypeError('store is required');
  const pending = await listPendingEligibilityEvents(store);
  const outcomes = [];
  for (const event of pending) {
    const evaluatedAt = clock ? new Date(clock()).toISOString() : event.createdAt;
    const outcome = await consumeEvent({ store, event, evaluatedAt, clock, transition });
    outcomes.push(outcome);
    // 标记事件已交付（仅 APPLIED/DUPLICATE 视为交付成功；CONFLICT 保持未交付供重试）
    if (outcome.action === 'APPLIED' || outcome.action === 'DUPLICATE' || outcome.action === 'LATE') {
      event.delivered = true;
      if (event.deliveredAt === undefined) event.deliveredAt = evaluatedAt;
    }
  }
  return { processed: pending.length, outcomes };
}

/**
 * 由事件本身（无 outbox）直接消费一次，便于测试重放/手工推进。
 * 传 returnId + 可选 eventId。
 */
async function consumeReturnEligibility({ store, returnId, evaluatedAt, clock, transition } = {}) {
  if (!store) throw new TypeError('store is required');
  const record = await store.getReturnById(returnId);
  if (!record) return { returnId, action: 'CONFLICT', reason: 'RETURN_NOT_FOUND' };
  const event = {
    eventId: eligibilityEventId(returnId),
    returnId,
    eventType: ELIGIBILITY_EVENT_TYPE,
    createdAt: record.submittedAt,
  };
  return consumeEvent({ store, event, evaluatedAt, clock, transition });
}

module.exports = {
  ELIGIBILITY_EVENT_TYPE,
  buildSnapshot,
  evaluateReturn,
  eligibilityEventId,
  listPendingEligibilityEvents,
  consumeEvent,
  consumeReturnEligibility,
  processEligibilityEvents,
};
