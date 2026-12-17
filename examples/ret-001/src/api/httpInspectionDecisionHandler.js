/*
 * POST /v1/returns/{id}/inspection 与 POST /v1/returns/{id}/decision 的 HTTP 适配层 (T4)
 *
 * 修订要点：
 *  - 先鉴权（缺身份 401 / 角色不符 403），再取路径参数 {id}（缺失 404），符合 R7 判定顺序。
 *  - 仅接受路径参数 params.id，不绕过路由契约。
 *  - decision 请求体 reason 做 trim 归一（空白 -> null），由 service 统一校验批准和拒绝的依据。
 * 权限：仓库只能写验货结果；客服只能写决定；客服不可标记支付成功（本层无该接口）。
 */

'use strict';

const path = require('path');
const svc = require(path.join(__dirname, '..', 'application', 'inspectionDecisionService.js'));
const { HttpError, authorize } = require(path.join(__dirname, '..', 'application', 'returnApplicationService.js'));
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));
const { errorToHttpResponse, toHttpResponse } = require(path.join(__dirname, 'httpReturnApplicationHandler.js'));

/** 仅接受路径参数 params.id；缺失或空串按隐藏资源 404 处理 */
function extractReturnId(req) {
  const raw = req && req.params && req.params.id;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new HttpError(contract.ErrorCode.NOT_FOUND);
  }
  return raw.trim();
}

/** 归一化请求体：reason 做 trim（空白 -> null），其余字段原样透传 */
function normalizeDecisionBody(body) {
  if (!body || typeof body !== 'object') return body;
  const out = { ...body };
  if ('reason' in out) {
    out.reason = typeof out.reason === 'string' ? out.reason.trim() || null : out.reason;
  }
  return out;
}

async function resolveIdentityOf(req, resolveIdentity) {
  return resolveIdentity ? await resolveIdentity(req) : req && req.identity;
}

/** 生成验货处理器：POST /v1/returns/{id}/inspection */
function makeInspectionHandler({ store, clock, resolveIdentity } = {}) {
  if (!store) throw new Error('store is required');
  return async function handleInspection(req) {
    try {
      // 1) 先鉴权：401 / 403 优先于 404
      const identity = await resolveIdentityOf(req, resolveIdentity);
      const auth = authorize(identity, 'writeInspection');
      // 2) 再取路径参数
      const returnId = extractReturnId(req);
      const result = await svc.recordInspection({
        identity: { userId: auth.userId, roles: auth.roles },
        returnId,
        body: req && req.body,
        store,
        clock,
      });
      return toHttpResponse({ status: result.status, body: result.body });
    } catch (err) {
      return errorToHttpResponse(err);
    }
  };
}

/** 生成客服决定处理器：POST /v1/returns/{id}/decision */
function makeDecisionHandler({ store, clock, resolveIdentity } = {}) {
  if (!store) throw new Error('store is required');
  return async function handleDecision(req) {
    try {
      const identity = await resolveIdentityOf(req, resolveIdentity);
      const auth = authorize(identity, 'writeDecision');
      const returnId = extractReturnId(req);
      const result = await svc.recordDecision({
        identity: { userId: auth.userId, roles: auth.roles },
        returnId,
        body: normalizeDecisionBody(req && req.body),
        store,
        clock,
      });
      return toHttpResponse({ status: result.status, body: result.body });
    } catch (err) {
      return errorToHttpResponse(err);
    }
  };
}

/** 超时扫描处理器（供定时任务/测试调用） */
function makeSweepTimeoutsHandler({ store, clock } = {}) {
  if (!store) throw new Error('store is required');
  return async function handleSweep() {
    return svc.sweepInspectionTimeouts({ store, clock });
  };
}

module.exports = {
  makeInspectionHandler,
  makeDecisionHandler,
  makeSweepTimeoutsHandler,
  extractReturnId,
  normalizeDecisionBody,
};
