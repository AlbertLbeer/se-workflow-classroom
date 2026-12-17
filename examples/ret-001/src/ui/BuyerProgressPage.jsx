'use strict';

/**
 * M5 买家进度页 + 退换货申请表单。
 * 交互约束：
 *  - 提交处理中禁用重复提交；超时后用原幂等键查询/重试。
 *  - 退款确认前不显示到账成功（mayShowRefundSuccess）。
 *  - 幂等键按 买家+订单行 维度存储，切换订单行/买家不误用。
 *  - 无横向滚动：使用 max-width 与百分比宽度，按钮最小 44px 命中。
 */

import React, { useEffect, useRef, useState, useCallback } from 'react';
import C from '../contracts/returnDomainContract';
import api from './mockApi';
import { formatFen, formatTime, statusLabel, nextActionLabel, refundDisplayStatus } from './format';

const IDEMPOTENCY_PREFIX = 'RETURN_IDEMPOTENCY_KEY_V2::';

function storageKey(user, orderLineId) {
  const uid = (user && user.id) || 'ANON';
  return IDEMPOTENCY_PREFIX + JSON.stringify([uid,orderLineId]);
}

function readKey(user, orderLineId) {
  try { return window.sessionStorage.getItem(storageKey(user, orderLineId)); } catch (e) { return null; }
}

function writeKey(user, orderLineId, k) {
  try { window.sessionStorage.setItem(storageKey(user, orderLineId), k); } catch (e) { /* ignore */ }
}

// 超时保留原键。确认成功后用已返回的 returnId 导航和查询，幂等键只用于未决提交。
function clearKey(user, orderLineId) {
  try { window.sessionStorage.removeItem(storageKey(user, orderLineId)); } catch (e) { /* ignore */ }
}

export default function BuyerProgressPage({ user, returnId, onNavigate }) {
  return <BuyerForm key={JSON.stringify([user?.id,user?.role])} user={user} returnId={returnId} onNavigate={onNavigate} />;
}
function BuyerForm({user,returnId,onNavigate}) {
  const [view, setView] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const [orderLineId, setOrderLineId] = useState('');
  const [reasonCode, setReasonCode] = useState(C.RETURN_REASON_VALUES[0]);
  const [submitting, setSubmitting] = useState(false);
  const [submitMessage, setSubmitMessage] = useState(null);
  const [pendingKey, setPendingKey] = useState(null);
  const inFlight = useRef(false);
  const idempotencyRef = useRef(null);

  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    setView(null);
    setError(null);
    if (!returnId) { setLoading(false); return undefined; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api.getReturn(user, returnId)
      .then((v) => { if (!cancelled) setView({...v, owner:user.id, returnId}); })
      .catch((e) => { if (!cancelled) setError(e.message || '加载失败'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [returnId, user.id, user.role]);

  const ensureIdempotencyKey = (lineId) => {
    const stored = readKey(user, lineId);
    if (idempotencyRef.current && idempotencyRef.current.owner === user.id && idempotencyRef.current.orderLineId === lineId) {
      return idempotencyRef.current.key;
    }
    if (stored) {
      idempotencyRef.current = { owner: user.id, orderLineId: lineId, key: stored };
      return stored;
    }
    const k = 'IDEM-' + lineId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    writeKey(user, lineId, k);
    idempotencyRef.current = { owner: user.id, orderLineId: lineId, key: k };
    return k;
  };

  const lineId = orderLineId.trim();

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (inFlight.current || submitting) return; // 处理中禁用重复提交
    if (!lineId) {
      setSubmitMessage({ type: 'error', text: '请填写订单行编号' });
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    setSubmitMessage({ type: 'info', text: '处理中，请稍候…' });
    const key = ensureIdempotencyKey(lineId);
    try {
      const res = await api.createReturn(user, { orderLineId: lineId, reasonCode }, key);
      clearKey(user, lineId);
      idempotencyRef.current = null;
      setPendingKey(null);
      setSubmitMessage({ type: 'success', text: '申请已提交，编号 ' + res.returnId });
      if (onNavigate) onNavigate(res.returnId);
    } catch (err) {
      if (err.code === 'TIMEOUT' || err.message === 'timeout') {
        // 超时：保留原幂等键，允许用同一键重试
        setPendingKey({key,owner:user.id,lineId,reasonCode});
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
    if (inFlight.current || submitting || !pendingKey || !lineId || pendingKey.owner!==user.id || pendingKey.lineId!==lineId || pendingKey.reasonCode!==reasonCode) return;
    inFlight.current = true;
    setSubmitting(true);
    setSubmitMessage({ type: 'info', text: '正在复用原幂等键重试…' });
    try {
      const res = await api.createReturn(user, { orderLineId: lineId, reasonCode }, pendingKey.key);
      clearKey(user, lineId);
      idempotencyRef.current = null;
      setPendingKey(null);
      setSubmitMessage({ type: 'success', text: '申请已提交，编号 ' + res.returnId });
      if (onNavigate) onNavigate(res.returnId);
    } catch (err) {
      if (err.code === C.ErrorCode.IDEMPOTENCY_CONFLICT.code || err.code === C.ErrorCode.DUPLICATE_APPLICATION.code) {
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
  }, [submitting, pendingKey, lineId, reasonCode, user, onNavigate]);

  const display = refundDisplayStatus(view, C.mayShowRefundSuccess);

  return (
    <div className="page" style={{ overflowWrap:"anywhere", maxWidth: 720, margin: '0 auto', padding: 16, boxSizing: 'border-box' }}>
      <h1 style={{ fontSize: 20 }}>退货进度</h1>

      <form onSubmit={handleSubmit} style={{ marginBottom: 24 }}>
        <label style={{ display: 'block', marginBottom: 8 }}>
          订单行编号
          <input
            value={orderLineId}
            onChange={(e) => { setOrderLineId(e.target.value); setPendingKey(null); }}
            disabled={submitting}
            style={{ width: '100%', padding: 8, marginTop: 4, boxSizing: 'border-box' }}
          />
        </label>
        <label style={{ display: 'block', marginBottom: 12 }}>
          申请原因
          <select
            value={reasonCode}
            onChange={(e) => setReasonCode(e.target.value)}
            disabled={submitting}
            style={{ width: '100%', padding: 8, marginTop: 4, boxSizing: 'border-box' }}
          >
            {C.RETURN_REASON_VALUES.map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="submit"
            disabled={submitting}
            style={{ minHeight: 44, padding: '0 16px' }}
            aria-busy={submitting}
          >
            {submitting ? '处理中…' : '提交申请'}
          </button>
          {pendingKey && pendingKey.owner===user.id && pendingKey.lineId===lineId && pendingKey.reasonCode===reasonCode && (
            <button
              type="button"
              onClick={retryWithSameKey}
              disabled={submitting}
              style={{ minHeight: 44, padding: '0 16px' }}
            >
              重试提交（复用原幂等键）
            </button>
          )}
        </div>
        {submitMessage && (
          <p role="status" style={{ marginTop: 8, color: submitMessage.type === 'error' ? '#b00020' : submitMessage.type === 'warn' ? '#a35b00' : '#1a7f37' }}>
            {submitMessage.text}
          </p>
        )}
      </form>

      {loading && <p>加载中…</p>}
      {error && <p role="alert" style={{ color: '#b00020' }}>{error}</p>}

      {view && view.owner===user.id && view.returnId===returnId && (
        <section aria-label="申请详情" style={{ border: '1px solid #ddd', borderRadius: 8, padding: 16 }}>
          <p><strong>状态：</strong>{statusLabel(view.status, display.confirmed)}</p>
          <p><strong>版本：</strong>{view.version}</p>
          <p><strong>退款金额：</strong>{formatFen(view.amountFen)}</p>
          <p><strong>更新时间：</strong>{formatTime(view.updatedAt)}</p>
          <p><strong>下一步动作：</strong>{view.status === C.ReturnStatus.REFUNDED && !display.confirmed ? '等待渠道确认' : nextActionLabel(view.nextAction)}</p>
          <p data-testid="refund-display"><strong>退款提示：</strong>{display.text}</p>
          {display.confirmed ? (
            <p role="status" style={{ color: '#1a7f37' }}>退款已完成，渠道已确认。</p>
          ) : (
            <p role="status" style={{ color: '#a35b00' }}>尚未收到渠道回执确认，请以最终结果为准。</p>
          )}
          <p style={{ fontSize: 12, color: '#666' }}>本地时间：{new Date(now).toISOString()}</p>
        </section>
      )}
    </div>
  );
}
