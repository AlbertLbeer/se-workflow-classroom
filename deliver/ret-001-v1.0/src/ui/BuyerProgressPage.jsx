'use strict';

/**
 * M5 买家进度页 + 退换货申请表单。
 * 交互约束：
 *  - 提交处理中禁用重复提交；超时后用原幂等键查询/重试。
 *  - 退款确认前不显示到账成功（mayShowRefundSuccess）。
 *  - 幂等键按 买家+订单行 维度存储，切换订单行/买家不误用。
 *  - 无横向滚动：使用 max-width 与百分比宽度，按钮最小 44px 命中。
 */

import React, { memo, useEffect, useRef, useState, useCallback } from 'react';
import C from '../contracts/returnDomainContract';
import defaultMockApi from './mockApi';
import { formatFen, formatTime, statusLabel, nextActionLabel, refundDisplayStatus } from './format';

const POLL_INTERVAL_MS = 2500;
const TERMINAL_STATUSES = new Set([C.ReturnStatus.REFUNDED, C.ReturnStatus.REJECTED]);

const RETURN_REASON_LABELS = {
  NO_LONGER_NEEDED: '不想要了 / 无需退货',
  QUALITY_ISSUE: '质量问题',
  WRONG_ITEM: '发错货',
  DAMAGED: '商品 / 包装破损',
  OTHER: '其他',
};

const ELIGIBILITY_REASON_LABELS = {
  ELIGIBLE: '符合退货资格',
  NOT_SIGNED: '未签收订单，暂不可申请退货',
  OUT_OF_WINDOW: '超出 168 小时退货窗口',
  PRODUCT_NOT_RETURNABLE: '该商品不支持退货',
  ORDER_LINE_NOT_FOUND: '未找到对应订单行',
};

function returnReasonLabel(code) {
  return RETURN_REASON_LABELS[code] || code || '其他';
}

function rejectionReasonText(view) {
  if (!view) return '不符合退货条件或复核未通过';
  if (view.eligibilityReasonCode && view.eligibilityReasonCode !== 'ELIGIBLE') {
    return ELIGIBILITY_REASON_LABELS[view.eligibilityReasonCode] || view.eligibilityReasonCode;
  }
  if (view.decisionReason) {
    return `客服拒绝：${view.decisionReason}`;
  }
  if (Number(view.version) <= 2) {
    return '资格检查未通过';
  }
  return '客服复核未通过';
}

function formatLocalClock(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const LiveLocalClock = memo(function LiveLocalClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <p style={{ fontSize: 12, color: '#475569', margin: 0 }}>当前本地时间：{formatLocalClock(now)}</p>;
});

const TIMELINE_STEPS = [
  { key: 'CHECKING', label: '申请与资格判定' },
  { key: 'WAIT_INSPECTION', label: '待仓库验货' },
  { key: 'DECISION', label: '人工复核 / 已批准' },
  { key: 'REFUNDING', label: '退款处理 / 对账' },
  { key: 'FINAL', label: '渠道确认 / 已拒绝' },
];

function computeTimelineStates(status, confirmed, viewMeta) {
  if (!status) return TIMELINE_STEPS.map((s) => ({ ...s, state: 'pending' }));

  if (status === C.ReturnStatus.REJECTED) {
    const eligCode = viewMeta && viewMeta.eligibilityReasonCode;
    const decReason = viewMeta && viewMeta.decisionReason;
    const ver = viewMeta && Number(viewMeta.version);
    const isEligibilityReject = Boolean(eligCode && eligCode !== 'ELIGIBLE') || (!decReason && Number.isFinite(ver) && ver <= 2);

    return TIMELINE_STEPS.map((step, idx) => {
      if (isEligibilityReject) {
        if (idx === 0) return { ...step, label: '资格未通过', subLabel: '已拒绝', state: 'rejected' };
        return { ...step, state: 'pending' };
      }
      if (idx === 0 || idx === 1) return { ...step, state: 'done' };
      if (idx === 2) return { ...step, label: '人工复核已拒绝', state: 'rejected' };
      return { ...step, state: 'pending' };
    });
  }

  let currentIdx = 0;
  let finalLabel = '渠道确认 / 已拒绝';
  let finalState = 'pending';

  if (status === C.ReturnStatus.CHECKING) {
    currentIdx = 0;
  } else if (status === C.ReturnStatus.WAIT_INSPECTION) {
    currentIdx = 1;
  } else if (status === C.ReturnStatus.REVIEW) {
    currentIdx = 2;
  } else if (status === C.ReturnStatus.APPROVED) {
    currentIdx = 2;
  } else if (status === C.ReturnStatus.REFUNDING || status === C.ReturnStatus.RECONCILE) {
    currentIdx = 3;
  } else if (status === C.ReturnStatus.REFUNDED) {
    currentIdx = 4;
    finalLabel = confirmed ? '渠道已确认退款' : '等待渠道确认';
    finalState = confirmed ? 'done' : 'active';
  }

  return TIMELINE_STEPS.map((step, idx) => {
    const label = idx === 4
      ? finalLabel
      : idx === 2 && status === C.ReturnStatus.REVIEW
        ? '人工复核中'
        : idx === 2 && status === C.ReturnStatus.APPROVED
          ? '已批准待退款'
          : idx === 3 && status === C.ReturnStatus.RECONCILE
            ? '退款对账挂起'
            : step.label;
    if (idx === 4 && status === C.ReturnStatus.REFUNDED) {
      return { ...step, label, state: finalState };
    }
    if (idx < currentIdx) return { ...step, label, state: 'done' };
    if (idx === currentIdx) return { ...step, label, state: 'active' };
    return { ...step, label, state: 'pending' };
  });
}

const IDEMPOTENCY_PREFIX = 'RETURN_IDEMPOTENCY_KEY_V2::';
const IDEMPOTENCY_META_PREFIX = 'RETURN_IDEMPOTENCY_META_V2::';

function storageKey(user, orderLineId) {
  const uid = (user && user.id) || 'ANON';
  return IDEMPOTENCY_PREFIX + JSON.stringify([uid, orderLineId]);
}

function storageMetaKey(user, orderLineId) {
  const uid = (user && user.id) || 'ANON';
  return IDEMPOTENCY_META_PREFIX + JSON.stringify([uid, orderLineId]);
}

function readKey(user, orderLineId) {
  try { return window.sessionStorage.getItem(storageKey(user, orderLineId)); } catch (e) { return null; }
}

function readMeta(user, orderLineId) {
  try {
    const raw = window.sessionStorage.getItem(storageMetaKey(user, orderLineId));
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function writeKey(user, orderLineId, k, reasonCode) {
  try {
    window.sessionStorage.setItem(storageKey(user, orderLineId), k);
    if (reasonCode) {
      window.sessionStorage.setItem(storageMetaKey(user, orderLineId), JSON.stringify({ key: k, reasonCode }));
    }
  } catch (e) { /* ignore */ }
}

// 超时保留原键。确认成功后用已返回的 returnId 导航和查询，幂等键只用于未决提交。
function clearKey(user, orderLineId) {
  try {
    window.sessionStorage.removeItem(storageKey(user, orderLineId));
    window.sessionStorage.removeItem(storageMetaKey(user, orderLineId));
  } catch (e) { /* ignore */ }
}

const primaryBtnStyle = {
  minHeight: 44,
  padding: '0 18px',
  borderRadius: 6,
  border: 'none',
  background: '#1d4ed8',
  color: '#fff',
  fontWeight: 600,
  fontSize: 14,
  cursor: 'pointer',
};

const disabledBtnStyle = {
  background: '#e2e8f0',
  color: '#64748b',
  border: '1px solid #cbd5e1',
  cursor: 'not-allowed',
};

const secondaryBtnStyle = {
  minHeight: 44,
  padding: '0 14px',
  borderRadius: 6,
  border: '1px solid #cbd5e1',
  background: '#fff',
  color: '#0f172a',
  fontSize: 13,
  cursor: 'pointer',
};

const retryBtnStyle = {
  minHeight: 44,
  padding: '0 16px',
  borderRadius: 6,
  border: '1px solid #d97706',
  background: '#fffbeb',
  color: '#92400e',
  fontWeight: 600,
  fontSize: 14,
  cursor: 'pointer',
};

function bannerStyle(type) {
  const palette = type === 'error'
    ? { border: '#fecaca', bg: '#fef2f2', color: '#991b1b' }
    : type === 'warn'
      ? { border: '#fde68a', bg: '#fffbeb', color: '#92400e' }
      : type === 'success'
        ? { border: '#bbf7d0', bg: '#f0fdf4', color: '#166534' }
        : { border: '#bfdbfe', bg: '#eff6ff', color: '#1e40af' };
  return {
    margin: '10px 0 0',
    padding: '10px 12px',
    borderRadius: 6,
    border: `1px solid ${palette.border}`,
    background: palette.bg,
    color: palette.color,
    fontSize: 14,
    overflowWrap: 'anywhere',
  };
}

export default function BuyerProgressPage({ user, returnId, onNavigate, api = defaultMockApi, orderLines, onOrderCreated }) {
  return (
    <BuyerForm
      key={JSON.stringify([user?.id, user?.role])}
      user={user}
      returnId={returnId}
      onNavigate={onNavigate}
      api={api}
      orderLines={orderLines}
      onOrderCreated={onOrderCreated}
    />
  );
}

function BuyerForm({ user, returnId, onNavigate, api, orderLines, onOrderCreated }) {
  const [view, setView] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [pollStoppedReason, setPollStoppedReason] = useState(null);

  const [orderLineId, setOrderLineId] = useState('');
  const [reasonCode, setReasonCode] = useState(C.RETURN_REASON_VALUES[0]);
  const [submitting, setSubmitting] = useState(false);
  const [submitMessage, setSubmitMessage] = useState(null);
  const [pendingKey, setPendingKey] = useState(null);
  const inFlight = useRef(false);
  const idempotencyRef = useRef(null);

  const restorePendingForLine = useCallback((rawLineId, syncReason) => {
    const trimmed = (rawLineId || '').trim();
    if (!trimmed) {
      setPendingKey(null);
      return;
    }
    const stored = readKey(user, trimmed);
    if (!stored) {
      setPendingKey(null);
      return;
    }
    const meta = readMeta(user, trimmed);
    const savedReason = meta && meta.key === stored ? meta.reasonCode : null;
    idempotencyRef.current = { owner: user.id, orderLineId: trimmed, key: stored };
    setPendingKey({ key: stored, owner: user.id, lineId: trimmed, reasonCode: savedReason || null });
    if (syncReason && savedReason && C.RETURN_REASON_VALUES.includes(savedReason)) {
      setReasonCode(savedReason);
    }
  }, [user]);

  useEffect(() => {
    const trimmed = orderLineId.trim();
    if (!trimmed) {
      setPendingKey(null);
      return;
    }
    restorePendingForLine(trimmed, false);
  }, [orderLineId, restorePendingForLine]);

  const requestSeqRef = useRef(0);
  const abortRef = useRef(null);
  const viewRef = useRef(view);
  const orderLinesRef = useRef(orderLines);
  const onOrderCreatedRef = useRef(onOrderCreated);
  const lastSyncedOrderLineSigRef = useRef(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    orderLinesRef.current = orderLines;
  }, [orderLines]);

  useEffect(() => {
    onOrderCreatedRef.current = onOrderCreated;
  }, [onOrderCreated]);

  const fetchReturn = useCallback((silent = false) => {
    if (!returnId) {
      setLoading(false);
      return;
    }
    if (abortRef.current) {
      abortRef.current.abort();
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    if (!silent) {
      setLoading(true);
      setError(null);
      setPollStoppedReason(null);
    }

    const callOptions = controller ? { signal: controller.signal } : undefined;
    api.getReturn(user, returnId, callOptions)
      .then((v) => {
        if (seq !== requestSeqRef.current) return;
        const prev = viewRef.current && viewRef.current.owner === user.id && viewRef.current.returnId === returnId
          ? viewRef.current
          : null;
        const nextView = { ...v, owner: user.id, returnId };
        const nextConfirmed = v.refundConfirmed === true;
        const prevConfirmed = prev ? prev.refundConfirmed === true : false;
        const nextDisplayConfirmed = Boolean(C.mayShowRefundSuccess(v.status, nextConfirmed));
        const viewChanged = Boolean(prev && (prev.status !== v.status || prevConfirmed !== nextConfirmed));
        const lines = Array.isArray(orderLinesRef.current) ? orderLinesRef.current : [];
        const matchedLine = lines.find((l) => l.returnId === returnId) || null;
        const lineMismatch = Boolean(
          matchedLine && (
            matchedLine.returnStatus !== v.status
            || (matchedLine.returnRefundConfirmed === true) !== nextDisplayConfirmed
          ),
        );
        viewRef.current = nextView;
        setView(nextView);
        setError(null);
        setPollStoppedReason(null);
        if ((viewChanged || lineMismatch) && typeof onOrderCreatedRef.current === 'function') {
          const syncSig = `${user.id}|${returnId}|${v.status}|${nextConfirmed ? 1 : 0}`;
          if (lastSyncedOrderLineSigRef.current !== syncSig) {
            lastSyncedOrderLineSigRef.current = syncSig;
            onOrderCreatedRef.current(v);
          }
        }
      })
      .catch((e) => {
        if (seq !== requestSeqRef.current) return;
        if (e && (e.name === 'AbortError' || e.code === 'ABORTED')) return;
        if (e && (e.http === 401 || e.code === 'UNAUTHORIZED')) {
          setPollStoppedReason('unauthorized');
          setError(e.message || '登录已过期，请重新选择演示账号');
          return;
        }
        if (e && (e.http === 404 || e.code === 'NOT_FOUND')) {
          setPollStoppedReason('not_found');
          setError(e.message || '未找到该退货单或无权访问');
          return;
        }
        if (!silent) setError(e.message || '加载失败');
      })
      .finally(() => {
        if (seq === requestSeqRef.current && !silent) {
          setLoading(false);
        }
      });
  }, [api, returnId, user]);

  useEffect(() => {
    viewRef.current = null;
    lastSyncedOrderLineSigRef.current = null;
    setView(null);
    setError(null);
    setPollStoppedReason(null);
    if (!returnId) {
      setLoading(false);
      return undefined;
    }
    fetchReturn(false);
    return () => {
      requestSeqRef.current += 1;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, [returnId, user.id, user.role, fetchReturn]);

  // 非终态时每 2.5s 自动轮询；终态（REFUNDED 且已确认 / REJECTED）或 401/404 停止轮询。
  const currentStatus = view && view.owner === user.id && view.returnId === returnId ? view.status : null;
  const currentConfirmed = view && view.owner === user.id && view.returnId === returnId ? view.refundConfirmed === true : false;
  const isTerminal = currentStatus === C.ReturnStatus.REJECTED || (TERMINAL_STATUSES.has(currentStatus) && currentConfirmed);

  useEffect(() => {
    if (!returnId || !currentStatus || isTerminal || pollStoppedReason) return undefined;
    const timer = setInterval(() => {
      fetchReturn(true);
    }, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [returnId, currentStatus, isTerminal, pollStoppedReason, fetchReturn]);

  const ensureIdempotencyKey = (lineId, targetReason) => {
    const stored = readKey(user, lineId);
    if (idempotencyRef.current && idempotencyRef.current.owner === user.id && idempotencyRef.current.orderLineId === lineId) {
      writeKey(user, lineId, idempotencyRef.current.key, targetReason);
      return idempotencyRef.current.key;
    }
    if (stored) {
      const meta = readMeta(user, lineId);
      const savedReason = (meta && meta.key === stored && meta.reasonCode) || targetReason;
      writeKey(user, lineId, stored, savedReason);
      idempotencyRef.current = { owner: user.id, orderLineId: lineId, key: stored };
      return stored;
    }
    const k = 'IDEM-' + lineId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    writeKey(user, lineId, k, targetReason);
    idempotencyRef.current = { owner: user.id, orderLineId: lineId, key: k };
    return k;
  };

  const lineId = orderLineId.trim();
  const hasPendingForLine = Boolean(pendingKey && pendingKey.owner === user.id && pendingKey.lineId === lineId);
  const pendingReasonMismatch = Boolean(hasPendingForLine && pendingKey.reasonCode && pendingKey.reasonCode !== reasonCode);

  const discardPendingKey = () => {
    if (lineId) clearKey(user, lineId);
    idempotencyRef.current = null;
    setPendingKey(null);
    setSubmitMessage({ type: 'info', text: '已放弃旧的幂等键，现在可以按当前参数重新提交。' });
  };

  const shouldClearKeyOnError = (err) => {
    if (!err) return false;
    if (err.code === 'TIMEOUT' || err.message === 'timeout' || err.code === 'NETWORK_ERROR') return false;
    if (err.code === C.ErrorCode.DUPLICATE_APPLICATION.code) return true;
    if (err.code === C.ErrorCode.IDEMPOTENCY_CONFLICT.code) return true;
    if (typeof err.http === 'number' && err.http >= 400 && err.http < 500 && err.http !== 408 && err.http !== 429) {
      return true;
    }
    return false;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (inFlight.current || submitting) return; // 处理中禁用重复提交
    if (!lineId) {
      setSubmitMessage({ type: 'error', text: '请填写订单行编号' });
      return;
    }
    if (pendingReasonMismatch) {
      setSubmitMessage({
        type: 'warn',
        text: `该订单行已有未决的超时请求（原原因：${returnReasonLabel(pendingKey.reasonCode)}）。请点击“恢复原原因并重试”，或先“放弃旧键”再按新原因提交。`,
      });
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    setSubmitMessage({ type: 'info', text: '处理中，请稍候…' });
    const key = ensureIdempotencyKey(lineId, reasonCode);
    try {
      const res = await api.createReturn(user, { orderLineId: lineId, reasonCode }, key);
      clearKey(user, lineId);
      idempotencyRef.current = null;
      setPendingKey(null);
      setSubmitMessage({ type: 'success', text: '申请已提交，编号 ' + res.returnId });
      if (onOrderCreated) onOrderCreated(res);
      if (onNavigate) onNavigate(res.returnId);
    } catch (err) {
      if (err.code === 'TIMEOUT' || err.message === 'timeout') {
        // 超时：保留原幂等键与原因，允许用同一键重试
        writeKey(user, lineId, key, reasonCode);
        setPendingKey({ key, owner: user.id, lineId, reasonCode });
        setSubmitMessage({ type: 'warn', text: '请求超时，可点击“重试提交”复用原幂等键，或刷新页面后再查询结果。' });
      } else if (err.code === C.ErrorCode.DUPLICATE_APPLICATION.code) {
        clearKey(user, lineId);
        idempotencyRef.current = null;
        setPendingKey(null);
        setSubmitMessage({ type: 'error', text: '该订单行已存在申请，请查看进度。' });
      } else if (err.code === C.ErrorCode.IDEMPOTENCY_CONFLICT.code) {
        clearKey(user, lineId);
        idempotencyRef.current = null;
        setPendingKey(null);
        setSubmitMessage({ type: 'error', text: '重复提交参数不一致，已清理旧键，请确认内容后重新提交。' });
      } else if (shouldClearKeyOnError(err)) {
        clearKey(user, lineId);
        idempotencyRef.current = null;
        setPendingKey(null);
        setSubmitMessage({ type: 'error', text: err.message || '提交失败，请检查参数后重试。' });
      } else {
        setSubmitMessage({ type: 'error', text: err.message || '提交失败，请稍后重试。' });
      }
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  // 超时后以原幂等键重试（同一请求）；按钮在 submitting 时禁用
  const retryWithSameKey = useCallback(async () => {
    if (inFlight.current || submitting || !pendingKey || !lineId || pendingKey.owner !== user.id || pendingKey.lineId !== lineId) return;
    if (pendingKey.reasonCode && pendingKey.reasonCode !== reasonCode) return;
    inFlight.current = true;
    setSubmitting(true);
    setSubmitMessage({ type: 'info', text: '正在复用原幂等键重试…' });
    try {
      const res = await api.createReturn(user, { orderLineId: lineId, reasonCode }, pendingKey.key);
      clearKey(user, lineId);
      idempotencyRef.current = null;
      setPendingKey(null);
      setSubmitMessage({ type: 'success', text: '申请已提交，编号 ' + res.returnId });
      if (onOrderCreated) onOrderCreated(res);
      if (onNavigate) onNavigate(res.returnId);
    } catch (err) {
      if (shouldClearKeyOnError(err)) {
        clearKey(user, lineId);
        idempotencyRef.current = null;
        setPendingKey(null);
      }
      setSubmitMessage({
        type: err.code === 'TIMEOUT' || err.message === 'timeout' ? 'warn' : 'error',
        text: err.code === 'TIMEOUT' || err.message === 'timeout'
          ? '仍超时，请保留原幂等键稍后再次重试。'
          : (err.message || '重试失败，请稍后重试。'),
      });
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }, [api, submitting, pendingKey, lineId, reasonCode, user, onNavigate, onOrderCreated]);

  const display = refundDisplayStatus(view, C.mayShowRefundSuccess);

  const isLineRefundConfirmed = (l) => {
    if (l.returnStatus !== C.ReturnStatus.REFUNDED) return false;
    if (l.returnRefundConfirmed === true) return true;
    return Boolean(view && view.owner === user.id && view.returnId === l.returnId && view.status === C.ReturnStatus.REFUNDED && view.refundConfirmed === true);
  };

  return (
    <div className="page" style={{ overflowWrap: 'anywhere', maxWidth: 760, margin: '0 auto', padding: 16, boxSizing: 'border-box', minWidth: 0 }}>
      <h1 style={{ fontSize: 20, margin: '0 0 12px', color: '#0f172a' }}>退货进度</h1>

      <form onSubmit={handleSubmit} style={{ marginBottom: 16, background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, padding: 16, display: 'grid', gap: 12, minWidth: 0 }}>
        {Array.isArray(orderLines) && orderLines.length > 0 && (
          <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
            <label style={{ display: 'grid', gap: 4, fontSize: 14, minWidth: 0 }}>
              <span>快速选择我的订单行（可选）</span>
              <select
                value={orderLines.some((l) => l.orderLineId === orderLineId) ? orderLineId : ''}
                onChange={(e) => {
                  const next = e.target.value;
                  if (next) {
                    setOrderLineId(next);
                    restorePendingForLine(next, true);
                  }
                }}
                disabled={submitting}
                style={{ width: '100%', minWidth: 0, minHeight: 44, padding: '0 10px', boxSizing: 'border-box', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', fontSize: 14 }}
              >
                <option value="">— 选择订单行或下方手动输入 —</option>
                {orderLines.map((line) => (
                  <option key={line.orderLineId} value={line.orderLineId}>
                    {line.orderLineId} · {formatFen(line.amountFen)} · {line.returnId
                      ? `已申请(${line.returnId}/${statusLabel(line.returnStatus, isLineRefundConfirmed(line))})`
                      : line.returnable === false
                        ? '不可退'
                        : !line.signedAt
                          ? '未签收'
                          : line.eligibilityReasonCode === 'OUT_OF_WINDOW'
                            ? '已超期'
                            : '可申请'}
                  </option>
                ))}
              </select>
            </label>
            {orderLines.some((l) => l.returnId) && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, minWidth: 0 }}>
                {orderLines.filter((l) => l.returnId).map((l) => {
                  const active = l.returnId === returnId;
                  return (
                    <button
                      key={l.returnId}
                      type="button"
                      onClick={() => onNavigate && onNavigate(l.returnId)}
                      style={{
                        minHeight: 44,
                        padding: '0 10px',
                        borderRadius: 6,
                        border: active ? '2px solid #2563eb' : '1px solid #cbd5e1',
                        background: active ? '#eff6ff' : '#fff',
                        color: '#0f172a',
                        fontWeight: active ? 600 : 400,
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      {l.returnId}{l.demoAlias ? ` (${l.demoAlias})` : ''} · {statusLabel(l.returnStatus, isLineRefundConfirmed(l))}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
        <label style={{ display: 'grid', gap: 4, fontSize: 14, minWidth: 0 }}>
          <span>订单行编号</span>
          <input
            value={orderLineId}
            onChange={(e) => setOrderLineId(e.target.value)}
            placeholder="例如 OL-DEMO-001"
            disabled={submitting}
            style={{ width: '100%', minWidth: 0, minHeight: 44, padding: '0 10px', boxSizing: 'border-box', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 14 }}
          />
        </label>
        <label style={{ display: 'grid', gap: 4, fontSize: 14, minWidth: 0 }}>
          <span>申请原因</span>
          <select
            value={reasonCode}
            onChange={(e) => setReasonCode(e.target.value)}
            disabled={submitting}
            style={{ width: '100%', minWidth: 0, minHeight: 44, padding: '0 10px', boxSizing: 'border-box', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', fontSize: 14 }}
          >
            {C.RETURN_REASON_VALUES.map((v) => (
              <option key={v} value={v}>{returnReasonLabel(v)}</option>
            ))}
          </select>
        </label>

        {pendingReasonMismatch && (
          <div role="alert" style={{ padding: '10px 12px', borderRadius: 6, border: '1px solid #fde68a', background: '#fffbeb', color: '#92400e', fontSize: 13, display: 'grid', gap: 8 }}>
            <div>
              检测到该订单行存在待重试的超时请求（原申请原因：<strong>{returnReasonLabel(pendingKey.reasonCode)}</strong>）。当前选择已修改为「{returnReasonLabel(reasonCode)}」，直接提交会触发参数冲突（409）。
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => setReasonCode(pendingKey.reasonCode)}
                disabled={submitting}
                style={{ ...retryBtnStyle, minHeight: 44 }}
              >
                恢复原原因并重试
              </button>
              <button
                type="button"
                onClick={discardPendingKey}
                disabled={submitting}
                style={{ ...secondaryBtnStyle, borderColor: '#dc2626', color: '#991b1b' }}
              >
                放弃旧键并重新提交
              </button>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="submit"
            disabled={submitting}
            style={submitting ? { ...primaryBtnStyle, ...disabledBtnStyle } : primaryBtnStyle}
            aria-busy={submitting}
          >
            {submitting ? '处理中…' : '提交申请'}
          </button>
          {hasPendingForLine && !pendingReasonMismatch && (
            <>
              <button
                type="button"
                onClick={retryWithSameKey}
                disabled={submitting}
                style={submitting ? { ...retryBtnStyle, ...disabledBtnStyle } : retryBtnStyle}
              >
                重试提交（复用原幂等键）
              </button>
              <button
                type="button"
                onClick={discardPendingKey}
                disabled={submitting}
                style={secondaryBtnStyle}
              >
                放弃旧键
              </button>
            </>
          )}
        </div>
        {submitMessage && (
          <p role="status" style={bannerStyle(submitMessage.type)}>
            {submitMessage.text}
          </p>
        )}
      </form>

      {loading && <p style={{ fontSize: 14, color: '#475569' }}>加载中…</p>}
      {error && <p role="alert" style={bannerStyle('error')}>{error}</p>}

      {view && view.owner === user.id && view.returnId === returnId && (
        <section aria-label="申请详情" style={{ border: '1px solid #cbd5e1', borderRadius: 8, padding: 16, background: '#fff', minWidth: 0 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <h2 style={{ fontSize: 16, margin: 0, color: '#0f172a' }}>退货单 {returnId}</h2>
            <button
              type="button"
              onClick={() => fetchReturn(false)}
              disabled={loading}
              style={loading ? { ...secondaryBtnStyle, ...disabledBtnStyle } : secondaryBtnStyle}
            >
              {loading ? '刷新中…' : '手动刷新'}
            </button>
          </div>

          <ol aria-label="退货进度时间线" className="ret-timeline">
            {computeTimelineStates(view.status, display.confirmed, view).map((step, idx) => {
              const colors = step.state === 'done'
                ? { bg: '#f0fdf4', border: '#86efac', text: '#166534' }
                : step.state === 'active'
                  ? { bg: '#eff6ff', border: '#60a5fa', text: '#1e40af' }
                  : step.state === 'rejected'
                    ? { bg: '#fef2f2', border: '#fca5a5', text: '#991b1b' }
                    : { bg: '#f8fafc', border: '#cbd5e1', text: '#475569' };
              return (
                <li
                  key={step.key}
                  className="ret-timeline-item"
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    border: `1px solid ${colors.border}`,
                    background: colors.bg,
                    color: colors.text,
                    fontSize: 12,
                    fontWeight: step.state === 'active' || step.state === 'done' || step.state === 'rejected' ? 600 : 400,
                    minWidth: 0,
                  }}
                >
                  <div style={{ opacity: 0.85 }}>{idx + 1}.</div>
                  <div style={{ minWidth: 0 }}>
                    <div>{step.label}</div>
                    {step.subLabel && (
                      <div style={{ fontSize: 11, fontWeight: 400, opacity: 0.85, marginTop: 2 }}>{step.subLabel}</div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          <div style={{ display: 'grid', gap: 6, fontSize: 14, color: '#0f172a' }}>
            <p style={{ margin: 0 }}><strong>状态：</strong>{statusLabel(view.status, display.confirmed)}</p>
            <p style={{ margin: 0 }}><strong>版本：</strong>v{view.version}</p>
            <p style={{ margin: 0 }}><strong>退款金额：</strong>{formatFen(view.amountFen)}</p>
            <p style={{ margin: 0 }}><strong>更新时间：</strong>{formatTime(view.updatedAt)}</p>
            <p style={{ margin: 0 }}><strong>下一步动作：</strong>{view.status === C.ReturnStatus.REFUNDED && !display.confirmed ? '等待渠道确认' : nextActionLabel(view.nextAction)}</p>
            {view.status === C.ReturnStatus.REJECTED && (
              <p style={{ margin: 0 }}><strong>拒绝原因：</strong>{rejectionReasonText(view)}</p>
            )}
            <p data-testid="refund-display" style={{ margin: 0 }}>
              <strong>退款提示：</strong>{view.status === C.ReturnStatus.REJECTED ? '无退款（申请已拒绝）' : display.text}
            </p>
          </div>

          {view.status === C.ReturnStatus.REJECTED ? (
            <p role="status" style={bannerStyle('error')}>
              申请已拒绝（{rejectionReasonText(view)}），流程已结束。
            </p>
          ) : display.confirmed ? (
            <p role="status" style={bannerStyle('success')}>
              退款已完成，渠道已确认。
            </p>
          ) : (
            <p role="status" style={bannerStyle('warn')}>
              尚未收到渠道回执确认，请以最终结果为准。
            </p>
          )}
          <div style={{ marginTop: 10, display: 'grid', gap: 2 }}>
            <p style={{ fontSize: 12, color: '#475569', margin: 0 }}>
              {pollStoppedReason === 'unauthorized'
                ? '登录已过期，自动轮询已停止。'
                : pollStoppedReason === 'not_found'
                  ? '未找到该退货单或无权访问，自动轮询已停止。'
                  : isTerminal
                    ? '已到达终态，自动轮询已停止。'
                    : '非终态，每 2.5 秒自动轮询更新…'}
            </p>
            <LiveLocalClock />
          </div>
        </section>
      )}
    </div>
  );
}
