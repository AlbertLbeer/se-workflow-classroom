/*
 * M3 仓库验收与争议处理 — 应用服务 (T4 / inspection_and_decision_api)
 * 依赖契约: src/contracts/returnDomainContract.js (T1)
 *
 * 客服批准与拒绝均需非空依据。验货与决定交给存储层在同一把锁内
 * 依次去重、检查版本和状态，再写入变更和审计。终态迟到事件仅审计。
 */

'use strict';

const { createHash } = require('node:crypto');
const path = require('path');
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));
const { HttpError, authorize, toIsoMs } = require(path.join(__dirname, 'returnApplicationService.js'));

const {
  ReturnStatus,
  InspectionResult,
  CustomerDecision,
  INSPECTION_TIMEOUT_MS,
  ErrorCode,
  validateInspectionInput,
  validateDecisionInput,
} = contract;


/* =========================================================================
 * 辅助
 * ========================================================================= */

function normalizeReason(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeEventId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validationError(errors) {
  const spec = { http: 400, code: 'INVALID_INPUT' };
  return new HttpError(spec, errors.join('; '));
}

function mapTransitionError(err) {
  if (err?.conflict === 'IDEMPOTENCY_CONFLICT') return new HttpError(ErrorCode.IDEMPOTENCY_CONFLICT);
  if (err && err.conflict === 'VERSION_CONFLICT') return new HttpError(ErrorCode.VERSION_CONFLICT);
  if (err && err.conflict === 'INVALID_TRANSITION') return new HttpError(ErrorCode.INVALID_TRANSITION);
  if (err && err.code === 'NOT_FOUND') return new HttpError(ErrorCode.NOT_FOUND);
  return err;
}

async function transitionAtomically(store, args) {
  try {
    return await store.transition(args);
  } catch (err) {
    throw mapTransitionError(err);
  }
}

async function applyEvent(store, args, details) {
  const updated = await transitionAtomically(store, { ...args, externalEvent: true });
  const { returnId, status, version, duplicate, lateEvent } = updated;
  const body = { returnId, status, version };
  if (duplicate) body.duplicate = true;
  if (lateEvent) body.lateEvent = true;
  if (!duplicate && !lateEvent) Object.assign(body, details);
  return { status: 200, body };
}

/* =========================================================================
 * 超时转人工
 * ========================================================================= */

async function tryTransferToReviewByTimeout({ store, returnId, clock }) {
  const nowIso = toIsoMs(clock ? clock() : new Date());
  const current = await store.getReturnById(returnId);
  if (!current) throw new HttpError(ErrorCode.NOT_FOUND);
  if (current.status !== ReturnStatus.WAIT_INSPECTION) return null;

  // 只按实际进入等待验货的时间计时。历史单可从资格通过审计恢复。
  const parseTime = value => typeof value === 'string' && /Z$/.test(value) ? Date.parse(value) : NaN;
  const submitted = parseTime(current.submittedAt);
  const validStart = time => Number.isFinite(time) && (!Number.isFinite(submitted) || time >= submitted);
  let startedMs = parseTime(current.inspectionStartedAt);
  let source = 'inspectionStartedAt';
  if (!validStart(startedMs)) {
    const audits = await store.listAudits?.(returnId) || [];
    const entry = audits.slice().reverse().find(a => a.returnId === returnId &&
      a.operatorId === 'SYSTEM_ELIGIBILITY' && a.fromStatus === ReturnStatus.CHECKING &&
      a.toStatus === ReturnStatus.WAIT_INSPECTION && !a.lateEvent);
    startedMs = parseTime(entry?.businessAt);
    if (!validStart(startedMs)) return null;
    source = 'eligibility-audit';
  }
  const nowMs = new Date(nowIso).getTime();
  if (!Number.isFinite(startedMs) || nowMs - startedMs < INSPECTION_TIMEOUT_MS) return null;

  const timeoutRequest = `TIMEOUT-${returnId}-${current.version}`;
  const updated = await transitionAtomically(store, {
    returnId,
    expectedVersion: current.version,
    expectedStatus: ReturnStatus.WAIT_INSPECTION,
    toStatus: ReturnStatus.REVIEW,
    patch: { inspectionResult: 'TIMEOUT', nextAction: 'CONTACT_SUPPORT' },
    audit: {
      operatorId: 'SYSTEM_INSPECTION_TIMEOUT',
      businessAt: nowIso,
      fromStatus: ReturnStatus.WAIT_INSPECTION,
      toStatus: ReturnStatus.REVIEW,
      reason: `INSPECTION_TIMEOUT_${INSPECTION_TIMEOUT_MS}ms`,
      requestId: timeoutRequest,
      evidenceRef: source + '/' + new Date(startedMs).toISOString(),
    },
  });
  return updated;
}

async function sweepInspectionTimeouts({ store, clock }) {
  const candidates = await store.listReturnsByStatus(ReturnStatus.WAIT_INSPECTION);
  const moved = [];
  for (const item of candidates) {
    try {
      const r = await tryTransferToReviewByTimeout({ store, returnId: item.returnId, clock });
      if (r) moved.push(r.returnId);
    } catch (err) {
      if (err instanceof HttpError && err.http === 409) continue;
      throw err;
    }
  }
  return moved;
}

/* =========================================================================
 * 仓库验货事件：POST /v1/returns/{id}/inspection
 * ========================================================================= */

async function recordInspection({ identity, returnId, body, store, clock }) {
  const auth = authorize(identity, 'writeInspection');

  const payload = body || {};
  const eventId = normalizeEventId(payload.eventId);
  const validation = validateInspectionInput({
    eventId,
    result: payload.result,
    version: payload.version,
  });
  if (!validation.ok) throw validationError(validation.errors);

  const nowIso = toIsoMs(clock ? clock() : new Date());
  const target = payload.result === InspectionResult.PASS ? ReturnStatus.APPROVED : ReturnStatus.REVIEW;
  return applyEvent(store, {
    returnId,
    expectedVersion: payload.version,
    expectedStatus: ReturnStatus.WAIT_INSPECTION,
    toStatus: target,
    patch: {
      inspectionResult: payload.result,
      inspectionEventId: eventId,
      nextAction: target === ReturnStatus.APPROVED ? 'WAIT_REFUND' : 'CONTACT_SUPPORT',
    },
    audit: {
      eventId,
      operatorId: auth.userId,
      businessAt: nowIso,
      fromStatus: ReturnStatus.WAIT_INSPECTION,
      toStatus: target,
      reason: `INSPECTION_${payload.result}`,
      requestId: eventId,
      evidenceRef: `inspection:${eventId}`,
    },
  }, { inspectionResult: payload.result });
}

/* =========================================================================
 * 客服决定：POST /v1/returns/{id}/decision
 * ========================================================================= */

async function recordDecision({ identity, returnId, body, store, clock }) {
  const auth = authorize(identity, 'writeDecision');

  const payload = body || {};
  const reason = normalizeReason(payload.reason);
  // 缺省事件号只合并同一操作人、同一版本、相同决定和依据的重试。
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([returnId, auth.userId, payload.version, payload.decision, reason]))
    .digest('hex');
  const eventId = normalizeEventId(payload.eventId) || 'DECISION-' + fingerprint;

  const validation = validateDecisionInput({
    eventId,
    decision: payload.decision,
    reason,
    version: payload.version,
  });
  if (!validation.ok) {
    if (validation.errors.includes(ErrorCode.MISSING_REASON.code)) {
      throw new HttpError(ErrorCode.MISSING_REASON);
    }
    throw validationError(validation.errors);
  }

  const nowIso = toIsoMs(clock ? clock() : new Date());
  const target =
    payload.decision === CustomerDecision.APPROVE ? ReturnStatus.APPROVED : ReturnStatus.REJECTED;
  return applyEvent(store, {
    returnId,
    expectedVersion: payload.version,
    fingerprint,
    expectedStatus: ReturnStatus.REVIEW,
    toStatus: target,
    patch: {
      decisionEventId: eventId,
      decisionReason: reason,
      nextAction: target === ReturnStatus.APPROVED ? 'WAIT_REFUND' : 'REJECTED',
    },
    audit: {
      eventId,
      operatorId: auth.userId,
      businessAt: nowIso,
      fromStatus: ReturnStatus.REVIEW,
      toStatus: target,
      reason,
      requestId: eventId,
      evidenceRef: `decision:${eventId}`,
    },
  }, { decision: payload.decision });
}

module.exports = {
  recordInspection,
  recordDecision,
  sweepInspectionTimeouts,
  tryTransferToReviewByTimeout,
  normalizeReason,
  normalizeEventId,
};
