'use strict';

/**
 * M5 客服工作台：按异常类型筛选并查看证据；客服执行 M3 决策；仓库录入验货结果。
 * M5 的工作台仅限仓库/客服。对账员使用 M4 confirmReceipt 与按单只读查询，不能进入客服列表。\n * 权限约束：客服不具备标记支付成功能力；仓库仅能写验货结果；退款成功仅由 M4 依据渠道回执标记。
 * 交互约束：过期版本(409)提示刷新并重新拉取列表；请求中禁用重复提交。
 */

import React, { useCallback, useEffect, useState, useRef } from 'react';
import C from '../contracts/returnDomainContract';
import api from './mockApi';
import { formatFen, formatTime, statusLabel, exceptionLabel } from './format';

// 相同用户、申请版本与操作内容在页面刷新后仍生成同一事件号。
// SHA-256 用于事件号，在没有 SubtleCrypto 的浏览器中也保持相同结果。
function eventDigest(text) {
  const input = new TextEncoder().encode(text);
  const padded = new Uint8Array(Math.ceil((input.length + 9)/64)*64);
  padded.set(input);
  padded[input.length] = 128;
  const view = new DataView(padded.buffer);
  // 位长度拆为大端高低两字，先乘 8 再分拆。与 Node SHA-256 对比见 checks/verify-review.case.js。
  const bits = input.length * 8;
  view.setUint32(padded.length-8, Math.floor(bits / 0x100000000), false);
  view.setUint32(padded.length-4, bits >>> 0, false);
  const state = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const K = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  const rotr=(x,n)=>(x>>>n)|(x<<(32-n));
  const words=new Uint32Array(64);
  for(let pos=0;pos<padded.length;pos+=64) {
    for(let i=0;i<16;i++) words[i]=view.getUint32(pos+i*4);
    for(let i=16;i<64;i++) {
      const x=words[i-15],y=words[i-2];
      words[i]=words[i-16]+(rotr(x,7)^rotr(x,18)^(x>>>3))+words[i-7]+(rotr(y,17)^rotr(y,19)^(y>>>10));
    }
    let [a,b,c,d,e,f,g,h]=state;
    for(let i=0;i<64;i++) {
      const p=h+(rotr(e,6)^rotr(e,11)^rotr(e,25))+((e&f)^(~e&g))+K[i]+words[i];
      const q=(rotr(a,2)^rotr(a,13)^rotr(a,22))+((a&b)^(a&c)^(b&c));
      h=g; g=f; f=e; e=(d+p)>>>0; d=c; c=b; b=a; a=(p+q)>>>0;
    }
    [a,b,c,d,e,f,g,h].forEach((x,i)=>state[i]=(state[i]+x)>>>0);
  }
  return Array.from(state,n=>n.toString(16).padStart(8,'0')).join('');
}
export async function eventIdFor(user, selected, kind, ...args) {
  const key = JSON.stringify([user.id, user.role, selected.returnId, selected.version, kind, ...args]);
  return kind + '-' + eventDigest(key);
}

// 身份变化立即卸载旧实例，避免延迟响应写回新角色。
export default function AgentWorkbench({ user }) {
  return <UserWorkbench key={JSON.stringify([user?.id,user?.role])} user={user} />;
}
function UserWorkbench({user}) {
  const [filter, setFilter] = useState('');
  const [items, setItems] = useState([]);
  const [selected, setSelected] = useState(null);
  const [reason, setReason] = useState('');
  const [inspectResult, setInspectResult] = useState(C.INSPECTION_RESULT_VALUES[0]);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [needRefresh, setNeedRefresh] = useState(false);

  const canViewEvidence = api._hasCapability(user?.role, 'viewEvidence');
  const canDecide = api._hasCapability(user && user.role, 'writeDecision');
  const canInspect = api._hasCapability(user && user.role, 'writeInspection');
  const selectedInReview = !!selected && selected.status === C.ReturnStatus.REVIEW;
  const selectedInspectable = !!selected && (
    selected.status === C.ReturnStatus.WAIT_INSPECTION
  );

  const request = useRef(0);
  const load = useCallback(async () => {
    const seq = ++request.current;
    if (!canInspect && !canDecide) return;
    try {
      const res = canInspect ? await api.listInspections(user) : await api.listExceptions(user, filter || undefined);
      if (seq !== request.current) return false;
      setItems(res.items || []);
      setSelected(old => old ? (res.items || []).find(row=>row.returnId===old.returnId) || null : null);
      setNeedRefresh(false);
      return true;
    } catch (e) {
      if(seq === request.current) {
        setNeedRefresh(true);
        setItems([]);
        setMessage({ type: 'error', text: (e.message || '加载失败') + '，请先刷新后操作。' });
      }
      return false;
    }
  }, [user, filter, canInspect, canDecide]);

  useEffect(() => { setSelected(null); setItems([]); setReason(""); setNeedRefresh(false); setMessage(null); load(); }, [load]);

  // 以当前筛选加载列表。身份改变会卸载本实例。
  const latestLoad = useRef(load);
  latestLoad.current = load;
  const submitDecision = async (decision) => {
    if (!selected || busy || inFlight.current || needRefresh) return;
    if (!reason.trim()) {
      setMessage({ type: 'error', text: '必须填写决定依据（理由）' });
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setMessage({ type: 'info', text: '提交中…' });
    try {
      const payload = {
        // 同一版本同一操作重试复用事件号。409 不写入，刷新后用户重新确认新版本才生成新操作。
        eventId: await eventIdFor(user, selected, 'DEC', decision, reason.trim()),
        decision,
        reason: reason.trim(),
        version: selected.version,
      };
      const res = await api.postDecision(user, selected.returnId, payload);
      setMessage({ type: 'success', text: '已提交：' + statusLabel(res.status) + '（版本 ' + res.version + '）' });
      setSelected({ ...selected, status: res.status, version: res.version });
      setReason('');
      await latestLoad.current();
    } catch (e) {
      if (e.code === C.ErrorCode.VERSION_CONFLICT.code) {
        setNeedRefresh(true);
        setMessage({ type: 'warn', text: '该申请已被其他人处理（版本过期），请点击“刷新当前申请”重新拉取最新状态与列表后再操作。' });
      } else if (e.code === C.ErrorCode.MISSING_REASON.code) {
        setMessage({ type: 'error', text: '必须填写决定依据' });
      } else {
        setMessage({ type: 'error', text: e.message || '操作失败' });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const submitInspection = async () => {
    if (!selected || busy || inFlight.current || needRefresh) return;
    inFlight.current = true;
    setBusy(true);
    setMessage({ type: 'info', text: '提交验货结果中…' });
    try {
      const payload = {
        eventId: await eventIdFor(user, selected, 'INSP', inspectResult),
        result: inspectResult,
        version: selected.version,
      };
      const res = await api.writeInspection(user, selected.returnId, payload);
      setMessage({ type: 'success', text: '验货结果已提交：' + statusLabel(res.status) + '（版本 ' + res.version + '）' });
      setSelected({ ...selected, status: res.status, version: res.version });
      await latestLoad.current();
    } catch (e) {
      if (e.code === C.ErrorCode.VERSION_CONFLICT.code) {
        setNeedRefresh(true);
        setMessage({ type: 'warn', text: '版本已过期，请点击“刷新当前申请”重新拉取最新状态与列表后再提交验货。' });
      } else {
        setMessage({ type: 'error', text: e.message || '提交验货失败' });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const refreshSelected = async () => {
    if (busy || inFlight.current) return;
    if (!selected) { await load(); return; }
    inFlight.current = true;
    setBusy(true);
    try {
      const v = await api.getReturn(user, selected.returnId);
      setSelected({ ...selected, status: v.status, version: v.version });
      if (!await latestLoad.current()) throw new Error('异常列表未更新');
      setMessage({ type: 'info', text: '已刷新到版本 ' + v.version + '，列表已重新拉取。' });
    } catch (e) {
      setNeedRefresh(true);
      setMessage({ type: 'error', text: '刷新失败：' + (e.message || '网络异常') + '，请先重试刷新后再操作。' });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  if (!canInspect && !canDecide) return <p role="alert">该账号无客服或仓库工作台权限。</p>;
  return (
    <div className="workbench" style={{ overflowWrap:"anywhere", maxWidth: 1000, margin: '0 auto', padding: 16, boxSizing: 'border-box' }}>
      <h1 style={{ fontSize: 20 }}>{canInspect ? '仓库待验货' : '客服工作台'}</h1>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
        <button type="button" onClick={() => setFilter('')} disabled={busy} style={{ minHeight: 44, padding: '0 12px' }}>全部</button>
        {!canInspect && C.EXCEPTION_TYPE_VALUES.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setFilter(t)}
            disabled={busy}
            aria-pressed={filter === t}
            style={{ minHeight: 44, padding: '0 12px' }}
          >
            {exceptionLabel(t)}
          </button>
        ))}
      </div>

      {message && (
        <p role="status" style={{ color: message.type === 'error' ? '#b00020' : message.type === 'warn' ? '#a35b00' : '#1a7f37' }}>
          {message.text}
        </p>
      )}

      {needRefresh && (
        <button type="button" onClick={refreshSelected} disabled={busy} style={{ minHeight: 44, padding: '0 12px', marginBottom: 8 }}>
          刷新当前申请（并重新拉取列表）
        </button>
      )}

      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {items.map((it) => (
          <li key={it.returnId} style={{ border: '1px solid #ddd', borderRadius: 8, padding: 12, marginBottom: 8 }}>
            <p><strong>{it.returnId}</strong> · {canInspect ? '待验货' : exceptionLabel(it.exceptionType)} · {statusLabel(it.status)} · v{it.version}</p>
            <p>{!canInspect && ('退款金额：' + formatFen(it.amountFen) + ' · ')}更新：{formatTime(it.updatedAt)}</p>
            {canViewEvidence && it.evidenceRef && <p>证据引用：{it.evidenceRef}</p>}
            {canViewEvidence && it.inspectionNote && <p>验货备注：{it.inspectionNote}</p>}
            <button
              type="button"
              onClick={() => { if(needRefresh) return; setSelected(it); setReason(''); setMessage(null); }}
              disabled={busy || needRefresh}
              style={{ minHeight: 44, padding: '0 12px' }}
            >
              查看详情
            </button>
          </li>
        ))}
        {items.length === 0 && <li>{canInspect ? '暂无待验货申请' : '暂无异常申请'}</li>}
      </ul>

      {selected && (
        <section aria-label="决策面板" style={{ marginTop: 16, border: '1px solid #ccc', borderRadius: 8, padding: 16 }}>
          <h2 style={{ fontSize: 16 }}>处理 {selected.returnId}</h2>
          <p>当前状态：{statusLabel(selected.status)} · 版本 v{selected.version}</p>

          {canViewEvidence && <div>
            <p>证据引用 {selected.evidenceRef || '未提供'}</p>
            <p>验货备注 {selected.inspectionNote || '未提供'}</p>
            <p>退款金额 {formatFen(selected.amountFen)}</p>
          </div>}
          {canDecide && selectedInReview && (
            <div>
              <label style={{ display: 'block', marginBottom: 8 }}>
                决定依据（必填）
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={busy || needRefresh}
                  style={{ width: '100%', minHeight: 72, padding: 8, marginTop: 4, boxSizing: 'border-box' }}
                />
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => submitDecision(C.CustomerDecision.APPROVE)}
                  disabled={busy || needRefresh || !reason.trim()}
                  style={{ minHeight: 44, padding: '0 16px' }}
                >
                  批准
                </button>
                <button
                  type="button"
                  onClick={() => submitDecision(C.CustomerDecision.REJECT)}
                  disabled={busy || needRefresh || !reason.trim()}
                  style={{ minHeight: 44, padding: '0 16px' }}
                >
                  拒绝
                </button>
              </div>
            </div>
          )}

          {canInspect && (
            <div style={{ marginTop: 12 }}>
              {selectedInspectable ? (
                <div>
                  <label style={{ display: 'block', marginBottom: 8 }}>
                    验货结果
                    <select
                      value={inspectResult}
                      onChange={(e) => setInspectResult(e.target.value)}
                      disabled={busy || needRefresh}
                      style={{ width: '100%', padding: 8, marginTop: 4, boxSizing: 'border-box' }}
                    >
                      {C.INSPECTION_RESULT_VALUES.map((v) => (
                        <option key={v} value={v}>{v === C.InspectionResult.PASS ? '合格' : '不合格'}</option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={submitInspection}
                    disabled={busy || needRefresh}
                    style={{ minHeight: 44, padding: '0 16px' }}
                  >
                    提交验货结果
                  </button>
                </div>
              ) : (
                <p style={{ fontSize: 12, color: '#666' }}>当前状态不可录入验货结果（仅等待验货时可写入）。</p>
              )}
            </div>
          )}

          {!canDecide && !canInspect && <p>当前角色不具备决策或验货权限。</p>}
          {canDecide && !selectedInReview && (
            <p>该申请当前状态不可决策（仅人工复核中可决定）。</p>
          )}
          <p style={{ fontSize: 12, color: '#666' }}>退款成功仅由退款服务依据渠道回执标记，客服不可手动标记。</p>
        </section>
      )}
    </div>
  );
}
