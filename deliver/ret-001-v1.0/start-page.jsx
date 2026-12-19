import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import httpApi from './src/ui/httpApi';
import BuyerProgressPage from './src/ui/BuyerProgressPage';
import AgentWorkbench from './src/ui/AgentWorkbench';
import ReconcilerPanel from './src/ui/ReconcilerPanel';
import DemoConsole from './src/ui/DemoConsole';

const DEFAULT_ACCOUNTS = [
  { userId: 'BUYER-1', roles: ['BUYER'], label: '买家 1 · BUYER-1' },
  { userId: 'BUYER-2', roles: ['BUYER'], label: '买家 2 · BUYER-2' },
  { userId: 'WH-1', roles: ['WAREHOUSE'], label: '仓库 · WH-1' },
  { userId: 'CS-1', roles: ['CUSTOMER_SERVICE'], label: '客服 · CS-1' },
  { userId: 'RECON-1', roles: ['RECONCILER'], label: '对账员 · RECON-1' },
  { userId: 'DEMO-ADMIN', roles: ['DEMO_ADMIN'], label: '演示管理员 · DEMO-ADMIN' },
];

const ROLE_BADGE_MAP = {
  BUYER: { label: '买家', short: '买家', bg: '#dbeafe', color: '#1e40af', border: '#93c5fd' },
  WAREHOUSE: { label: '仓库', short: '仓库', bg: '#fef3c7', color: '#92400e', border: '#fcd34d' },
  CUSTOMER_SERVICE: { label: '客服', short: '客服', bg: '#ede9fe', color: '#5b21b6', border: '#c4b5fd' },
  RECONCILER: { label: '对账员', short: '对账', bg: '#dcfce7', color: '#166534', border: '#86efac' },
  DEMO_ADMIN: { label: '演示管理员', short: '管理', bg: '#f1f5f9', color: '#0f172a', border: '#94a3b8' },
};

function readInitialReturnId() {
  try {
    const params = new URLSearchParams(window.location.search);
    return (params.get('returnId') || '').trim();
  } catch (_err) {
    return '';
  }
}

function writeUrlReturnId(id) {
  try {
    const url = new URL(window.location.href);
    if (id) {
      url.searchParams.set('returnId', id);
    } else {
      url.searchParams.delete('returnId');
    }
    window.history.replaceState({}, '', url.toString());
  } catch (_err) {
    /* ignore */
  }
}

const navBtnBase = {
  minHeight: 44,
  padding: '0 12px',
  borderRadius: 6,
  border: '1px solid #cbd5e1',
  background: '#fff',
  color: '#0f172a',
  fontSize: 13,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

function App() {
  const [accounts, setAccounts] = useState(DEFAULT_ACCOUNTS);
  const [demoControlsEnabled, setDemoControlsEnabled] = useState(true);
  const [user, setUser] = useState(null);
  const [initializing, setInitializing] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState(null);

  const [returnId, setReturnId] = useState(readInitialReturnId);
  const [returnIdInput, setReturnIdInput] = useState(readInitialReturnId);
  const [orderLines, setOrderLines] = useState([]);
  const [sceneVersion, setSceneVersion] = useState(0);
  const orderLinesSeqRef = useRef(0);
  const orderLinesAbortRef = useRef(null);

  const navigateToReturn = useCallback((nextId) => {
    const clean = (nextId || '').trim();
    setReturnId(clean);
    setReturnIdInput(clean);
    writeUrlReturnId(clean);
  }, []);

  const refreshOrderLines = useCallback(async (activeUser) => {
    if (orderLinesAbortRef.current) {
      orderLinesAbortRef.current.abort();
      orderLinesAbortRef.current = null;
    }
    const seq = ++orderLinesSeqRef.current;
    if (!activeUser || activeUser.role !== 'BUYER') {
      setOrderLines([]);
      return;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    orderLinesAbortRef.current = controller;
    try {
      const data = await httpApi.listOrderLines(controller ? { signal: controller.signal } : undefined);
      if (seq !== orderLinesSeqRef.current) return;
      setOrderLines(Array.isArray(data && data.items) ? data.items : []);
    } catch (err) {
      if (seq !== orderLinesSeqRef.current) return;
      if (err && (err.name === 'AbortError' || err.code === 'ABORTED')) return;
      setOrderLines([]);
    } finally {
      if (orderLinesAbortRef.current === controller) {
        orderLinesAbortRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      orderLinesSeqRef.current += 1;
      if (orderLinesAbortRef.current) {
        orderLinesAbortRef.current.abort();
        orderLinesAbortRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    return httpApi.setUnauthorizedHandler(() => {
      orderLinesSeqRef.current += 1;
      if (orderLinesAbortRef.current) {
        orderLinesAbortRef.current.abort();
        orderLinesAbortRef.current = null;
      }
      setUser(null);
      setOrderLines([]);
      navigateToReturn('');
      setAuthError('登录已过期，请重新选择演示账号');
    });
  }, [navigateToReturn]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const acctResp = await httpApi.listAccounts();
        if (active && acctResp) {
          if (Array.isArray(acctResp.accounts) && acctResp.accounts.length > 0) {
            setAccounts(acctResp.accounts);
          }
          if (typeof acctResp.demoControlsEnabled === 'boolean') {
            setDemoControlsEnabled(acctResp.demoControlsEnabled);
          }
        }
      } catch (_err) {
        /* keep default account labels */
      }

      try {
        const sessUser = await httpApi.getSession();
        if (active) {
          setUser(sessUser);
        }
      } catch (_err) {
        if (active) setUser(null);
      } finally {
        if (active) setInitializing(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (user && user.role === 'BUYER') {
      refreshOrderLines(user);
    } else {
      orderLinesSeqRef.current += 1;
      if (orderLinesAbortRef.current) {
        orderLinesAbortRef.current.abort();
        orderLinesAbortRef.current = null;
      }
      setOrderLines([]);
    }
  }, [user, sceneVersion, refreshOrderLines]);

  const handleLogin = async (accountId) => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError(null);
    const switchingUser = Boolean(user && user.id !== accountId);
    try {
      const res = await httpApi.login(accountId);
      if (switchingUser) {
        setOrderLines([]);
        navigateToReturn('');
      }
      setUser(res.user);
    } catch (err) {
      setAuthError(err.message || '登录失败');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    if (authBusy) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      await httpApi.logout();
      orderLinesSeqRef.current += 1;
      if (orderLinesAbortRef.current) {
        orderLinesAbortRef.current.abort();
        orderLinesAbortRef.current = null;
      }
      setUser(null);
      setOrderLines([]);
      navigateToReturn('');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleJump = (e) => {
    e.preventDefault();
    navigateToReturn(returnIdInput);
  };

  const handleSceneReset = () => {
    navigateToReturn('');
    setSceneVersion((v) => v + 1);
  };

  const badge = user ? ROLE_BADGE_MAP[user.role] || ROLE_BADGE_MAP.DEMO_ADMIN : null;

  return (
    <div style={{ minHeight: '100vh', background: '#f1f5f9', color: '#0f172a', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif', minWidth: 0 }}>
      <header style={{ background: '#ffffff', borderBottom: '1px solid #cbd5e1' }}>
        <div className="ret-header-inner" style={{ maxWidth: 1120, margin: '0 auto', padding: '12px 16px', boxSizing: 'border-box', display: 'grid', gap: 10, minWidth: 0 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <strong style={{ fontSize: 16 }}>RET-001 退货与退款工作流</strong>
              {user && badge && (
                <span
                  data-testid="role-badge"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    padding: '2px 10px',
                    borderRadius: 999,
                    fontSize: 12,
                    fontWeight: 600,
                    background: badge.bg,
                    color: badge.color,
                    border: `1px solid ${badge.border}`,
                  }}
                >
                  {badge.label} · {user.id}
                </span>
              )}
              {!user && !initializing && (
                <span data-testid="role-badge" style={{ display: 'inline-flex', alignItems: 'center', padding: '2px 10px', borderRadius: 999, fontSize: 12, background: '#fee2e2', color: '#991b1b', border: '1px solid #fecaca' }}>
                  未登录
                </span>
              )}
            </div>
            <span className="ret-header-hint" style={{ fontSize: 12, color: '#475569' }}>多角色并行请开新标签页（按标签页独立会话隔离）</span>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', minWidth: 0 }} aria-label="演示账号切换">
            {accounts.map((acc) => {
              const active = Boolean(user && user.id === acc.userId);
              const roleKey = acc.roles && acc.roles[0];
              const shortRole = (ROLE_BADGE_MAP[roleKey] && ROLE_BADGE_MAP[roleKey].short) || '';
              return (
                <button
                  key={acc.userId}
                  type="button"
                  className="ret-nav-btn"
                  data-account-id={acc.userId}
                  onClick={() => handleLogin(acc.userId)}
                  disabled={authBusy}
                  aria-pressed={active}
                  style={{
                    ...navBtnBase,
                    borderColor: active ? '#1d4ed8' : '#cbd5e1',
                    background: active ? '#1d4ed8' : '#fff',
                    color: active ? '#fff' : '#0f172a',
                    fontWeight: active ? 600 : 400,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  <span>{acc.userId}</span>
                  {shortRole && (
                    <span style={{ fontSize: 11, opacity: active ? 0.92 : 0.72 }}>{shortRole}</span>
                  )}
                </button>
              );
            })}
            {user && (
              <button
                type="button"
                className="ret-nav-btn"
                data-testid="logout-btn"
                onClick={handleLogout}
                disabled={authBusy}
                style={{ ...navBtnBase, borderColor: '#dc2626', color: '#991b1b' }}
              >
                退出登录
              </button>
            )}
          </div>

          <form onSubmit={handleJump} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', minWidth: 0 }}>
            <input
              aria-label="退货单号直达"
              value={returnIdInput}
              onChange={(e) => setReturnIdInput(e.target.value)}
              placeholder="输入退货单号直达，例如 RET-000001"
              style={{
                flex: '1 1 200px',
                minWidth: 0,
                minHeight: 44,
                padding: '0 10px',
                borderRadius: 6,
                border: '1px solid #cbd5e1',
                boxSizing: 'border-box',
                fontSize: 14,
              }}
            />
            <button type="submit" style={{ ...navBtnBase, background: '#0f172a', color: '#fff', borderColor: '#0f172a' }}>
              查看单号
            </button>
            {returnId && (
              <button type="button" onClick={() => navigateToReturn('')} style={navBtnBase}>
                清空单号
              </button>
            )}
          </form>

          {authError && (
            <p role="alert" style={{ margin: 0, padding: '8px 10px', borderRadius: 6, background: '#fef2f2', border: '1px solid #fecaca', fontSize: 13, color: '#991b1b' }}>
              {authError}
            </p>
          )}
        </div>
      </header>

      <main style={{ maxWidth: 1120, margin: '0 auto', padding: '16px 0 8px', boxSizing: 'border-box', minWidth: 0 }}>
        {initializing && (
          <p style={{ padding: 16, margin: 0, fontSize: 14, color: '#475569' }}>正在恢复当前标签页会话…</p>
        )}

        {!initializing && !user && (
          <section style={{ maxWidth: 720, margin: '0 auto', padding: 16, boxSizing: 'border-box' }}>
            <div style={{ background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, padding: 20 }}>
              <h1 style={{ fontSize: 20, margin: '0 0 8px' }}>请选择一个演示账号登录</h1>
              <p style={{ margin: '0 0 16px', fontSize: 14, color: '#475569' }}>
                每个浏览器标签页使用独立的 <code>sessionStorage</code> Bearer Token（请求使用 <code>credentials: &apos;omit&apos;</code>），退出或切换不会影响其他标签页的身份。
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
                {accounts.map((acc) => (
                  <button
                    key={acc.userId}
                    type="button"
                    onClick={() => handleLogin(acc.userId)}
                    disabled={authBusy}
                    style={{
                      minHeight: 56,
                      textAlign: 'left',
                      padding: '10px 12px',
                      borderRadius: 8,
                      border: '1px solid #cbd5e1',
                      background: '#f8fafc',
                      color: '#0f172a',
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{acc.label || acc.userId}</div>
                    {acc.desc && <div style={{ fontSize: 12, color: '#475569', marginTop: 2 }}>{acc.desc}</div>}
                  </button>
                ))}
              </div>
            </div>
          </section>
        )}

        {!initializing && user && user.role === 'BUYER' && (
          <BuyerProgressPage
            key={`buyer-${user.id}-${sceneVersion}`}
            user={user}
            returnId={returnId}
            onNavigate={navigateToReturn}
            api={httpApi}
            orderLines={orderLines}
            onOrderCreated={() => refreshOrderLines(user)}
          />
        )}

        {!initializing && user && (user.role === 'WAREHOUSE' || user.role === 'CUSTOMER_SERVICE') && (
          <AgentWorkbench
            key={`agent-${user.id}-${user.role}-${sceneVersion}`}
            user={user}
            api={httpApi}
            initialReturnId={returnId}
          />
        )}

        {!initializing && user && user.role === 'RECONCILER' && (
          <ReconcilerPanel
            key={`recon-${user.id}-${sceneVersion}`}
            user={user}
            api={httpApi}
            initialReturnId={returnId}
          />
        )}

        {!initializing && user && user.role === 'DEMO_ADMIN' && (
          <section style={{ maxWidth: 720, margin: '0 auto', padding: 16, boxSizing: 'border-box' }}>
            <div style={{ background: '#fff', border: '1px solid #cbd5e1', borderRadius: 8, padding: 20 }}>
              <h1 style={{ fontSize: 20, margin: '0 0 8px' }}>演示管理员控制台模式</h1>
              <p style={{ margin: 0, fontSize: 14, color: '#475569' }}>
                <code>DEMO-ADMIN</code> 仅拥有演示控制台权限（<code>/v1/demo/control/*</code>），不具备申请退货、验货、客服决定或对账确认等任何业务写权限。请展开下方“演示控制台”操作时钟、渠道剧本、回执补发、场景重置与只读追踪。
              </p>
              {returnId && (
                <p style={{ margin: '10px 0 0', padding: '8px 10px', borderRadius: 6, background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af', fontSize: 13 }}>
                  已带入退货单号 <strong>{returnId}</strong>，请在下方“演示控制台 → 按单号只读追踪”中点击查询。
                </p>
              )}
            </div>
          </section>
        )}
      </main>

      <DemoConsole
        user={user}
        api={httpApi}
        demoControlsEnabled={demoControlsEnabled}
        onSwitchAdmin={() => handleLogin('DEMO-ADMIN')}
        onSceneReset={handleSceneReset}
        activeReturnId={returnId}
        initialTraceId={user && user.role === 'DEMO_ADMIN' ? returnId : ''}
      />
    </div>
  );
}

const styleEl = document.createElement('style');
styleEl.textContent = [
  '*,*::before,*::after{box-sizing:border-box;}',
  'html,body{margin:0;padding:0;}',
  'details>summary::-webkit-details-marker{display:none;}',
  'button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible{outline:2px solid #2563eb;outline-offset:2px;}',
  '.ret-timeline{list-style:none;padding:0;margin:0 0 16px;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;}',
  '@media (max-width:640px){.ret-timeline{grid-template-columns:repeat(auto-fit,minmax(120px,1fr));}}',
  '@media (max-width:520px){.ret-timeline{grid-template-columns:1fr;}.ret-timeline-item{display:flex;align-items:center;gap:10px;}.ret-header-hint{display:none;}.ret-header-inner{padding:8px 12px !important;gap:8px !important;}.ret-nav-btn{padding:0 8px !important;font-size:12px !important;}}',
].join('');
document.head.appendChild(styleEl);

const root = createRoot(document.querySelector('#root'));
root.render(<App />);
