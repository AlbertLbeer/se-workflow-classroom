/*
 * 电商退货与退款工作流 — 领域共享数据契约 (T1 / return_domain_contracts)
 * 编号: RET-001-CONTRACT-v1.0
 *
 * 用途：M1 申请、M2 资格判定、M3 验货与客服决定、M4 退款指令与对账、M5 查询视图与工作台共用的
 * 字段、枚举、状态机、幂等/权限/错误与审计约定。
 *
 * 重要：本文件为契约与纯常量/校验函数库，不含外部依赖，不发起 IO，不做真实支付调用。
 *       所有时间导出为 UTC 毫秒 ISO 字符串（毫秒精度）；金额为正整数分（人民币）。
 *       本契约严禁在退款确认前展示到账成功（见 REFUND_DISPLAY_POLICY）。
 */

'use strict';

/* =========================================================================
 * 1. 基础常量与全局约束
 * ========================================================================= */

const CONTRACT_VERSION = '1.0.0';
const SCHEMA_VERSION = 1;

const TIME_UNIT = Object.freeze({ unit: 'ms', precision: 'millisecond', timezone: 'UTC' });
const MONEY_UNIT = Object.freeze({ currency: 'CNY', unit: 'fen', min: 1, integer: true });

/** 业务时限（毫秒），可注入可控时钟用于测试 */
const RETURN_WINDOW_MS = 168 * 60 * 60 * 1000; // 签收后 0~168 小时（含第 168 小时整，多 1ms 拒绝）
const INSPECTION_TIMEOUT_MS = 14 * 24 * 60 * 60 * 1000; // 等待验货满 14 天转 REVIEW
const REFUND_RETRY_DELAYS_MS = [2000, 4000]; // 首次提交后等待 2s、4s 重试，共最多 3 次提交
const MAX_REFUND_ATTEMPTS = 3;

const INITIAL_VERSION = 1;
const VERSION_POLICY = '每次状态改变加 1；version 从 1 开始；条件更新失败返回 409';

/* =========================================================================
 * 2. 状态机定义
 * ========================================================================= */

const ReturnStatus = Object.freeze({
  CHECKING: 'CHECKING',
  WAIT_INSPECTION: 'WAIT_INSPECTION',
  REVIEW: 'REVIEW',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  REFUNDING: 'REFUNDING',
  RECONCILE: 'RECONCILE',
  REFUNDED: 'REFUNDED',
});

/** 所有合法的状态枚举集合 */
const RETURN_STATUS_VALUES = Object.freeze(Object.values(ReturnStatus));

/** 终态：迟到事件只留审计记录，不再迁移 */
const TERMINAL_STATUSES = Object.freeze([ReturnStatus.REFUNDED, ReturnStatus.REJECTED]);

/** 退款对账子状态，仅在 status 属于 REFUNDING / RECONCILE 时存在 */
const ReconcileState = Object.freeze({
  IDLE: 'IDLE',
  REQUESTED: 'REQUESTED',
  SUCCESS: 'SUCCESS',
  TEMP_UNACCEPTED: 'TEMP_UNACCEPTED',
  UNKNOWN: 'UNKNOWN',
  PERMANENT_FAILED: 'PERMANENT_FAILED',
  MANUAL: 'MANUAL',
});
const RECONCILE_STATE_VALUES = Object.freeze(Object.values(ReconcileState));

/**
 * 允许的状态转换表。
 * key: 前状态 -> value: 允许的目标状态数组
 */
const ALLOWED_TRANSITIONS = Object.freeze({
  [ReturnStatus.CHECKING]: Object.freeze([ReturnStatus.WAIT_INSPECTION, ReturnStatus.REJECTED]),
  [ReturnStatus.WAIT_INSPECTION]: Object.freeze([ReturnStatus.APPROVED, ReturnStatus.REVIEW]),
  [ReturnStatus.APPROVED]: Object.freeze([ReturnStatus.REFUNDING]),
  [ReturnStatus.REVIEW]: Object.freeze([ReturnStatus.APPROVED, ReturnStatus.REJECTED]),
  [ReturnStatus.REFUNDING]: Object.freeze([ReturnStatus.REFUNDED, ReturnStatus.RECONCILE]),
  [ReturnStatus.RECONCILE]: Object.freeze([ReturnStatus.REFUNDED, ReturnStatus.REFUNDING]),
  [ReturnStatus.REFUNDED]: Object.freeze([]),
  [ReturnStatus.REJECTED]: Object.freeze([]),
});

/* =========================================================================
 * 3. 原因码 / 动作码 枚举
 * ========================================================================= */

/** 申请原因（M1 输入 reasonCode） */
const ReturnReasonCode = Object.freeze({
  NO_LONGER_NEEDED: 'NO_LONGER_NEEDED',
  QUALITY_ISSUE: 'QUALITY_ISSUE',
  WRONG_ITEM: 'WRONG_ITEM',
  DAMAGED: 'DAMAGED',
  OTHER: 'OTHER',
});
const RETURN_REASON_VALUES = Object.freeze(Object.values(ReturnReasonCode));

/** 资格判定原因（M2 evaluate 输出 reasonCode） */
const EligibilityReasonCode = Object.freeze({
  ELIGIBLE: 'ELIGIBLE',
  NOT_SIGNED: 'NOT_SIGNED',
  OUT_OF_WINDOW: 'OUT_OF_WINDOW',
  PRODUCT_NOT_RETURNABLE: 'PRODUCT_NOT_RETURNABLE',
  ORDER_LINE_NOT_FOUND: 'ORDER_LINE_NOT_FOUND',
});
const ELIGIBILITY_REASON_VALUES = Object.freeze(Object.values(EligibilityReasonCode));

/** 验货结果（M3 input result） */
const InspectionResult = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
});
const INSPECTION_RESULT_VALUES = Object.freeze(Object.values(InspectionResult));

/** 客服决定（M3 input decision） */
const CustomerDecision = Object.freeze({
  APPROVE: 'APPROVE',
  REJECT: 'REJECT',
});
const CUSTOMER_DECISION_VALUES = Object.freeze(Object.values(CustomerDecision));

/** 退款渠道结果（M4 refund/lookup 输出 state） */
const ProviderRefundState = Object.freeze({
  SUCCESS: 'SUCCESS',
  TEMP_UNACCEPTED: 'TEMP_UNACCEPTED',
  UNKNOWN: 'UNKNOWN',
  PERMANENT_FAILED: 'PERMANENT_FAILED',
});
const PROVIDER_REFUND_STATE_VALUES = Object.freeze(Object.values(ProviderRefundState));

/** 异常类型（M5 客服工作台筛选） */
const ExceptionType = Object.freeze({
  INSPECTION_DISPUTE: 'INSPECTION_DISPUTE', // 验货争议/超时转人工
  REFUND_RECONCILE: 'REFUND_RECONCILE', // 退款对账
});
const EXCEPTION_TYPE_VALUES = Object.freeze(Object.values(ExceptionType));

/** 下一步动作（M5 查询视图 nextAction） */
const NextAction = Object.freeze({
  WAIT_CHECK: 'WAIT_CHECK', // 资格检查中
  WAIT_INSPECTION: 'WAIT_INSPECTION', // 等待仓库验货
  CONTACT_SUPPORT: 'CONTACT_SUPPORT', // 转人工处理中
  WAIT_REFUND: 'WAIT_REFUND', // 已批准，等待退款
  DONE: 'DONE', // 已完成
  REJECTED: 'REJECTED', // 已拒绝
});
const NEXT_ACTION_VALUES = Object.freeze(Object.values(NextAction));

/* =========================================================================
 * 4. 实体契约（字段 + 类型 + 约束）
 * ========================================================================= */

/**
 * OrderLineSnapshot — 订单行快照（M1 读取并冻结，M2 纯函数输入）
 * 由服务端按登录身份读取，不接受客户端指定金额。
 */
const OrderLineSnapshotSchema = Object.freeze({
  orderLineId: 'string',
  orderId: 'string',
  buyerId: 'string',
  /* 实付金额（分，正整数），以该行为准，禁止客户端覆盖 */
  amountFen: 'number(int>=1)',
  /* 签收时间，UTC ISO-8601 毫秒；未签收为 null */
  signedAt: 'string|null',
  /* 商品是否可退标记（来自商品/类目规则） */
  returnable: 'boolean',
  /* 冻结时的快照时间 */
  snapshotAt: 'string',
});

/**
 * Return — 退货申请主实体
 */
const ReturnSchema = Object.freeze({
  returnId: 'string',
  orderLineId: 'string',
  buyerId: 'string',
  amountFen: 'number(int>=1)',
  signedAt: 'string|null',
  submittedAt: 'string',
  status: 'ReturnStatus',
  version: 'number(int>=1)',
  policyVersion: 'string',
  /* 申请原因摘要 */
  reasonCode: 'ReturnReasonCode',
});

/**
 * EligibilityResult — 资格结果（M2 输出，按 returnId 固化）
 */
const EligibilityResultSchema = Object.freeze({
  returnId: 'string',
  eligible: 'boolean',
  reasonCode: 'EligibilityReasonCode',
  policyVersion: 'string',
  evaluatedAt: 'string',
});

/**
 * InspectionEvent — 仓库验货事件（M3 输入）
 */
const InspectionEventSchema = Object.freeze({
  eventId: 'string',
  returnId: 'string',
  result: 'InspectionResult',
  version: 'number(int>=1)',
  occurredAt: 'string',
  operatorId: 'string',
});

/**
 * CustomerDecision — 客服决定（M3 输入）
 */
const CustomerDecisionSchema = Object.freeze({
  eventId: 'string',
  returnId: 'string',
  decision: 'CustomerDecision',
  reason: 'string(min>=1)',
  version: 'number(int>=1)',
  decidedAt: 'string',
  operatorId: 'string',
});

/**
 * RefundInstruction — 退款指令（M4 唯一指令，按 returnId 去重）
 */
const RefundInstructionSchema = Object.freeze({
  returnId: 'string',
  amountFen: 'number(int>=1)',
  state: 'ReconcileState',
  providerRef: 'string|null', // 成功后保存的唯一渠道流水号
  attempts: 'number(int>=0)',
  updatedAt: 'string',
});

/**
 * ReconcileStatus — 对账状态（M4 维护，只消费已批准的退货）
 */
const ReconcileStatusSchema = Object.freeze({
  returnId: 'string',
  state: 'ReconcileState',
  providerRef: 'string|null',
  evidenceRef: 'string|null',
  manualReason: 'string|null',
  updatedAt: 'string',
});

/**
 * ReturnQueryView — 查询视图（M5 GET /v1/returns/{id} 返回）
 */
const ReturnQueryViewSchema = Object.freeze({
  status: 'ReturnStatus',
  version: 'number(int>=1)',
  amountFen: 'number(int>=1)',
  updatedAt: 'string',
  nextAction: 'NextAction',
  /* 仅当 status===REFUNDED 且经渠道回执确认时为 true；否则恒为 false */
  refundConfirmed: 'boolean',
});

/**
 * AuditRecord — 审计记录（不保存密钥或完整支付凭据）
 */
const AuditRecordSchema = Object.freeze({
  eventId: 'string',
  returnId: 'string',
  returnId_ref: 'string',
  operatorId: 'string',
  businessAt: 'string',
  fromStatus: 'string|null',
  toStatus: 'string',
  reason: 'string|null',
  requestId: 'string',
  evidenceRef: 'string|null',
});

/* =========================================================================
 * 5. 接口契约
 * ========================================================================= */

/**
 * POST /v1/returns  — M1 创建申请
 * 输入: { orderLineId, reasonCode }，请求头 Idempotency-Key
 * 成功: 201 { returnId, status, version }
 * 错误: 409 幂等键异参 / 409 同订单行重复申请 / 404 跨买家订单行 / 401 缺身份
 */
const Endpoints = Object.freeze({
  createReturn: { method: 'POST', path: '/v1/returns', successStatus: 201 },
  inspection: { method: 'POST', path: '/v1/returns/{id}/inspection' },
  decision: { method: 'POST', path: '/v1/returns/{id}/decision' },
  getReturn: { method: 'GET', path: '/v1/returns/{id}' },
});

/* =========================================================================
 * 6. 错误与权限约定
 * ========================================================================= */

const ErrorCode = Object.freeze({
  UNAUTHORIZED: { http: 401, code: 'UNAUTHORIZED' },
  FORBIDDEN_ROLE: { http: 403, code: 'FORBIDDEN_ROLE' },
  NOT_FOUND: { http: 404, code: 'NOT_FOUND' },
  IDEMPOTENCY_CONFLICT: { http: 409, code: 'IDEMPOTENCY_CONFLICT' },
  DUPLICATE_APPLICATION: { http: 409, code: 'DUPLICATE_APPLICATION' },
  VERSION_CONFLICT: { http: 409, code: 'VERSION_CONFLICT' },
  MISSING_REASON: { http: 422, code: 'MISSING_REASON' },
  INVALID_TRANSITION: { http: 409, code: 'INVALID_TRANSITION' },
  AMOUNT_NOT_ALLOWED: { http: 400, code: 'AMOUNT_NOT_ALLOWED' },
});

/** 角色与能力矩阵 */
const RoleCapabilities = Object.freeze({
  BUYER: Object.freeze(['createReturn', 'getOwnReturn']),
  WAREHOUSE: Object.freeze(['writeInspection']),
  CUSTOMER_SERVICE: Object.freeze(['writeDecision', 'listExceptions', 'viewEvidence']),
  RECONCILER: Object.freeze(['reconcileRefund']),
  // 注意：客服不具备标记支付成功的权限；退款仅由 M4 按渠道回执标记成功
});

/** 权限校验约定说明 */
const AUTHZ_RULES = Object.freeze({
  missingIdentity: '401',
  wrongRole: '403',
  crossBuyerAccess: '404 隐藏资源，响应不含订单详情',
  refundSuccessMarking: '仅 M4 依据渠道回执标记，客服/仓库不可执行',
});

/* =========================================================================
 * 7. 幂等与并发约定
 * ========================================================================= */

const IDEMPOTENCY_RULES = Object.freeze({
  scope: '买家 + 申请接口',
  sameKeySameParams: '返回原单（201/原 {returnId,status,version}）',
  sameKeyDifferentParams: '409 IDEMPOTENCY_CONFLICT',
  sameOrderLineDifferentKey: '409 DUPLICATE_APPLICATION',
  atomicity: '申请、幂等记录、待投递事件在同一事务写入',
});

const CONCURRENCY_RULES = Object.freeze({
  optimisticLock: '基于 version 条件更新',
  staleVersion: '409 VERSION_CONFLICT，不覆盖新的决策',
  duplicateEvent: '先按 eventId 去重，再校验版本与允许状态转换',
  ordering: '超时事件与验货事件先成功写入者生效',
});

/* =========================================================================
 * 8. 退款与显示政策（关键：退款确认前禁止显示到账成功）
 * ========================================================================= */

const REFUND_RULES = Object.freeze({
  source: '只消费 status===APPROVED 的退货',
  amount: '按快照 amountFen，禁止客户端指定金额',
  uniqueness: '按 returnId 去重，成功后保存唯一 providerRef',
  retryScheduleMs: REFUND_RETRY_DELAYS_MS,
  maxAttempts: MAX_REFUND_ATTEMPTS,
  unknownResult: '先 lookup 再决定是否重试',
  tempUnaccepted: '连续三次明确临时未受理后转人工（MANUAL），不出现第四次自动提交',
  permanentOrExhausted: '进入 RECONCILE，禁止自动发新指令',
});

/**
 * 显示政策：退款确认前不得显示到账成功（AC-10 强制约束）。
 */
const REFUND_DISPLAY_POLICY = Object.freeze({
  rule: '退款确认前不得显示到账成功',
  showSuccessOnlyWhen: 'status===REFUNDED 且经渠道回执确认（refundConfirmed===true）',
  beforeConfirm: '展示“退款处理中/对账中”，不得使用“已到账/退款成功”文案',
});

/**
 * 判断给定退货状态是否允许向买家显示“到账成功”。
 * 仅在 REFUNDED 且 refundConfirmed 为 true 时返回 true。
 */
function mayShowRefundSuccess(status, refundConfirmed) {
  return status === ReturnStatus.REFUNDED && refundConfirmed === true;
}

/* =========================================================================
 * 9. 校验辅助函数（纯函数，无 IO）
 * ========================================================================= */

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function isPositiveInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function isValidIsoMs(v) {
  if (typeof v !== 'string') return false;
  const d = new Date(v);
  return !Number.isNaN(d.getTime());
}

/** 校验退货申请创建输入，禁止客户端指定金额 */
function validateCreateReturnInput(input) {
  const errors = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['input must be object'] };
  }
  if ('amountFen' in input) {
    errors.push(ErrorCode.AMOUNT_NOT_ALLOWED.code);
  }
  if (!isNonEmptyString(input.orderLineId)) errors.push('orderLineId required');
  if (!RETURN_REASON_VALUES.includes(input.reasonCode)) {
    errors.push('reasonCode invalid');
  }
  return { ok: errors.length === 0, errors };
}

/** 校验验货事件输入 */
function validateInspectionInput(input) {
  const errors = [];
  if (!isNonEmptyString(input.eventId)) errors.push('eventId required');
  if (!INSPECTION_RESULT_VALUES.includes(input.result)) errors.push('result invalid');
  if (!isPositiveInt(input.version)) errors.push('version invalid');
  return { ok: errors.length === 0, errors }; // 注：版本是否过期由服务端与当前版本比对
}

/** 校验客服决定输入：批准必须写明依据 */
function validateDecisionInput(input) {
  const errors = [];
  if (!isNonEmptyString(input.eventId)) errors.push('eventId required');
  if (!CUSTOMER_DECISION_VALUES.includes(input.decision)) errors.push('decision invalid');
  if (!isPositiveInt(input.version)) errors.push('version invalid');
  if (!isNonEmptyString(input.reason)) {
    errors.push(ErrorCode.MISSING_REASON.code); // 未填理由无法批准/拒绝
  }
  return { ok: errors.length === 0, errors };
}

/** 校验状态转换是否合法 */
function canTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

/** 校验金额为正整数分 */
function validateAmountFen(amountFen) {
  return isPositiveInt(amountFen);
}

/* =========================================================================
 * 10. 导出
 * ========================================================================= */

module.exports = {
  CONTRACT_VERSION,
  SCHEMA_VERSION,
  TIME_UNIT,
  MONEY_UNIT,
  RETURN_WINDOW_MS,
  INSPECTION_TIMEOUT_MS,
  REFUND_RETRY_DELAYS_MS,
  MAX_REFUND_ATTEMPTS,
  INITIAL_VERSION,
  VERSION_POLICY,
  ReturnStatus,
  RETURN_STATUS_VALUES,
  TERMINAL_STATUSES,
  ReconcileState,
  RECONCILE_STATE_VALUES,
  ALLOWED_TRANSITIONS,
  ReturnReasonCode,
  RETURN_REASON_VALUES,
  EligibilityReasonCode,
  ELIGIBILITY_REASON_VALUES,
  InspectionResult,
  INSPECTION_RESULT_VALUES,
  CustomerDecision,
  CUSTOMER_DECISION_VALUES,
  ProviderRefundState,
  PROVIDER_REFUND_STATE_VALUES,
  ExceptionType,
  EXCEPTION_TYPE_VALUES,
  NextAction,
  NEXT_ACTION_VALUES,
  OrderLineSnapshotSchema,
  ReturnSchema,
  EligibilityResultSchema,
  InspectionEventSchema,
  CustomerDecisionSchema,
  RefundInstructionSchema,
  ReconcileStatusSchema,
  ReturnQueryViewSchema,
  AuditRecordSchema,
  Endpoints,
  ErrorCode,
  RoleCapabilities,
  AUTHZ_RULES,
  IDEMPOTENCY_RULES,
  CONCURRENCY_RULES,
  REFUND_RULES,
  REFUND_DISPLAY_POLICY,
  mayShowRefundSuccess,
  validateCreateReturnInput,
  validateInspectionInput,
  validateDecisionInput,
  canTransition,
  validateAmountFen,
};
