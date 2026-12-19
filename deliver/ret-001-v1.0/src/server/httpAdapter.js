'use strict';

const DEFAULT_ERROR_CODE_BY_STATUS = Object.freeze({
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN_ROLE',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  422: 'UNPROCESSABLE_ENTITY',
  500: 'INTERNAL_ERROR',
});

function setCommonHeaders(res, extraHeaders = {}) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [key, value] of Object.entries(extraHeaders || {})) {
    if (value !== undefined) res.setHeader(key, value);
  }
}

function sendJson(res, status, data, headers, onEnd) {
  if (res.headersSent || res.writableEnded) return;
  setCommonHeaders(res, headers);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const payload = JSON.stringify(data);
  res.writeHead(status);
  if (typeof onEnd === 'function') {
    res.end(payload, onEnd);
  } else {
    res.end(payload);
  }
}

function sendRawJson(res, status, jsonString, headers) {
  if (res.headersSent || res.writableEnded) return;
  setCommonHeaders(res, headers);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.writeHead(status);
  res.end(jsonString);
}

function sendError(res, status, code, message, headers, onEnd) {
  const errCode = code || DEFAULT_ERROR_CODE_BY_STATUS[status] || 'ERROR';
  const errMessage = message || errCode;
  sendJson(res, status, { error: { code: errCode, message: errMessage } }, headers, onEnd);
}

/**
 * Normalize return values from existing RET-001 handlers without double-stringifying JSON.
 *
 * Supported shapes:
 *  - { status, headers?, body } where typeof body === 'string' (pass-through)
 *  - { status, headers?, body } where body is object/array (single JSON.stringify)
 *  - { status, headers?, body: undefined } (error envelope for >=400, empty {} otherwise)
 *  - Array (wrapped as { moved: result } with 200)
 *  - Other plain value (200 JSON)
 */
function adaptHandlerResult(res, result) {
  if (Array.isArray(result)) {
    return sendJson(res, 200, { moved: result });
  }
  if (result && typeof result === 'object' && typeof result.status === 'number') {
    const status = result.status;
    const headers = result.headers || {};
    if (typeof result.body === 'string') {
      return sendRawJson(res, status, result.body, headers);
    }
    if (result.body === undefined || result.body === null) {
      if (status >= 400) {
        const code = DEFAULT_ERROR_CODE_BY_STATUS[status] || 'ERROR';
        return sendError(res, status, code, code, headers);
      }
      setCommonHeaders(res, headers);
      res.writeHead(status);
      res.end();
      return;
    }
    return sendJson(res, status, result.body, headers);
  }
  return sendJson(res, 200, result === undefined ? {} : result);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        chunks.length = 0;

        // Bounded O(1)-memory drain prevents Windows TCP RST (ECONNRESET) when clients
        // are still streaming >1MB bodies (e.g. 5MB–20MB fetch uploads), while still
        // tearing down abusive streams exceeding 64MB or 2s.
        const maxDrainBytes = 64 * 1024 * 1024;
        let drained = total;
        let drainDone = false;
        const stopDrain = (shouldDestroy) => {
          if (drainDone) return;
          drainDone = true;
          clearTimeout(drainTimer);
          req.removeListener('data', onDrain);
          req.removeListener('end', onDrainEnd);
          req.removeListener('error', onDrainErr);
          if (shouldDestroy && req.socket && !req.socket.destroyed) {
            req.socket.destroy();
          }
        };
        const drainTimer = setTimeout(() => stopDrain(true), 2000);
        if (typeof drainTimer.unref === 'function') drainTimer.unref();
        const onDrain = (extra) => {
          drained += extra.length;
          if (drained > maxDrainBytes) stopDrain(true);
        };
        const onDrainEnd = () => stopDrain(false);
        const onDrainErr = () => stopDrain(true);
        req.on('data', onDrain);
        req.on('end', onDrainEnd);
        req.on('error', onDrainErr);
        req.resume();

        fail(Object.assign(new Error('Request body too large'), {
          http: 413,
          code: 'PAYLOAD_TOO_LARGE',
        }));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('JSON body must be an object'), { http: 400, code: 'INVALID_JSON' }));
        }
        resolve(parsed);
      } catch (_err) {
        reject(Object.assign(new Error('Invalid JSON body'), { http: 400, code: 'INVALID_JSON' }));
      }
    };

    const onError = (err) => {
      fail(Object.assign(err, { http: 400, code: 'REQUEST_ERROR' }));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch (_err) {
      out[key] = rawVal;
    }
  }
  return out;
}

module.exports = {
  sendJson,
  sendRawJson,
  sendError,
  adaptHandlerResult,
  readJsonBody,
  parseCookies,
};
