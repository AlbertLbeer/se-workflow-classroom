/*
 * POST /v1/returns 与幂等查询的 HTTP 适配层 (T2 / return_application_api)
 *
 * 职责：把请求对象（headers/body/identity）转成服务调用，并把 HttpError 映射为
 * 契约规定的 HTTP 状态码与最小响应体。不含路由注册与鉴权中间件实现，
 * 仅提供可直接嵌入 Express/Koa/原生 http 的纯处理函数，便于压测与单测注入 clock/store。
 *
 * 说明（T14 修订）：幂等重放与幂等查询返回的 { returnId, status, version } 均为
 * 申请主记录的当前值，调用方（M5 进度页）应以此为准刷新展示。
 */

'use strict';

const path = require('path');
const svc = require(path.join(__dirname, '..', 'application', 'returnApplicationService.js'));
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

const { HttpError } = svc;

/** 统一的错误到响应映射 */
function toHttpResponse(result) {
  return {
    status: result.status,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result.body),
  };
}

function errorToHttpResponse(err) {
  if (err instanceof HttpError) {
    return toHttpResponse({ status: err.http, body: err.toJSON() });
  }
  // 未预期错误：不泄露内部细节，也不含订单信息
  return toHttpResponse({
    status: 500,
    body: { error: { code: 'INTERNAL_ERROR', message: 'INTERNAL_ERROR' } },
  });
}

/**
 * 生成 POST /v1/returns 处理器。
 * 依赖注入：store、可选 clock、以及从底层请求抽取身份的 resolveIdentity。
 */
function makeCreateReturnHandler({ store, clock, resolveIdentity } = {}) {
  if (!store) throw new Error('store is required');
  return async function handleCreateReturn(req) {
    try {
      const identity = resolveIdentity ? await resolveIdentity(req) : req && req.identity;
      const result = await svc.createReturn({
        identity,
        headers: req && req.headers,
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

/**
 * 生成幂等查询处理器：超时后客户端携带原 Idempotency-Key 查询原单当前状态。
 */
function makeLookupHandler({ store, resolveIdentity } = {}) {
  if (!store) throw new Error('store is required');
  return async function handleLookup(req) {
    try {
      const identity = resolveIdentity ? await resolveIdentity(req) : req && req.identity;
      const result = await svc.lookupByIdempotencyKey({
        identity,
        headers: req && req.headers,
        store,
      });
      return toHttpResponse({ status: result.status, body: result.body });
    } catch (err) {
      return errorToHttpResponse(err);
    }
  };
}

module.exports = {
  makeCreateReturnHandler,
  makeLookupHandler,
  toHttpResponse,
  errorToHttpResponse,
  contract,
};
