/*
 * M2 退货资格判定 — 纯函数求值器 (T3 / return_eligibility_evaluator)
 * 依赖：src/contracts/returnDomainContract.js (T1 冻结契约，纯常量/校验函数)
 * 无外部依赖，不做任何 IO，不访问时钟（所有时间均来自参数），不产生退款指令或副作用。
 *
 * 对应验收：
 *  AC-03 签收后 0~168 小时（含第 168 小时整）允许申请；多 1 毫秒拒绝。
 *  AC-04 未签收订单 / 不可退商品返回明确 reasonCode，且不进入仓库与退款流程。
 *
 * 契约对齐：evaluate(snapshot, submittedAt) -> { eligible, reasonCode, policyVersion }
 * 结果按 returnId 固化见 solidifyEligibilityResult(result, returnId, evaluatedAt)，evaluatedAt 必填
 * （由调用方注入可控时钟时间），保证确定性可测。
 *
 * T15 修订要点：
 *  - 快照缺 orderLineId => 返回 ORDER_LINE_NOT_FOUND（契约原因码），不再混同为 PRODUCT_NOT_RETURNABLE。
 *  - 其余结构错误（buyerId 缺失、returnable 非布尔）=> 抛 INVALID_ARGUMENT，不伪装为业务拒绝。
 *  - 时间戳严格校验 UTC ISO-8601 毫秒（...sssZ），消除时区歧义。
 *  - 原因优先级固化：ORDER_LINE_NOT_FOUND > NOT_SIGNED > PRODUCT_NOT_RETURNABLE > 窗口判定。
 */

'use strict';

const {
  RETURN_WINDOW_MS,
  EligibilityReasonCode,
  ELIGIBILITY_REASON_VALUES,
  CONTRACT_VERSION,
} = require('./contracts/returnDomainContract');

/**
 * 资格判定策略版本。纳入资格结果，便于审计追溯到具体规则版本。
 * 升级规则（时限、可退口径、原因优先级）时同步调整此版本号。
 */
const ELIGIBILITY_POLICY_VERSION = `RET-ELIG-${CONTRACT_VERSION}`;

/** 入参错误码（非契约业务原因码，用于区分调用方错误与业务判定） */
const INVALID_ARGUMENT = 'INVALID_ARGUMENT';

/** 仅接受 UTC 毫秒格式，解析后再核实日期没有溢出。 */
const UTC_ISO_MS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function invalidArgument(message) {
  const err = new TypeError(message);
  err.code = INVALID_ARGUMENT;
  return err;
}

/**
 * 解析 UTC 时间为 epoch 毫秒。要求形如 UTC ISO-8601 且带时区标记，避免本地时区解释歧义。
 * 返回 NaN 表示不可解析或格式不合格。
 */
function toEpochMs(v) {
  if (typeof v !== 'string' || !UTC_ISO_MS_PATTERN.test(v)) return NaN;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? ms : NaN;
}

/**
 * 校验订单快照结构。
 * orderLineId 缺失被视为“订单行未找到”，由 evaluate 映射为 ORDER_LINE_NOT_FOUND；
 * 其余字段类型错误视为调用方错误，由 evaluate 抛 INVALID_ARGUMENT。
 * 注意：不接受任何客户端金额；amountFen 仅作既有快照数据读取，不参与资格阈值。
 */
function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { ok: false, errors: ['snapshot 必须为对象'] };
  }
  const errors = [];
  if (!isNonEmptyString(snapshot.orderLineId)) errors.push('orderLineId 缺失');
  if (!isNonEmptyString(snapshot.buyerId)) errors.push('buyerId 缺失');
  if (typeof snapshot.returnable !== 'boolean') errors.push('returnable 必须为布尔值');
  return { ok: errors.length === 0, errors };
}

function makeResult(eligible, reasonCode) {
  if (!ELIGIBILITY_REASON_VALUES.includes(reasonCode)) {
    throw new Error(`未知资格原因码: ${reasonCode}`);
  }
  return {
    eligible: eligible === true,
    reasonCode,
    policyVersion: ELIGIBILITY_POLICY_VERSION,
  };
}

/**
 * 退货资格判定纯函数。
 *
 * @param {object} snapshot 订单行快照（见 OrderLineSnapshotSchema），读取 orderLineId/buyerId/signedAt/returnable
 * @param {string} submittedAt 申请时刻，UTC ISO-8601 毫秒字符串
 * @returns {{eligible:boolean, reasonCode:string, policyVersion:string}}
 * @throws {TypeError} code=INVALID_ARGUMENT 当入参/时间不可解析
 *
 * 判定顺序（保守且明确，已固化）：
 *  1) 缺 orderLineId（无法定位订单行）=> ORDER_LINE_NOT_FOUND
 *  2) 其余快照结构错误 => 抛 INVALID_ARGUMENT
 *  3) 未签收（signedAt 为 null/undefined）=> NOT_SIGNED
 *  4) returnable !== true => PRODUCT_NOT_RETURNABLE
 *  5) submittedAt / signedAt 不可解析 => 抛 INVALID_ARGUMENT，不以业务原因码掩盖
 *  6) 申请早于签收（负差值）=> OUT_OF_WINDOW
 *  7) 窗口判定：0 <= (submittedAt - signedAt) <= 168h => ELIGIBLE；否则 OUT_OF_WINDOW
 */
function evaluate(snapshot, submittedAt) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw invalidArgument('snapshot 必须为对象');
  }
  if (!isNonEmptyString(snapshot.orderLineId)) {
    return makeResult(false, EligibilityReasonCode.ORDER_LINE_NOT_FOUND);
  }
  const check = validateSnapshot(snapshot);
  if (!check.ok) {
    // 其余字段错误属于调用方数据问题，不以业务原因码掩盖
    throw invalidArgument(`snapshot 结构非法: ${check.errors.join('; ')}`);
  }

  // 1) 未签收（优先于不可退，保证 AC-04 给出明确原因）
  if (snapshot.signedAt === null || snapshot.signedAt === undefined) {
    return makeResult(false, EligibilityReasonCode.NOT_SIGNED);
  }

  // 2) 商品不可退
  if (snapshot.returnable !== true) {
    return makeResult(false, EligibilityReasonCode.PRODUCT_NOT_RETURNABLE);
  }

  const signedMs = toEpochMs(snapshot.signedAt);
  if (Number.isNaN(signedMs)) {
    throw invalidArgument('signedAt 须为 UTC ISO-8601 毫秒时间字符串，无法判定资格窗口');
  }
  const submittedMs = toEpochMs(submittedAt);
  if (Number.isNaN(submittedMs)) {
    throw invalidArgument('submittedAt 缺失或非 UTC ISO-8601 毫秒时间字符串');
  }

  const elapsedMs = submittedMs - signedMs;

  // 3) 申请早于签收，不在允许窗口
  if (elapsedMs < 0) {
    return makeResult(false, EligibilityReasonCode.OUT_OF_WINDOW);
  }

  // 4) 签收后 0 ~ 168 小时（含第 168 小时整）。AC-03：多 1ms 拒绝。
  if (elapsedMs <= RETURN_WINDOW_MS) {
    return makeResult(true, EligibilityReasonCode.ELIGIBLE);
  }
  return makeResult(false, EligibilityReasonCode.OUT_OF_WINDOW);
}

/**
 * 将资格结果按 returnId 固化（供 M1 持久化与后续 M3 只读引用）。
 * 返回符合 EligibilityResultSchema 的对象；不修改入参；不访问时钟。
 * 幂等写入由 M1 按 returnId 唯一约束保证；policyVersion 统一使用结果中的版本。
 *
 * @param {{eligible:boolean, reasonCode:string, policyVersion:string}} result evaluate 的输出
 * @param {string} returnId M1 生成的退货单号
 * @param {string} evaluatedAt 固化时刻（UTC ISO-8601 毫秒），必填，由调用方注入可控时钟时间
 */
function solidifyEligibilityResult(result, returnId, evaluatedAt) {
  if (!isNonEmptyString(returnId)) {
    throw invalidArgument('returnId 必填，用于固化资格结果');
  }
  if (!result || typeof result !== 'object') {
    throw invalidArgument('result 必须为对象');
  }
  if (!ELIGIBILITY_REASON_VALUES.includes(result.reasonCode)) {
    throw invalidArgument(`result.reasonCode 无效: ${result.reasonCode}`);
  }
  if (typeof result.eligible !== 'boolean') {
    throw invalidArgument('result.eligible 必须为布尔值');
  }
  if (Number.isNaN(toEpochMs(evaluatedAt))) {
    throw invalidArgument('evaluatedAt 必填且须为 UTC ISO-8601 毫秒时间字符串（由调用方注入可控时钟）');
  }
  return {
    returnId,
    eligible: result.eligible,
    reasonCode: result.reasonCode,
    policyVersion: result.policyVersion || ELIGIBILITY_POLICY_VERSION,
    evaluatedAt,
  };
}

/**
 * 防御性检查：仅 eligible===true 且 reasonCode===ELIGIBLE 才允许进入仓库流程。
 * 被拒绝的申请不得进入仓库流程，也不得生成退款指令。纯检查，无副作用。
 */
function mayEnterWarehouseFlow(result) {
  return !!result && result.eligible === true && result.reasonCode === EligibilityReasonCode.ELIGIBLE;
}

/**
 * 拒绝（未进入仓库流程）时，后续 M4 不得消费该申请：该检查返回 false 即禁止生成退款指令。
 */
function mayCreateRefundInstruction(result) {
  return mayEnterWarehouseFlow(result);
}

/**
 * 由资格结果给出应跳转的目标状态提示（辅助 M1，不写库）：
 * eligible => WAIT_INSPECTION；否则 => REJECTED。
 * 真正的状态写入与 version 递增由服务层按契约执行。
 */
function suggestedNextStatus(result, ReturnStatus) {
  if (!ReturnStatus) return null;
  return mayEnterWarehouseFlow(result)
    ? ReturnStatus.WAIT_INSPECTION
    : ReturnStatus.REJECTED;
}

module.exports = {
  ELIGIBILITY_POLICY_VERSION,
  INVALID_ARGUMENT,
  evaluate,
  solidifyEligibilityResult,
  validateSnapshot,
  mayEnterWarehouseFlow,
  mayCreateRefundInstruction,
  suggestedNextStatus,

};
