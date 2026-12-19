'use strict';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { formatTime } from './format';

const SCRIPT_PRESETS = [
  { value: 'normal', label: 'normal（正常成功）' },
  { value: 'lose-response', label: 'lose-response（丢响应，自动 lookup 恢复）' },
  { value: 'temp-unaccepted-3', label: 'temp-unaccepted-3（连续 3 次临时未受理 → RECONCILE）' },
  { value: 'late-confirmation', label: 'late-confirmation（UNKNOWN → RECONCILE，等待补发回执）' },
];

const btnStyle = {
  minHeight: 44,
  padding: '0 12px',
  borderRadius: 6,
  border: '1px solid #cbd5e1',
  background: '#fff',
  color: '#0f172a',
  cursor: 'pointer',
  fontSize: 13,
  boxSizing: 'border-box',
  maxWidth: '100%',
};

const inputStyle = {
  minHeight: 44,
  padding: '0 10px',
  borderRadius: 6,
  border: '1px solid #cbd5e1',
  boxSizing: 'border-box',
  fontSize: 14,
  width: '100%',
  minWidth: 0,
  maxWidth: '100%',
  background: '#fff',
};

const fieldLabelStyle = {
  display: 'grid',
  gap: 4,
  fontSize: 12,
  color: '#334155',
  minWidth: 0,
};

const preWrapStyle = {
  minWidth: 0,
  maxWidth: '100%',
  overflowX: 'auto',
  boxSizing: 'border-box',
};

const preStyle = {
  margin: '6px 0 0',
  padding: 8,
  background: '#fff',
  borderRadius: 4,
  border: '1px solid #e2e8f0',
  overflowX: 'auto',
  maxWidth: '100%',
  boxSizing: 'border-box',
  fontSize: 12,
};

const traceSummaryStyle = {
  cursor: 'pointer',
  fontWeight: 600,
  minHeight: 44,
  display: 'flex',
  alignItems: 'center',
  padding: '6px 8px',
  boxSizing: 'border-box',
  minWidth: 0,
  overflowWrap: 'anywhere',
  borderRadius: 4,
  background: '#e2e8f0',
  color: '#0f172a',
};

export default function DemoConsole({
  user,
  api,
  demoControlsEnabled = true,
  onSwitchAdmin,
  onSceneReset,
  activeReturnId = '',
  initialTraceId = '',
}) {
  const isAdmin = Boolean(user && user.role === 'DEMO_ADMIN');
  const linkedReturnId = (initialTraceId || activeReturnId || '').trim();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const [scriptReturnId, setScriptReturnId] = useState(linkedReturnId);
  const [scriptPreset, setScriptPreset] = useState('normal');
  const [settleReturnId, setSettleReturnId] = useState(linkedReturnId);
  const [settleAmountFen, setSettleAmountFen] = useState('');
  const [settleProviderRef, setSettleProviderRef] = useState('');

  const [traceId, setTraceId] = useState(linkedReturnId);
  const [traceData, setTraceData] = useState(null);

  const inFlight = useRef(false);
  const stateReqSeq = useRef(0);
  const prevUserIdRef = useRef(user && user.id);

  // 切换账号或退出登录时，立即清空管理员控制台状态与敏感输入，避免跨身份残留
  useEffect(() => {
    const nextUserId = user && user.id;
    if (prevUserIdRef.current !== nextUserId) {
      prevUserIdRef.current = nextUserId;
      stateReqSeq.current += 1;
      setState(null);
      setMessage(null);
      setTraceData(null);
      setConfirmReset(false);
      setScriptReturnId('');
      setSettleReturnId('');
      setSettleAmountFen('');
      setSettleProviderRef('');
      setTraceId('');
    }
  }, [user && user.id, user && user.role]);

  useEffect(() => {
    if (linkedReturnId) {
      setTraceId(linkedReturnId);
      setScriptReturnId((old) => old || linkedReturnId);
      setSettleReturnId((old) => old || linkedReturnId);
    }
  }, [linkedReturnId]);

  const refreshState = useCallback(async () => {
    if (!isAdmin || !demoControlsEnabled || !api || !api.demoGetState) return;
    const seq = ++stateReqSeq.current;
    try {
      const s = await api.demoGetState();
      if (seq !== stateReqSeq.current) return;
      setState(s);
    } catch (err) {
      if (seq !== stateReqSeq.current) return;
      if (err && (err.name === 'AbortError' || err.code === 'ABORTED')) return;
      setMessage({ type: 'error', text: err.message || '读取控制台状态失败' });
    }
  }, [api, isAdmin, demoControlsEnabled]);

  useEffect(() => {
    if (open && isAdmin && demoControlsEnabled) {
      refreshState();
    }
  }, [open, isAdmin, demoControlsEnabled, refreshState]);

  const runAction = async (label, fn) => {
    if (inFlight.current || busy) return null;
    inFlight.current = true;
    setBusy(true);
    setMessage({ type: 'info', text: `${label}…` });
    try {
      const result = await fn();
      setMessage({ type: 'success', text: `${label}成功` });
      await refreshState();
      return result;
    } catch (err) {
      setMessage({ type: 'error', text: `${label}失败：${(err && (err.message || err.code)) || '未知错误'}` });
      return null;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const handleTrace = async (e) => {
    if (e) e.preventDefault();
    const id = traceId.trim();
    if (!id) {
      setMessage({ type: 'error', text: '请输入要追踪的退货单号' });
      return;
    }
    const res = await runAction(`追踪 ${id}`, () => api.demoTrace(id));
    if (res) setTraceData(res);
  };

  const handleSetScript = async () => {
    const id = scriptReturnId.trim();
    if (!id) {
      setMessage({ type: 'error', text: '请输入要预设渠道剧本的退货单号' });
      return;
    }
    await runAction(`设置剧本 ${scriptPreset}`, () => api.demoSetScript(id, scriptPreset));
  };

  const handleSettle = async () => {
    const id = settleReturnId.trim();
    if (!id) {
      setMessage({ type: 'error', text: '请输入要补发成功回执的退货单号' });
      return;
    }
    const rawAmount = settleAmountFen.trim();
    let parsedAmount;
    if (rawAmount !== '') {
      if (!/^[1-9]\d*$/.test(rawAmount)) {
        setMessage({ type: 'error', text: '补发金额格式无效：请输入正整数（单位：分），留空则使用原订单金额。' });
        return;
      }
      parsedAmount = Number(rawAmount);
      if (!Number.isSafeInteger(parsedAmount) || parsedAmount < 1) {
        setMessage({ type: 'error', text: '补发金额超出有效范围，请输入正整数（单位：分）。' });
        return;
      }
    }
    const res = await runAction(`补发渠道回执 ${id}`, () =>
      api.demoSettleReceipt(id, parsedAmount, settleProviderRef.trim() || undefined)
    );
    if (res && res.entry && res.entry.providerRef) {
      setSettleProviderRef(res.entry.providerRef);
    }
  };

  const handleResetScene = async () => {
    if (!confirmReset) {
      setConfirmReset(true);
      return;
    }
    setConfirmReset(false);
    const res = await runAction('重置演示场景', () => api.demoResetScene());
    if (res) {
      setTraceData(null);
      setTraceId('');
      setScriptReturnId('');
      setSettleReturnId('');
      setSettleAmountFen('');
      setSettleProviderRef('');
      if (onSceneReset) onSceneReset(res);
    }
  };

  return (
    <section style={{ maxWidth: 1120, width: '100%', minWidth: 0, margin: '16px auto 0', padding: '0 16px 24px', boxSizing: 'border-box' }}>
      <details
        open={open}
        onToggle={(e) => setOpen(Boolean(e.currentTarget && e.currentTarget.open))}
        style={{ border: '1px solid #cbd5e1', borderRadius: 8, background: '#f8fafc', minWidth: 0, maxWidth: '100%', boxSizing: 'border-box' }}
      >
        <summary
          style={{
            minHeight: 44,
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            cursor: 'pointer',
            fontWeight: 600,
            fontSize: 14,
            color: '#0f172a',
            listStyle: 'none',
            borderRadius: open ? '7px 7px 0 0' : 7,
            boxSizing: 'border-box',
            minWidth: 0,
          }}
        >
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>演示控制台（默认折叠 · 仅 DEMO_ADMIN 可操作）</span>
          <span style={{ fontSize: 12, color: '#475569', whiteSpace: 'nowrap', flexShrink: 0 }}>{open ? '收起 ▲' : '展开 ▼'}</span>
        </summary>

        <div style={{ padding: 14, borderTop: '1px solid #e2e8f0', borderRadius: '0 0 7px 7px', background: '#fff', display: 'grid', gap: 14, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box' }}>
          {!demoControlsEnabled && (
            <p role="alert" style={{ margin: 0, color: '#991b1b', background: '#fef2f2', padding: 10, borderRadius: 6, border: '1px solid #fecaca', fontSize: 13, overflowWrap: 'anywhere' }}>
              当前服务端已关闭演示控制台（DEMO_CONTROLS=0），仅正常登录与业务接口可用。
            </p>
          )}

          {demoControlsEnabled && !isAdmin && (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: 12, borderRadius: 6, background: '#fffbeb', border: '1px solid #fde68a', minWidth: 0 }}>
              <p style={{ margin: 0, fontSize: 13, color: '#92400e', minWidth: 0, overflowWrap: 'anywhere' }}>
                当前账号（{user ? user.id : '未登录'}）无权调用 <code>/v1/demo/control/*</code>（服务端会严格返回 403）。请使用 <strong>DEMO-ADMIN</strong> 账号操作控制台。
              </p>
              {onSwitchAdmin && (
                <button
                  type="button"
                  onClick={onSwitchAdmin}
                  style={{ ...btnStyle, background: '#1e293b', color: '#fff', borderColor: '#1e293b', flexShrink: 0 }}
                >
                  切换到 DEMO-ADMIN
                </button>
              )}
            </div>
          )}

          {message && (
            <p
              role="status"
              style={{
                margin: 0,
                padding: '8px 10px',
                borderRadius: 6,
                fontSize: 13,
                overflowWrap: 'anywhere',
                color: message.type === 'error' ? '#991b1b' : message.type === 'success' ? '#166534' : '#1e40af',
                background: message.type === 'error' ? '#fef2f2' : message.type === 'success' ? '#f0fdf4' : '#eff6ff',
                border: `1px solid ${message.type === 'error' ? '#fecaca' : message.type === 'success' ? '#bbf7d0' : '#bfdbfe'}`,
              }}
            >
              {message.text}
            </p>
          )}

          {demoControlsEnabled && isAdmin && (
            <>
              <div style={{ display: 'grid', gap: 6, fontSize: 13, background: '#f8fafc', padding: 10, borderRadius: 6, border: '1px solid #e2e8f0', minWidth: 0 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, alignItems: 'center', minWidth: 0 }}>
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    <strong>当前时钟：</strong>{state ? formatTime(state.nowIso) : '加载中…'} ({state ? state.nowIso : '—'})
                  </span>
                  <button type="button" onClick={refreshState} disabled={busy} style={btnStyle}>
                    刷新状态
                  </button>
                </div>
                {state && (
                  <div style={{ color: '#475569', overflowWrap: 'anywhere' }}>
                    退货单数：{state.returnCount} · 待投递事件：{state.pendingEvents} · 自动资格判定：{state.workerConfig.autoEligibility ? '开' : '关'} · 自动退款：{state.workerConfig.autoRefund ? '开' : '关'}
                  </div>
                )}
              </div>

              <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
                <strong style={{ fontSize: 13 }}>时钟与超时扫描</strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, minWidth: 0 }}>
                  <button type="button" disabled={busy} style={btnStyle} onClick={() => runAction('推进 +14 天', () => api.demoAdvanceClock({ days: 14 }))}>
                    +14 天
                  </button>
                  <button type="button" disabled={busy} style={btnStyle} onClick={() => runAction('推进 +168 小时', () => api.demoAdvanceClock({ hours: 168 }))}>
                    +168 小时
                  </button>
                  <button type="button" disabled={busy} style={btnStyle} onClick={() => runAction('推进 +1ms', () => api.demoAdvanceClock({ ms: 1 }))}>
                    +1ms
                  </button>
                  <button type="button" disabled={busy} style={btnStyle} onClick={() => runAction('重置时钟', () => api.demoResetClock())}>
                    重置时钟
                  </button>
                  <button type="button" disabled={busy} style={{ ...btnStyle, borderColor: '#d97706', color: '#92400e' }} onClick={() => runAction('触发超时扫描', () => api.demoSweepTimeouts())}>
                    触发超时扫描
                  </button>
                </div>
              </div>

              <div style={{ display: 'grid', gap: 8, minWidth: 0 }}>
                <strong style={{ fontSize: 13 }}>后台推进开关与场景重置</strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', minWidth: 0 }}>
                  <button
                    type="button"
                    disabled={busy || !state}
                    style={btnStyle}
                    onClick={() => runAction('切换自动资格判定', () => api.demoSetWorkers({ autoEligibility: !state.workerConfig.autoEligibility }))}
                  >
                    自动资格判定：{state && state.workerConfig.autoEligibility ? '开 → 关' : '关 → 开'}
                  </button>
                  <button
                    type="button"
                    disabled={busy || !state}
                    style={btnStyle}
                    onClick={() => runAction('切换自动退款', () => api.demoSetWorkers({ autoRefund: !state.workerConfig.autoRefund }))}
                  >
                    自动退款：{state && state.workerConfig.autoRefund ? '开 → 关' : '关 → 开'}
                  </button>
                  <button type="button" disabled={busy} style={btnStyle} onClick={() => runAction('手动单步推进', () => api.demoRunWorkers({ includeRefunds: true }))}>
                    手动单步推进
                  </button>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', paddingTop: 6, borderTop: '1px dashed #fecaca', minWidth: 0 }}>
                  <button
                    type="button"
                    disabled={busy}
                    style={
                      confirmReset
                        ? { ...btnStyle, background: '#dc2626', borderColor: '#dc2626', color: '#fff', fontWeight: 600 }
                        : { ...btnStyle, borderColor: '#dc2626', color: '#991b1b' }
                    }
                    onClick={handleResetScene}
                  >
                    {confirmReset ? '确认重置演示场景（不可撤销）' : '重置演示场景'}
                  </button>
                  {confirmReset && (
                    <button
                      type="button"
                      disabled={busy}
                      style={btnStyle}
                      onClick={() => setConfirmReset(false)}
                    >
                      取消
                    </button>
                  )}
                  <span style={{ fontSize: 12, color: '#475569' }}>重置将清空当前演示变更并恢复预置数据</span>
                </div>
              </div>

              <div style={{ display: 'grid', gap: 8, borderTop: '1px solid #e2e8f0', paddingTop: 12, minWidth: 0 }}>
                <strong style={{ fontSize: 13 }}>支付渠道剧本预设</strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', minWidth: 0 }}>
                  <label style={{ ...fieldLabelStyle, flex: '1 1 160px' }}>
                    <span>退货单号</span>
                    <input
                      aria-label="渠道剧本退货单号"
                      value={scriptReturnId}
                      onChange={(e) => setScriptReturnId(e.target.value)}
                      placeholder="例如 RET-000005"
                      style={inputStyle}
                    />
                  </label>
                  <label style={{ ...fieldLabelStyle, flex: '2 1 220px' }}>
                    <span>渠道剧本预设</span>
                    <select
                      aria-label="渠道剧本预设"
                      value={scriptPreset}
                      onChange={(e) => setScriptPreset(e.target.value)}
                      style={inputStyle}
                    >
                      {SCRIPT_PRESETS.map((p) => (
                        <option key={p.value} value={p.value}>{p.label}</option>
                      ))}
                    </select>
                  </label>
                  <button type="button" disabled={busy} style={{ ...btnStyle, flexShrink: 0 }} onClick={handleSetScript}>
                    应用剧本
                  </button>
                </div>
              </div>

              <div style={{ display: 'grid', gap: 8, borderTop: '1px solid #e2e8f0', paddingTop: 12, minWidth: 0 }}>
                <strong style={{ fontSize: 13 }}>补发渠道成功回执（late-confirmation）</strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', minWidth: 0 }}>
                  <label style={{ ...fieldLabelStyle, flex: '1 1 140px' }}>
                    <span>退货单号</span>
                    <input
                      aria-label="补发回执退货单号"
                      value={settleReturnId}
                      onChange={(e) => setSettleReturnId(e.target.value)}
                      placeholder="例如 RET-000004"
                      style={inputStyle}
                    />
                  </label>
                  <label style={{ ...fieldLabelStyle, flex: '1 1 160px' }}>
                    <span>补发金额（分，可选）</span>
                    <input
                      aria-label="补发金额（分，可选）"
                      type="text"
                      inputMode="numeric"
                      value={settleAmountFen}
                      onChange={(e) => setSettleAmountFen(e.target.value)}
                      placeholder="留空默认原订单金额"
                      style={inputStyle}
                    />
                  </label>
                  <label style={{ ...fieldLabelStyle, flex: '1 1 160px' }}>
                    <span>指定流水号（可选）</span>
                    <input
                      aria-label="指定渠道流水号（可选）"
                      value={settleProviderRef}
                      onChange={(e) => setSettleProviderRef(e.target.value)}
                      placeholder="例如 PRV-..."
                      style={inputStyle}
                    />
                  </label>
                  <button type="button" disabled={busy} style={{ ...btnStyle, flexShrink: 0 }} onClick={handleSettle}>
                    补发回执
                  </button>
                </div>
              </div>

              <form onSubmit={handleTrace} noValidate style={{ display: 'grid', gap: 8, borderTop: '1px solid #e2e8f0', paddingTop: 12, minWidth: 0 }}>
                <strong style={{ fontSize: 13 }}>按单号只读追踪（Trace）</strong>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'flex-end', minWidth: 0 }}>
                  <label style={{ ...fieldLabelStyle, flex: '1 1 200px' }}>
                    <span>追踪退货单号</span>
                    <input
                      aria-label="追踪退货单号"
                      value={traceId}
                      onChange={(e) => setTraceId(e.target.value)}
                      placeholder="输入 returnId，例如 RET-000002"
                      style={inputStyle}
                    />
                  </label>
                  <button type="submit" disabled={busy} style={{ ...btnStyle, flexShrink: 0 }}>
                    查询追踪
                  </button>
                </div>
              </form>

              {traceData && (
                <div style={{ border: '1px solid #cbd5e1', borderRadius: 6, padding: 12, background: '#f8fafc', display: 'grid', gap: 8, fontSize: 12, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box' }}>
                  <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    <strong>{traceData.returnId}</strong>
                    {traceData.demoAlias ? `（${traceData.demoAlias}）` : ''}
                    {' · '}
                    refund 调用次数：<strong>{traceData.calls ? traceData.calls.refund : 0}</strong>
                    {' · '}
                    lookup 调用次数：<strong>{traceData.calls ? traceData.calls.lookup : 0}</strong>
                    {' · '}
                    渠道成功笔数：<strong>{traceData.successCount}</strong>
                  </div>
                  <details open style={{ minWidth: 0, maxWidth: '100%' }}>
                    <summary style={traceSummaryStyle}>主记录（returnRecord）</summary>
                    <div style={preWrapStyle}>
                      <pre style={preStyle}>{JSON.stringify(traceData.returnRecord, null, 2)}</pre>
                    </div>
                  </details>
                  <details style={{ minWidth: 0, maxWidth: '100%' }}>
                    <summary style={traceSummaryStyle}>Outbox 事件（{traceData.events ? traceData.events.length : 0}）</summary>
                    <div style={preWrapStyle}>
                      <pre style={preStyle}>{JSON.stringify(traceData.events, null, 2)}</pre>
                    </div>
                  </details>
                  <details style={{ minWidth: 0, maxWidth: '100%' }}>
                    <summary style={traceSummaryStyle}>审计序列（{traceData.audits ? traceData.audits.length : 0}）</summary>
                    <div style={preWrapStyle}>
                      <pre style={preStyle}>{JSON.stringify(traceData.audits, null, 2)}</pre>
                    </div>
                  </details>
                  <details style={{ minWidth: 0, maxWidth: '100%' }}>
                    <summary style={traceSummaryStyle}>退款指令与渠道流水</summary>
                    <div style={preWrapStyle}>
                      <pre style={preStyle}>
                        {JSON.stringify({ refundInstruction: traceData.refundInstruction, providerLedger: traceData.providerLedger }, null, 2)}
                      </pre>
                    </div>
                  </details>
                </div>
              )}
            </>
          )}
        </div>
      </details>
    </section>
  );
}
