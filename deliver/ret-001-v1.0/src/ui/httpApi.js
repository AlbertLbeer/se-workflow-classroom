'use strict';

/*
 * Role 4 real HTTP client adapter for RET-001.
 *
 * Multi-tab identity isolation:
 * - Stores Bearer token in sessionStorage (tab-scoped, NOT shared across tabs).
 * - Always sends credentials: 'omit' so browser cookies never leak across tabs
 *   when one tab logs out or switches accounts.
 */

const C = require('../contracts/returnDomainContract');

const SESSION_TOKEN_KEY = 'RET_SESSION_TOKEN';
const SESSION_USER_KEY = 'RET_SESSION_USER';
const DEFAULT_TIMEOUT_MS = 10000;

const ERROR_CODE_LABELS = {
  UNAUTHORIZED: '登录已过期或未登录，请重新选择演示账号',
  FORBIDDEN_ROLE: '当前角色无权执行此操作',
  NOT_FOUND: '未找到该退货单或无权访问',
  IDEMPOTENCY_CONFLICT: '重复提交参数不一致，请确认内容后重新提交',
  DUPLICATE_APPLICATION: '该订单行已存在退货申请，请直接查看进度',
  VERSION_CONFLICT: '版本已过期，请刷新后重试',
  MISSING_REASON: '必须填写决定依据（理由）',
  INVALID_TRANSITION: '当前单据状态不允许执行此操作，请刷新后重试',
  AMOUNT_NOT_ALLOWED: '禁止客户端指定退款金额',
  INVALID_INPUT: '输入参数格式不正确，请检查后重试',
  INVALID_URL: '请求地址格式不正确',
  PAYLOAD_TOO_LARGE: '请求内容过大，请精简后重试',
  TIMEOUT: '请求超时，请稍后重试',
  NETWORK_ERROR: '网络异常，请检查服务是否启动后重试',
};

let unauthorizedHandler = null;

function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : null;
  return () => {
    if (unauthorizedHandler === fn) unauthorizedHandler = null;
  };
}

function translateErrorMessage(code, rawMessage) {
  const hasCjk = (s) => typeof s === 'string' && /[\u4e00-\u9fff]/.test(s);
  if (hasCjk(rawMessage)) return rawMessage;
  if (code && ERROR_CODE_LABELS[code]) return ERROR_CODE_LABELS[code];
  return rawMessage || code || '请求失败';
}

function parsePositiveIntAmount(val) {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  if (typeof val === 'number') {
    return Number.isSafeInteger(val) && val >= 1 ? val : null;
  }
  return null;
}

function readStorage(key) {
  try {
    return window.sessionStorage.getItem(key);
  } catch (_err) {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (value === null || value === undefined) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, value);
    }
  } catch (_err) {
    /* ignore storage errors */
  }
}

function getStoredToken() {
  return readStorage(SESSION_TOKEN_KEY);
}

function getStoredUser() {
  const raw = readStorage(SESSION_USER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && parsed.id && parsed.role ? parsed : null;
  } catch (_err) {
    return null;
  }
}

function saveSession(token, account) {
  const user = account
    ? {
        id: account.userId || account.id,
        role: (account.roles && account.roles[0]) || account.role,
        roles: account.roles ? account.roles.slice() : [account.role],
        label: account.label || account.userId || account.id,
      }
    : null;
  writeStorage(SESSION_TOKEN_KEY, token || null);
  writeStorage(SESSION_USER_KEY, user ? JSON.stringify(user) : null);
  return user;
}

function clearSession() {
  writeStorage(SESSION_TOKEN_KEY, null);
  writeStorage(SESSION_USER_KEY, null);
}

function hasCapability(role, cap) {
  const caps = C.RoleCapabilities[role] || [];
  return caps.includes(cap);
}

function makeHttpError(http, code, message, body) {
  const translated = translateErrorMessage(code, message);
  const err = new Error(translated);
  err.http = http;
  err.code = code || 'REQUEST_FAILED';
  err.rawMessage = message || code || '';
  if (body !== undefined) err.body = body;
  return err;
}

async function request(path, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    includeAuth = true,
    notifyUnauthorized = true,
  } = options;

  const finalHeaders = { ...headers };
  if (includeAuth) {
    const token = getStoredToken();
    if (token) {
      finalHeaders.Authorization = `Bearer ${token}`;
    }
  }

  let payload;
  if (body !== undefined) {
    finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const controller = new AbortController();
  let timedOut = false;
  let abortedExternally = false;

  const onExternalAbort = () => {
    abortedExternally = true;
    controller.abort();
  };
  if (signal) {
    if (signal.aborted) {
      abortedExternally = true;
      controller.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : null;

  try {
    const res = await fetch(path, {
      method,
      headers: finalHeaders,
      body: payload,
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_err) {
        data = { raw: text };
      }
    }

    if (!res.ok) {
      const errObj = data && data.error && typeof data.error === 'object' ? data.error : null;
      const code = (errObj && errObj.code) || (data && data.code) || `HTTP_${res.status}`;
      const rawMessage = (errObj && errObj.message) || (data && data.message) || code;
      const httpErr = makeHttpError(res.status, code, rawMessage, data);
      if (res.status === 401 && includeAuth) {
        clearSession();
        if (notifyUnauthorized && unauthorizedHandler) {
          try {
            unauthorizedHandler(httpErr);
          } catch (_cbErr) {
            /* ignore listener error */
          }
        }
      }
      throw httpErr;
    }

    return data;
  } catch (err) {
    if (err && typeof err.http === 'number') throw err;
    if (timedOut) {
      throw makeHttpError(0, 'TIMEOUT', '请求超时，请稍后重试');
    }
    if (abortedExternally || (err && err.name === 'AbortError')) {
      const abortErr = new Error('请求已取消');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORTED';
      throw abortErr;
    }
    throw makeHttpError(0, 'NETWORK_ERROR', (err && err.message) || '网络异常');
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

function normalizeExceptionItem(it) {
  if (!it) return it;
  const manualReason = it.manualReason || null;
  const rawNote = it.inspectionNote || it.note || null;
  const isMachineEnum = typeof rawNote === 'string' && /^INSPECTION_(PASS|FAIL|TIMEOUT)/.test(rawNote);
  const inspectionNote = rawNote && rawNote !== manualReason && !isMachineEnum ? rawNote : null;
  return {
    ...it,
    exceptionType: it.exceptionType || it.type || null,
    evidenceRef: it.evidenceRef || null,
    inspectionNote,
    manualReason,
    providerRef: it.providerRef || (it.refund && it.refund.providerRef) || null,
  };
}

function roleReturnPath(user, returnId) {
  const encoded = encodeURIComponent(returnId);
  const role = user && user.role;
  if (role === 'WAREHOUSE') return `/v1/inspections/${encoded}`;
  if (role === 'CUSTOMER_SERVICE') return `/v1/exceptions/${encoded}`;
  if (role === 'RECONCILER') return `/v1/reconcile/${encoded}`;
  return `/v1/returns/${encoded}`;
}

// --- Session helpers ---
async function listAccounts(options = {}) {
  return request('/v1/demo/accounts', { includeAuth: false, signal: options.signal });
}

async function login(accountId) {
  const data = await request('/v1/demo/session', {
    method: 'POST',
    includeAuth: false,
    body: { accountId },
  });
  const user = saveSession(data.token, data.account);
  return { token: data.token, user, account: data.account };
}

async function logout() {
  const token = getStoredToken();
  try {
    if (token) {
      await request('/v1/demo/session', { method: 'DELETE', includeAuth: true, notifyUnauthorized: false });
    }
  } catch (_err) {
    /* still clear local tab session */
  } finally {
    clearSession();
  }
  return { ok: true };
}

async function getSession(options = {}) {
  const token = getStoredToken();
  if (!token) return null;
  try {
    const data = await request('/v1/demo/session', { signal: options.signal, notifyUnauthorized: false });
    if (data && data.account) {
      return saveSession(token, data.account);
    }
    clearSession();
    return null;
  } catch (err) {
    if (err && err.http === 401) {
      clearSession();
      return null;
    }
    throw err;
  }
}

// --- Business API (matching mockApi.js method names) ---
async function getReturn(user, returnId, options = {}) {
  const data = await request(roleReturnPath(user, returnId), { signal: options.signal });
  if (user && user.role === 'CUSTOMER_SERVICE') {
    return normalizeExceptionItem(data);
  }
  return data;
}

async function createReturn(_user, input, idempotencyKey, options = {}) {
  const headers = {};
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  return request('/v1/returns', {
    method: 'POST',
    headers,
    body: input,
    signal: options.signal,
  });
}

async function listOrderLines(options = {}) {
  return request('/v1/order-lines', { signal: options.signal });
}

async function listInspections(_user, options = {}) {
  return request('/v1/inspections', { signal: options.signal });
}

async function listExceptions(_user, exceptionType, options = {}) {
  const query = exceptionType ? `?type=${encodeURIComponent(exceptionType)}` : '';
  const data = await request(`/v1/exceptions${query}`, { signal: options.signal });
  return {
    ...data,
    items: Array.isArray(data && data.items) ? data.items.map(normalizeExceptionItem) : [],
  };
}

async function writeInspection(_user, returnId, payload, options = {}) {
  return request(`/v1/returns/${encodeURIComponent(returnId)}/inspection`, {
    method: 'POST',
    body: payload,
    signal: options.signal,
  });
}

async function postDecision(_user, returnId, payload, options = {}) {
  return request(`/v1/returns/${encodeURIComponent(returnId)}/decision`, {
    method: 'POST',
    body: payload,
    signal: options.signal,
  });
}

// --- Reconciler API ---
async function listReconciles(options = {}) {
  return request('/v1/reconcile', { signal: options.signal });
}

async function confirmReceipt(returnId, payload, options = {}) {
  return request(`/v1/reconcile/${encodeURIComponent(returnId)}/confirm`, {
    method: 'POST',
    body: payload,
    signal: options.signal,
  });
}

// --- Demo Control API (DEMO_ADMIN only) ---
async function demoGetState(options = {}) {
  return request('/v1/demo/control/state', { signal: options.signal });
}

async function demoAdvanceClock(delta) {
  return request('/v1/demo/control/clock/advance', {
    method: 'POST',
    body: delta || {},
  });
}

async function demoResetClock(iso) {
  return request('/v1/demo/control/clock/reset', {
    method: 'POST',
    body: iso ? { iso } : {},
  });
}

async function demoSweepTimeouts() {
  return request('/v1/demo/control/sweep-timeouts', {
    method: 'POST',
    body: {},
  });
}

async function demoSetWorkers(config) {
  return request('/v1/demo/control/workers', {
    method: 'POST',
    body: config || {},
  });
}

async function demoRunWorkers(options = {}) {
  return request('/v1/demo/control/workers/run', {
    method: 'POST',
    body: options,
  });
}

async function demoSetScript(returnId, presetOrBehaviors) {
  const body = Array.isArray(presetOrBehaviors)
    ? { returnId, behaviors: presetOrBehaviors }
    : { returnId, preset: presetOrBehaviors };
  return request('/v1/demo/control/provider/script', {
    method: 'POST',
    body,
  });
}

async function demoSettleReceipt(returnId, amountFen, providerRef) {
  const body = { returnId };
  if (amountFen !== undefined && amountFen !== null && amountFen !== '') {
    const parsed = parsePositiveIntAmount(amountFen);
    if (parsed === null) {
      throw makeHttpError(400, 'INVALID_INPUT', '补发金额必须为正整数（单位：分）');
    }
    body.amountFen = parsed;
  }
  if (providerRef && String(providerRef).trim()) body.providerRef = String(providerRef).trim();
  return request('/v1/demo/control/provider/settle', {
    method: 'POST',
    body,
  });
}

async function demoResetScene() {
  return request('/v1/demo/control/reset', {
    method: 'POST',
    body: {},
  });
}

async function demoTrace(returnId, options = {}) {
  return request(`/v1/demo/control/trace/${encodeURIComponent(returnId)}`, {
    signal: options.signal,
  });
}

const httpApi = {
  // mockApi-compatible methods
  getReturn,
  createReturn,
  listInspections,
  listExceptions,
  writeInspection,
  postDecision,
  _hasCapability: hasCapability,

  // session helpers
  SESSION_TOKEN_KEY,
  SESSION_USER_KEY,
  setUnauthorizedHandler,
  translateErrorMessage,
  getStoredToken,
  getStoredUser,
  clearSession,
  listAccounts,
  login,
  logout,
  getSession,

  // buyer helpers
  listOrderLines,

  // reconciler helpers
  listReconciles,
  confirmReceipt,

  // demo control helpers
  demoGetState,
  demoAdvanceClock,
  demoResetClock,
  demoSweepTimeouts,
  demoSetWorkers,
  demoRunWorkers,
  demoSetScript,
  demoSettleReceipt,
  demoResetScene,
  demoTrace,
};

module.exports = httpApi;
