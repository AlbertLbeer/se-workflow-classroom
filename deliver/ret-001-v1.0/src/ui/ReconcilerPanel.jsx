'use strict';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { formatFen, formatTime, statusLabel } from './format';

const MANUAL_REASON_LABELS = {
  TEMP_UNACCEPTED_EXHAUSTED: '连续 3 次临时未受理，已转人工对账',
  INSPECTION_FAIL: '仓库验货不合格',
  INSPECTION_PASS: '仓库验货合格',
  PERMANENT_FAILED: '支付渠道永久失败，已转人工对账',
  UNKNOWN: '渠道结果未知，等待核实',
  UNKNOWN_RESULT: '渠道结果未知，等待核实',
};

function formatManualReason(code) {
  if (!code) return '';
  if (MANUAL_REASON_LABELS[code]) return MANUAL_REASON_LABELS[code];
  if (typeof code === 'string' && code.startsWith('INSPECTION_TIMEOUT')) {
    return '等待验货满 14 天超时，已转人工复核';
  }
  return code;
}

export default function ReconcilerPanel({ user, api, initialReturnId = '' }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState(initialReturnId || '');
  const [providerRef, setProviderRef] = useState('');
  const [amountFen, setAmountFen] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [lastOutcome, setLastOutcome] = useState(null);
  const reqSeq = useRef(0);
  const inFlight = useRef(false);
  const autoFilledForRef = useRef('');

  useEffect(() => {
    if (initialReturnId) {
      setSelectedId(initialReturnId);
      const match = items.find((it) => it.returnId === initialReturnId);
      if (match && autoFilledForRef.current !== initialReturnId) {
        autoFilledForRef.current = initialReturnId;
        setAmountFen(match.amountFen !== undefined ? String(match.amountFen) : '');
        setProviderRef((match.refund && match.refund.providerRef) || match.providerRef || '');
        setEvidenceRef((match.refund && match.refund.evidenceRef) || match.evidenceRef || '');
      }
    }
  }, [initialReturnId, items]);

  const loadList = useCallback(async () => {
    if (!api || !api.listReconciles) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    try {
      const data = await api.listReconciles();
      if (seq !== reqSeq.current) return;
      const list = Array.isArray(data && data.items) ? data.items : [];
      setItems(list);
      if (initialReturnId && autoFilledForRef.current !== initialReturnId) {
        const match = list.find((it) => it.returnId === initialReturnId);
        if (match) {
          autoFilledForRef.current = initialReturnId;
          setSelectedId(match.returnId);
          setAmountFen((old) => (old === '' && match.amountFen !== undefined ? String(match.amountFen) : old));
          setProviderRef((old) => (old === '' ? ((match.refund && match.refund.providerRef) || match.providerRef || '') : old));
          setEvidenceRef((old) => (old === '' ? ((match.refund && match.refund.evidenceRef) || match.evidenceRef || '') : old));
        }
      }
    } catch (err) {
      if (seq !== reqSeq.current) return;
      if (err && (err.name === 'AbortError' || err.code === 'ABORTED')) return;
      setMessage({ type: 'error', text: err.message || '加载待对账列表失败' });
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [api, initialReturnId]);

  useEffect(() => {
    loadList();
  }, [loadList, user && user.id, user && user.role]);

  const selectItem = (item) => {
    autoFilledForRef.current = item.returnId;
    setSelectedId(item.returnId);
    setAmountFen(item.amountFen !== undefined ? String(item.amountFen) : '');
    setProviderRef((item.refund && item.refund.providerRef) || item.providerRef || '');
    setEvidenceRef((item.refund && item.refund.evidenceRef) || item.evidenceRef || '');
    setMessage(null);
    setLastOutcome(null);
  };

  const selectedItem = items.find((it) => it.returnId === selectedId.trim()) || null;

  const handleConfirm = async (e) => {
    e.preventDefault();
    if (inFlight.current || busy) return;
    const rid = selectedId.trim();
    if (!rid) {
      setMessage({ type: 'error', text: '请选择或输入待对账退货单号' });
      return;
    }
    const rawAmount = String(amountFen).trim();
    if (!/^[1-9]\d*$/.test(rawAmount)) {
      setMessage({ type: 'error', text: '请输入有效的实付金额（正整数分，不含小数点）' });
      return;
    }
    const parsedAmount = Number(rawAmount);
    if (!Number.isSafeInteger(parsedAmount) || parsedAmount < 1) {
      setMessage({ type: 'error', text: '请输入有效的实付金额（正整数分）' });
      return;
    }

    inFlight.current = true;
    setBusy(true);
    setMessage({ type: 'info', text: '正在向渠道核实回执…' });
    setLastOutcome(null);
    try {
      const outcome = await api.confirmReceipt(rid, {
        providerRef: providerRef.trim(),
        amountFen: parsedAmount,
        evidenceRef: evidenceRef.trim(),
      });
      setLastOutcome(outcome);
      if (outcome && outcome.status === 'REFUNDED' && outcome.refundConfirmed === true) {
        setSelectedId('');
        setProviderRef('');
        setAmountFen('');
        setEvidenceRef('');
        autoFilledForRef.current = '';
        setMessage({
          type: 'success',
          text: `对账核实通过：${rid} 已更新为「${statusLabel(outcome.status, true)}」（v${outcome.version}），核实表单已清空。`,
        });
      } else {
        const reasonText = outcome && (outcome.reason || outcome.outcome || outcome.result);
        setMessage({
          type: 'warn',
          text: `未满足确认条件，${rid} 仍保持「${statusLabel((outcome && outcome.status) || 'RECONCILE', false)}」挂起状态${reasonText ? `（原因：${reasonText}）` : ''}。请核对流水号、实付金额与证据引用。`,
        });
      }
      await loadList();
    } catch (err) {
      let errText;
      if (err && err.code === 'INVALID_TRANSITION') {
        errText = `核实失败：${rid} 当前状态不是「退款对账中」（可能已退款完成或状态已变更），请刷新待对账列表查看最新状态。`;
      } else if (err && err.code === 'NOT_FOUND') {
        errText = `核实失败：未找到退货单 ${rid} 或当前账号无权访问，请核对单号后重试。`;
      } else if (err && err.code === 'VERSION_CONFLICT') {
        errText = `核实失败：${rid} 版本已变更，请刷新待对账列表后重试。`;
      } else if (err && err.code === 'INVALID_INPUT') {
        errText = `核实失败：${err.message || '输入参数格式不正确'}，请检查流水号、金额与证据引用。`;
      } else {
        errText = `核实失败：${(err && (err.message || err.code)) || '未知错误'}。请刷新待对账列表确认单据当前状态。`;
      }
      setMessage({ type: 'error', text: errText });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="reconciler-panel" style={{ overflowWrap: 'anywhere', maxWidth: 960, margin: '0 auto', padding: 16, boxSizing: 'border-box', minWidth: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        <div>
          <h1 style={{ fontSize: 20, margin: 0 }}>退款对账工作台</h1>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#4b5563' }}>
            仅对状态为「退款对账中（RECONCILE）」的单据执行渠道回执核实；金额、流水号或证据引用不匹配将保持挂起。
          </p>
        </div>
        <button
          type="button"
          onClick={loadList}
          disabled={loading || busy}
          style={{ minHeight: 44, padding: '0 16px', borderRadius: 6, border: '1px solid #cbd5e1', background: '#fff', color: '#0f172a', cursor: 'pointer' }}
        >
          {loading ? '刷新中…' : '刷新待对账列表'}
        </button>
      </div>

      {message && (
        <p
          role="status"
          style={{
            margin: '0 0 12px',
            padding: '10px 12px',
            borderRadius: 6,
            border: '1px solid',
            borderColor: message.type === 'error' ? '#fecaca' : message.type === 'warn' ? '#fde68a' : message.type === 'success' ? '#bbf7d0' : '#bfdbfe',
            background: message.type === 'error' ? '#fef2f2' : message.type === 'warn' ? '#fffbeb' : message.type === 'success' ? '#f0fdf4' : '#eff6ff',
            color: message.type === 'error' ? '#991b1b' : message.type === 'warn' ? '#92400e' : message.type === 'success' ? '#166534' : '#1e40af',
            fontSize: 14,
          }}
        >
          {message.text}
        </p>
      )}

      <section aria-label="待对账列表" style={{ marginBottom: 16 }}>
        <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>待对账单据（{items.length}）</h2>
        {items.length === 0 ? (
          <p style={{ margin: 0, padding: 12, borderRadius: 6, background: '#f8fafc', border: '1px solid #e2e8f0', color: '#475569', fontSize: 14 }}>
            暂无待对账挂起单据。
          </p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
            {items.map((it) => {
              const active = selectedId.trim() === it.returnId;
              return (
                <li
                  key={it.returnId}
                  style={{
                    border: active ? '2px solid #2563eb' : '1px solid #cbd5e1',
                    borderRadius: 8,
                    padding: 12,
                    background: active ? '#eff6ff' : '#fff',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{it.returnId}</strong> · {statusLabel(it.status, false)} · v{it.version}
                      <div style={{ fontSize: 13, color: '#334155', marginTop: 4 }}>
                        应退金额：{formatFen(it.amountFen)}（{it.amountFen} 分） · 更新：{formatTime(it.updatedAt)}
                      </div>
                      {it.manualReason && (
                        <div style={{ fontSize: 12, color: '#475569', marginTop: 2 }}>对账原因：{formatManualReason(it.manualReason)}</div>
                      )}
                      {it.inspectionNote && (
                        <div style={{ fontSize: 12, color: '#475569', marginTop: 2 }}>验货备注：{it.inspectionNote}</div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => selectItem(it)}
                      disabled={busy}
                      style={{
                        minHeight: 44,
                        padding: '0 14px',
                        borderRadius: 6,
                        border: active ? '1px solid #2563eb' : '1px solid #cbd5e1',
                        background: active ? '#2563eb' : '#fff',
                        color: active ? '#fff' : '#0f172a',
                        cursor: 'pointer',
                      }}
                    >
                      {active ? '已选中' : '选择核实'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-label="渠道回执核实表单" style={{ border: '1px solid #cbd5e1', borderRadius: 8, padding: 16, background: '#fff', minWidth: 0 }}>
        <h2 style={{ fontSize: 16, margin: '0 0 12px' }}>提交对账核实</h2>
        <form onSubmit={handleConfirm} noValidate style={{ display: 'grid', gap: 12, minWidth: 0 }}>
          <label style={{ display: 'grid', gap: 4, fontSize: 14, minWidth: 0 }}>
            <span>退货单号（returnId）</span>
            <input
              value={selectedId}
              onChange={(e) => setSelectedId(e.target.value)}
              placeholder="例如 RET-000004"
              disabled={busy}
              style={{ width: '100%', minWidth: 0, minHeight: 44, padding: '0 10px', boxSizing: 'border-box', borderRadius: 6, border: '1px solid #cbd5e1' }}
            />
          </label>
          {selectedItem && (
            <div style={{ fontSize: 13, color: '#334155', background: '#f8fafc', padding: 8, borderRadius: 6, border: '1px solid #e2e8f0', minWidth: 0 }}>
              当前选中单据应退金额：<strong>{formatFen(selectedItem.amountFen)}</strong>（{selectedItem.amountFen} 分）
              {selectedItem.refund && selectedItem.refund.attempts !== undefined && (
                <span> · 已尝试退款次数：{selectedItem.refund.attempts}</span>
              )}
            </div>
          )}
          <label style={{ display: 'grid', gap: 4, fontSize: 14, minWidth: 0 }}>
            <span>渠道流水号（providerRef）</span>
            <input
              value={providerRef}
              onChange={(e) => setProviderRef(e.target.value)}
              placeholder={selectedItem && selectedItem.refund && selectedItem.refund.providerRef ? selectedItem.refund.providerRef : '例如 PRV-...'}
              disabled={busy}
              style={{ width: '100%', minWidth: 0, minHeight: 44, padding: '0 10px', boxSizing: 'border-box', borderRadius: 6, border: '1px solid #cbd5e1' }}
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 14, minWidth: 0 }}>
            <span>核实金额（分，整数）</span>
            <input
              type="text"
              inputMode="numeric"
              value={amountFen}
              onChange={(e) => setAmountFen(e.target.value)}
              placeholder={selectedItem && selectedItem.amountFen !== undefined ? String(selectedItem.amountFen) : '例如 12900'}
              disabled={busy}
              style={{ width: '100%', minWidth: 0, minHeight: 44, padding: '0 10px', boxSizing: 'border-box', borderRadius: 6, border: '1px solid #cbd5e1' }}
            />
          </label>
          <label style={{ display: 'grid', gap: 4, fontSize: 14, minWidth: 0 }}>
            <span>证据引用（evidenceRef）</span>
            <input
              value={evidenceRef}
              onChange={(e) => setEvidenceRef(e.target.value)}
              placeholder={selectedItem && selectedItem.refund && selectedItem.refund.evidenceRef ? selectedItem.refund.evidenceRef : '例如 EV-RCPT-...'}
              disabled={busy}
              style={{ width: '100%', minWidth: 0, minHeight: 44, padding: '0 10px', boxSizing: 'border-box', borderRadius: 6, border: '1px solid #cbd5e1' }}
            />
          </label>
          <div>
            <button
              type="submit"
              disabled={busy}
              style={{
                minHeight: 44,
                padding: '0 18px',
                borderRadius: 6,
                border: 'none',
                background: busy ? '#94a3b8' : '#1d4ed8',
                color: '#fff',
                fontWeight: 600,
                cursor: busy ? 'not-allowed' : 'pointer',
              }}
            >
              {busy ? '核实中…' : '核实渠道回执'}
            </button>
          </div>
        </form>

        {lastOutcome && (
          <details style={{ marginTop: 12, minWidth: 0 }}>
            <summary style={{ cursor: 'pointer', fontSize: 13, color: '#475569', minHeight: 44, display: 'flex', alignItems: 'center' }}>查看本次核实返回详情</summary>
            <div style={{ minWidth: 0, maxWidth: '100%', overflowX: 'auto' }}>
              <pre style={{ margin: '8px 0 0', padding: 10, background: '#f8fafc', borderRadius: 6, overflowX: 'auto', maxWidth: '100%', boxSizing: 'border-box', fontSize: 12 }}>
                {JSON.stringify(lastOutcome, null, 2)}
              </pre>
            </div>
          </details>
        )}
      </section>
    </div>
  );
}
