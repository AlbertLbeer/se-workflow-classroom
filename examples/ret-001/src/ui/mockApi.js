'use strict';

/*
 * T6 前端模拟接口层（用于独立开发，最终由 M6 与真实服务联调替换）。
 * 返回形态对齐 T1 契约：ErrorCode、ReturnQueryView、决策/验货接口。
 * 幂等：作用域为 买家+申请接口；同键同参重放返回原单，同键异参或同订单行换键返回 409。
 */

const C = require('../contracts/returnDomainContract');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpError(http, code, message) {
  const err = new Error(message || code);
  err.http = http;
  err.code = code;
  return err;
}

const db = {
  returns: new Map(),
  exceptions: new Map(),
  events: new Map(),
  sequence: 2000,
  idempotency: new Map(),
};

function seed() {
  const r1 = {
    returnId: 'RET-1001', orderLineId: 'OL-1001', buyerId: 'BUYER-1', amountFen: 12900,
    status: C.ReturnStatus.REVIEW, version: 3, refundConfirmed: false,
    updatedAt: '2026-03-01T08:00:00.000Z', nextAction: C.NextAction.CONTACT_SUPPORT,
    evidenceRef: 'EV-IMG-1001', inspectionNote: '包装破损，需人工复核',
  };
  const r2 = {
    returnId: 'RET-1002', orderLineId: 'OL-1002', buyerId: 'BUYER-2', amountFen: 5600,
    status: C.ReturnStatus.RECONCILE, version: 5, refundConfirmed: false,
    updatedAt: '2026-03-02T09:30:00.000Z', nextAction: C.NextAction.WAIT_REFUND,
    evidenceRef: 'EV-RCPT-1002', providerRef: null,
  };
  const r3 = {
    returnId: 'RET-1003', orderLineId: 'OL-1003', buyerId: 'BUYER-1', amountFen: 8800,
    status: C.ReturnStatus.REFUNDED, version: 6, refundConfirmed: true,
    updatedAt: '2026-03-03T10:00:00.000Z', nextAction: C.NextAction.DONE,
    providerRef: 'PRV-7788', evidenceRef: 'EV-RCPT-1003',
  };
  const r4 = {...r1, returnId:'RET-1004', orderLineId:'OL-1004', status:C.ReturnStatus.WAIT_INSPECTION,
    version:2, nextAction:C.NextAction.WAIT_INSPECTION, evidenceRef:null, inspectionNote:null};
  [r1, r2, r3, r4].forEach((r) => db.returns.set(r.returnId, r));
  db.exceptions.set(r1.returnId, { returnId: r1.returnId, exceptionType: C.ExceptionType.INSPECTION_DISPUTE });
  db.exceptions.set(r2.returnId, { returnId: r2.returnId, exceptionType: C.ExceptionType.REFUND_RECONCILE });
}
seed();

function assertIdentity(user) {
  if (!user || !user.id || !user.role) {
    throw httpError(401, C.ErrorCode.UNAUTHORIZED.code, '缺少身份');
  }
}

function hasCapability(role, cap) {
  const caps = C.RoleCapabilities[role] || [];
  return caps.includes(cap);
}

function assertRole(user, cap) {
  assertIdentity(user);
  if (!hasCapability(user.role, cap)) {
    throw httpError(403, C.ErrorCode.FORBIDDEN_ROLE.code, '角色无权限');
  }
}

function toView(r) {
  return {
    status: r.status,
    version: r.version,
    amountFen: r.amountFen,
    updatedAt: r.updatedAt,
    nextAction: r.nextAction,
    refundConfirmed: r.refundConfirmed === true,
  };
}

// 同一事件重放返回第一次的响应，不能覆盖已经推进的版本。
function eventReceipt(user, id, payload, kind) {
  if (!payload.eventId?.trim()) throw httpError(422,'INVALID_INPUT','缺少事件号');
  const fingerprint = JSON.stringify([user.id, user.role, id, kind, payload.version,
    payload.result, payload.decision, payload.reason]);
  const saved = db.events.get(payload.eventId);
  if (saved && (saved.id !== id || saved.role !== user.role || saved.fingerprint !== fingerprint)) throw httpError(409, 'IDEMPOTENCY_CONFLICT', '事件号已被占用');
  return {
    replay:saved?.response,
    commit(r) {
      const response = Object.freeze({status:r.status,version:r.version});
      db.events.set(payload.eventId,{id,role:user.role,fingerprint,response});
      return response;
    },
  };
}

async function getReturn(user, returnId) {
  assertIdentity(user);
  await delay(120);
  const r = db.returns.get(returnId);
  if (!r) throw httpError(404, C.ErrorCode.NOT_FOUND.code, '资源不存在');
  if (user.role === 'BUYER' && r.buyerId !== user.id) {
    throw httpError(404, C.ErrorCode.NOT_FOUND.code, '资源不存在');
  }
  // 对账员仅按单读取待对账金额和状态，不获得客服列表、验货证据或操作权。
  if (hasCapability(user.role,'reconcileRefund')) {
    if (r.status !== C.ReturnStatus.RECONCILE) throw httpError(404, C.ErrorCode.NOT_FOUND.code, '资源不存在');
    return toView(r);
  }
  if (user.role !== 'BUYER' &&
      !hasCapability(user.role, 'writeDecision') &&
      !hasCapability(user.role, 'writeInspection')) {
    throw httpError(403, C.ErrorCode.FORBIDDEN_ROLE.code, '角色无权限');
  }
  if (hasCapability(user.role,'writeInspection')) {
    return {status:r.status,version:r.version,updatedAt:r.updatedAt};
  }
  return toView(r);
}

/** 买家：提交申请（同键重放返回原单；同键异参/同订单行换键返回 409） */
async function createReturn(user, input, idempotencyKey) {
  assertRole(user, 'createReturn');
  if (!idempotencyKey) throw httpError(400, 'MISSING_IDEMPOTENCY_KEY', '缺少幂等键');
  const check = C.validateCreateReturnInput(input);
  if (!check.ok) throw httpError(422, 'INVALID_INPUT', check.errors.join(','));
  await delay(300);

  const sk = JSON.stringify([user.id,'POST /v1/returns',idempotencyKey]);
  const params = JSON.stringify([input.orderLineId,input.reasonCode]);
  const rec = db.idempotency.get(sk);
  if (rec) {
    if (rec.params !== params) throw httpError(409, 'IDEMPOTENCY_CONFLICT', '同键参数不一致');
    const orig = db.returns.get(rec.returnId);
    return {returnId:orig.returnId,status:orig.status,version:orig.version};
  }
  if ([...db.returns.values()].some(r => r.orderLineId === input.orderLineId)) {
    throw httpError(409,'DUPLICATE_APPLICATION','该订单行已有申请');
  }
  const returnId = 'RET-' + (++db.sequence);
  const r = {
    returnId, orderLineId: input.orderLineId, buyerId: user.id, amountFen: 12900,
    status: C.ReturnStatus.CHECKING, version: C.INITIAL_VERSION, refundConfirmed: false,
    updatedAt: new Date().toISOString(), nextAction: C.NextAction.WAIT_CHECK,
  };
  db.returns.set(returnId, r);
  db.idempotency.set(sk, { key: idempotencyKey, params, returnId });
  return { returnId, status: r.status, version: r.version };
}

/** 仓库只接收待验货任务，争议证据仅授权客服查看。 */
async function listInspections(user) {
  assertRole(user,'writeInspection');
  await delay(120);
  const items = [...db.returns.values()].filter(r => r.status === C.ReturnStatus.WAIT_INSPECTION)
    .map(r => ({returnId:r.returnId,status:r.status,version:r.version,updatedAt:r.updatedAt}));
  return {items};
}

/** 客服按异常类型筛选。仓库只能经 listInspections 获取待验货任务。 */
async function listExceptions(user, exceptionType) {
  assertIdentity(user);
  assertRole(user,'listExceptions');
  assertRole(user,'viewEvidence');
  await delay(120);
  const items = [];
  for (const ex of db.exceptions.values()) {
    if (exceptionType && ex.exceptionType !== exceptionType) continue;
    const r = db.returns.get(ex.returnId);
    if (!r) continue;
    items.push({
      returnId: r.returnId,
      exceptionType: ex.exceptionType,
      status: r.status,
      version: r.version,
      amountFen: r.amountFen,
      updatedAt: r.updatedAt,
      evidenceRef: r.evidenceRef || null,
      inspectionNote: r.inspectionNote || null,
      providerRef: r.providerRef || null,
    });
  }
  return { items };
}

/** 仓库：写验货结果 */
async function writeInspection(user, returnId, payload) {
  assertRole(user, 'writeInspection');
  const check = C.validateInspectionInput(payload);
  if (!check.ok) throw httpError(422, 'INVALID_INPUT', check.errors.join(','));
  await delay(200);
  const receipt = eventReceipt(user,returnId,payload,'inspection');
  if (receipt.replay) return receipt.replay;
  const r = db.returns.get(returnId);
  if (!r) throw httpError(404, C.ErrorCode.NOT_FOUND.code, '资源不存在');
  if (r.version !== payload.version) throw httpError(409, C.ErrorCode.VERSION_CONFLICT.code, '版本已过期，请刷新');
  if (r.status !== C.ReturnStatus.WAIT_INSPECTION) {
    throw httpError(409, C.ErrorCode.INVALID_TRANSITION.code, '当前状态不可写验货结果');
  }
  const next = payload.result === C.InspectionResult.PASS
    ? C.ReturnStatus.APPROVED
    : C.ReturnStatus.REVIEW;
  if (!C.canTransition(r.status, next)) {
    throw httpError(409, C.ErrorCode.INVALID_TRANSITION.code, '非法状态转换');
  }
  r.version += 1;
  r.status = next;
  r.nextAction = next === C.ReturnStatus.APPROVED ? C.NextAction.WAIT_REFUND : C.NextAction.CONTACT_SUPPORT;
  r.updatedAt = new Date().toISOString();
  if (next === C.ReturnStatus.REVIEW) db.exceptions.set(returnId,{returnId,exceptionType:C.ExceptionType.INSPECTION_DISPUTE});
  return receipt.commit(r);
}

/** 客服：决定 */
async function postDecision(user, returnId, payload) {
  assertRole(user, 'writeDecision');
  const check = C.validateDecisionInput(payload);
  if (!check.ok) throw httpError(422, 'INVALID_INPUT', check.errors.join(','));
  await delay(250);
  const receipt = eventReceipt(user,returnId,payload,'decision');
  if (receipt.replay) return receipt.replay;
  const r = db.returns.get(returnId);
  if (!r) throw httpError(404, C.ErrorCode.NOT_FOUND.code, '资源不存在');
  if (r.version !== payload.version) throw httpError(409, C.ErrorCode.VERSION_CONFLICT.code, '版本已过期，请刷新');
  if (r.status !== C.ReturnStatus.REVIEW) throw httpError(409, C.ErrorCode.INVALID_TRANSITION.code, '当前状态不可决定');
  const next = payload.decision === C.CustomerDecision.APPROVE
    ? C.ReturnStatus.APPROVED : C.ReturnStatus.REJECTED;
  if (!C.canTransition(r.status, next)) throw httpError(409, C.ErrorCode.INVALID_TRANSITION.code, '非法状态转换');
  r.version += 1;
  r.status = next;
  r.nextAction = next === C.ReturnStatus.APPROVED ? C.NextAction.WAIT_REFUND : C.NextAction.REJECTED;
  r.updatedAt = new Date().toISOString();
  db.exceptions.delete(returnId);
  return receipt.commit(r);
}

module.exports = {
  getReturn,
  createReturn,
  listInspections,
  listExceptions,
  writeInspection,
  postDecision,
  _db: db,
  _hasCapability: hasCapability,
};
