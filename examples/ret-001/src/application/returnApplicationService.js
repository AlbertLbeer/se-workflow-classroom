/*
 * M1 退货申请与订单快照 — 应用服务 (T2 / return_application_api)
 * 依赖契约: src/contracts/returnDomainContract.js (RET-001-CONTRACT-v1.0)
 *
 * 设计要点：
 *  - 服务端按登录身份读取订单行，不接受客户端金额（validateCreateReturnInput 已强制）。
 *  - 幂等键作用域 = buyerId + 'POST /v1/returns'；同键同参重放返回原单(201)，
 *    同键异参 409 IDEMPOTENCY_CONFLICT，同订单行换键 409 DUPLICATE_APPLICATION。
 *  - 幂等记录只固化 returnId 与请求指纹；重放/幂等查询一律回查申请主记录取当前
 *    status/version，避免返回创建时刻的陈旧快照（T14 修订）。
 *  - 申请、幂等记录、待投递资格检查事件在同一事务提交（store.createReturnAtomic）。
 *  - 跨买家订单行/不存在的 returnId 一律 404 NOT_FOUND，响应不含订单详情。
 *  - 缺身份 401、角色不符 403（见 authorize）。
 *
 * 本文件不发起真实支付/IO；store 与 clock 可注入，便于可控时钟与压测。
 */

'use strict';

const path = require('path');
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

const {
  ReturnStatus,
  INITIAL_VERSION,
  ErrorCode,
  Endpoints,
  validateCreateReturnInput,
  validateAmountFen,
  RoleCapabilities,
  IDEMPOTENCY_RULES,
} = contract;

const CREATE_RETURN_ROUTE_SCOPE = 'POST /v1/returns';

/* =========================================================================
 * 错误模型：把契约里的 ErrorCode 转成可抛出/可序列化的 HttpError
 * ========================================================================= */

class HttpError extends Error {
  constructor(spec, detail) {
    super(detail ? `${spec.code}: ${detail}` : spec.code);
    this.name = 'HttpError';
    this.http = spec.http;
    this.code = spec.code;
    this.detail = detail || null;
  }
  toJSON() {
    // 响应体不携带任何订单/买家敏感信息
    return { error: { code: this.code, message: this.detail || this.code } };
  }
}

/* =========================================================================
 * 身份与权限
 * ========================================================================= */

/**
 * 从请求上下文解析登录身份。identity: { userId, roles:[...] } | null
 * 契约约定：缺少身份返回 401。
 */
function requireIdentity(identity) {
  if (!identity || typeof identity !== 'object') {
    throw new HttpError(ErrorCode.UNAUTHORIZED);
  }
  const userId = identity.userId;
  if (typeof userId !== 'string' || userId.length === 0) {
    throw new HttpError(ErrorCode.UNAUTHORIZED);
  }
  if (!Array.isArray(identity.roles) || identity.roles.length === 0) {
    throw new HttpError(ErrorCode.UNAUTHORIZED);
  }
  return { userId, roles: identity.roles.slice() };
}

/**
 * 角色能力校验。
 * capability 例：'createReturn'（买家）。角色不符返回 403。
 */
function authorize(identity, capability) {
  const id = requireIdentity(identity);
  const allowed = Object.keys(RoleCapabilities).filter((role) =>
    RoleCapabilities[role].includes(capability)
  );
  const matchedRole = id.roles.find((r) => allowed.includes(r));
  if (!matchedRole) {
    throw new HttpError(ErrorCode.FORBIDDEN_ROLE);
  }
  return { userId: id.userId, role: matchedRole, roles: id.roles };
}

/* =========================================================================
 * 参数归一化与指纹（用于幂等同键异参判定）
 * ========================================================================= */

/**
 * 稳定的请求指纹：仅取对外可见的业务参数，键顺序无关。
 * 不同 reasonCode / 不同 orderLineId 视为异参。
 */
function fingerprint(payload) {
  return JSON.stringify({
    orderLineId: payload.orderLineId,
    reasonCode: payload.reasonCode,
  });
}

/** 读取并校验幂等键（请求头 Idempotency-Key） */
function requireIdempotencyKey(headers) {
  const raw = headers && (headers['Idempotency-Key'] || headers['idempotency-key']);
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    // 缺少幂等键属于输入缺陷；按契约 422 语义最贴近的通用校验失败处理为 400。
    // 契约未单独定义该错误码，此处使用 400 + 明确 code 便于联调。
    const spec = { http: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' };
    throw new HttpError(spec, 'Idempotency-Key header is required');
  }
  return raw.trim();
}

/** 时间格式化为 UTC ISO-8601 毫秒 */
function toIsoMs(now) {
  const d = now instanceof Date ? now : new Date(now);
  return d.toISOString();
}

/** 构造幂等作用域键（买家 + 申请接口 + 幂等键） */
function buildScopeKey(buyerId, idempotencyKey) {
  return `${buyerId}|${CREATE_RETURN_ROUTE_SCOPE}|${idempotencyKey}`;
}

/**
 * 回查申请主记录，返回当前的 { returnId, status, version }。
 * 幂等记录只保存 returnId，状态与版本必须以申请主记录为准（T14 修订）。
 * 若主记录缺失（数据异常）按隐藏资源 404 处理，不返回陈旧快照。
 */
async function resolveCurrentReturnBody(store, returnId) {
  const current = await store.getReturnById(returnId);
  if (!current) {
    throw new HttpError(ErrorCode.NOT_FOUND);
  }
  return {
    returnId: current.returnId,
    status: current.status,
    version: current.version,
  };
}

/** 重放响应：201 + 原单当前状态 */
async function replayResponse(store, returnId) {
  const body = await resolveCurrentReturnBody(store, returnId);
  return {
    status: Endpoints.createReturn.successStatus,
    body,
    replayed: true,
  };
}

/* =========================================================================
 * 主用例：POST /v1/returns
 * ========================================================================= */

/**
 * 创建退货申请。
 *
 * @param {object} args
 * @param {object} args.identity     身份 { userId, roles:[...] }
 * @param {object} args.headers      请求头（含 Idempotency-Key）
 * @param {object} args.body         请求体 { orderLineId, reasonCode }
 * @param {object} args.store        持久层（findOrderLineForBuyer / findReturnByOrderLine /
 *                                   getIdempotencyRecord / createReturnAtomic / getReturnById）
 * @param {() => Date} [args.clock]  可控时钟
 * @returns {Promise<{status:number, body:object, replayed:boolean}>} 201 或重放返回同体
 */
async function createReturn({ identity, headers, body, store, clock }) {
  // 1) 身份与角色
  const auth = authorize(identity, 'createReturn');

  // 2) 幂等键
  const idempotencyKey = requireIdempotencyKey(headers);

  // 3) 输入校验（含禁止客户端指定 amountFen）
  const validation = validateCreateReturnInput(body);
  if (!validation.ok) {
    if (validation.errors.includes(ErrorCode.AMOUNT_NOT_ALLOWED.code)) {
      throw new HttpError(ErrorCode.AMOUNT_NOT_ALLOWED);
    }
    const spec = { http: 400, code: 'INVALID_INPUT' };
    throw new HttpError(spec, validation.errors.join('; '));
  }

  const now = clock ? clock() : new Date();
  const submittedAt = toIsoMs(now);
  const params = { orderLineId: body.orderLineId, reasonCode: body.reasonCode };
  const fp = fingerprint(params);
  const scopeKey = buildScopeKey(auth.userId, idempotencyKey);

  // 4) 幂等记录先查（作用域：buyer + 接口）
  const existing = await store.getIdempotencyRecord(scopeKey);
  if (existing) {
    if (existing.fingerprint === fp) {
      // 同键同参重放：返回原单的**当前**状态与版本
      return replayResponse(store, existing.returnId);
    }
    throw new HttpError(ErrorCode.IDEMPOTENCY_CONFLICT);
  }

  // 5) 以登录身份读取订单行；不存在或不属于本买家 -> 404（不泄露订单详情）
  const orderLine = await store.findOrderLineForBuyer(params.orderLineId, auth.userId);
  if (!orderLine) {
    throw new HttpError(ErrorCode.NOT_FOUND);
  }
  // 服务端金额校验：必须为合法正整数分（以订单快照为准，绝不取客户端值）
  if (!validateAmountFen(orderLine.amountFen)) {
    // 数据异常视为不可退款订单行，隐藏资源
    throw new HttpError(ErrorCode.NOT_FOUND);
  }

  // 6) 同一订单行已存在受理单（换键重复申请）-> 409 DUPLICATE_APPLICATION
  const existingByLine = await store.findReturnByOrderLine(orderLine.orderLineId);
  if (existingByLine) {
    throw new HttpError(ErrorCode.DUPLICATE_APPLICATION);
  }

  // 7) 组装申请 + 快照 + 初始事件，单事务原子提交（并发由 store 的多键加锁与唯一约束保证）
  const returnRecord = {
    orderLineId: orderLine.orderLineId,
    buyerId: auth.userId,
    amountFen: orderLine.amountFen,
    signedAt: orderLine.signedAt || null,
    returnable: orderLine.returnable === true,
    submittedAt,
    reasonCode: params.reasonCode,
    status: ReturnStatus.CHECKING,
    version: INITIAL_VERSION,
    policyVersion: orderLine.policyVersion || contract.CONTRACT_VERSION,
  };

  const initialEvent = {
    eventType: 'RETURN_ELIGIBILITY_CHECK_REQUESTED',
    routeScope: CREATE_RETURN_ROUTE_SCOPE,
    params,
    createdAt: submittedAt,
    attempts: 0,
    delivered: false,
  };

  const commit = async () => {
    // store.createReturnAtomic 必须在单一事务内完成以下三件事：
    //   a) 按 order_line_id 唯一约束插入 return（并锁定订单行）
    //   b) 按 scopeKey 唯一插入幂等记录（只固化 returnId + 指纹 + buyerId + orderLineId）
    //   c) 插入 outbox 待投递初始事件；三写同成同败
    // 并发冲突时 store 抛 { conflict: 'DUPLICATE_ORDER_LINE' | 'DUPLICATE_IDEMPOTENCY' }，
    // 由本函数重查幂等记录后决定重放或 409。
    return store.createReturnAtomic({
      returnRecord,
      idempotencyRecord: {
        scopeKey,
        fingerprint: fp,
        buyerId: auth.userId,
        orderLineId: orderLine.orderLineId,
        createdAt: submittedAt,
      },
      initialEvent,
    });
  };

  try {
    const created = await commit();
    return {
      status: Endpoints.createReturn.successStatus,
      body: {
        returnId: created.returnId,
        status: created.status,
        version: created.version,
      },
      replayed: false,
    };
  } catch (err) {
    if (err && err.conflict === 'DUPLICATE_IDEMPOTENCY') {
      // 并发下同键已先落库：重查幂等记录，同键同参重放当前单，同键异参 409
      const rec = await store.getIdempotencyRecord(scopeKey);
      if (rec && rec.fingerprint === fp) {
        return replayResponse(store, rec.returnId);
      }
      throw new HttpError(ErrorCode.IDEMPOTENCY_CONFLICT);
    }
    if (err && err.conflict === 'DUPLICATE_ORDER_LINE') {
      // 同一订单行已被另一幂等键先受理：先确认本次键是否已落库（同键同参视为重放）
      const rec = await store.getIdempotencyRecord(scopeKey);
      if (rec && rec.fingerprint === fp) {
        return replayResponse(store, rec.returnId);
      }
      throw new HttpError(ErrorCode.DUPLICATE_APPLICATION);
    }
    throw err;
  }
}

/* =========================================================================
 * 查询助手：幂等重放查询（超时后客户端用原幂等键查询/重试）
 * GET 语义由调用方决定；此处仅暴露“按原幂等键查回原单的当前状态”。
 * ========================================================================= */

async function lookupByIdempotencyKey({ identity, headers, store }) {
  const auth = authorize(identity, 'createReturn');
  const idempotencyKey = requireIdempotencyKey(headers);
  const scopeKey = buildScopeKey(auth.userId, idempotencyKey);
  const rec = await store.getIdempotencyRecord(scopeKey);
  if (!rec) throw new HttpError(ErrorCode.NOT_FOUND);
  // 归属校验：只允许查询本人的申请，跨买家按隐藏资源 404
  const current = await store.getReturnById(rec.returnId);
  if (!current || current.buyerId !== auth.userId) {
    throw new HttpError(ErrorCode.NOT_FOUND);
  }
  return {
    status: 200,
    body: {
      returnId: current.returnId,
      status: current.status,
      version: current.version,
    },
  };
}

module.exports = {
  HttpError,
  CREATE_RETURN_ROUTE_SCOPE,
  requireIdentity,
  authorize,
  fingerprint,
  requireIdempotencyKey,
  buildScopeKey,
  toIsoMs,
  createReturn,
  lookupByIdempotencyKey,
  IDEMPOTENCY_RULES,
};
