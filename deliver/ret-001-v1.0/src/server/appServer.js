'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');

const { InMemoryRefundStore } = require(path.join(__dirname, '..', 'infrastructure', 'inMemoryRefundStore.js'));
const { makeCreateReturnHandler, makeLookupHandler } = require(path.join(__dirname, '..', 'api', 'httpReturnApplicationHandler.js'));
const { makeInspectionHandler, makeDecisionHandler, makeSweepTimeoutsHandler } = require(path.join(__dirname, '..', 'api', 'httpInspectionDecisionHandler.js'));
const returnView = require(path.join(__dirname, '..', 'api', 'returnView.js'));
const { processEligibilityEvents, consumeEvent, ELIGIBILITY_EVENT_TYPE } = require(path.join(__dirname, '..', 'application', 'eligibilityCheckConsumer.js'));
const { RefundOrchestrator } = require(path.join(__dirname, '..', 'application', 'refundOrchestrator.js'));
const { authorize } = require(path.join(__dirname, '..', 'application', 'returnApplicationService.js'));
const contract = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

const { createClock, parseStrictUtcIso } = require('./clock.js');
const { TrackedPaymentProvider } = require('./trackedProvider.js');
const { buildSeedOrderLines, buildSeeds } = require('./seedBuilder.js');
const { sendJson, sendError, adaptHandlerResult, readJsonBody, parseCookies } = require('./httpAdapter.js');
const { serializeState, restoreState, loadSnapshot, saveSnapshotAtomic } = require('./storePersistence.js');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const START_PAGE_ENTRY = path.join(ROOT_DIR, 'start-page.jsx');

const DEMO_ACCOUNTS = Object.freeze([
  Object.freeze({ userId: 'BUYER-1', roles: Object.freeze(['BUYER']), label: '买家 1 · BUYER-1', desc: '可申请退货、查看本人进度' }),
  Object.freeze({ userId: 'BUYER-2', roles: Object.freeze(['BUYER']), label: '买家 2 · BUYER-2', desc: '隔离测试账号（无权看买家1订单）' }),
  Object.freeze({ userId: 'WH-1', roles: Object.freeze(['WAREHOUSE']), label: '仓库 · WH-1', desc: '仅可处理待验货任务（无金额/证据）' }),
  Object.freeze({ userId: 'CS-1', roles: Object.freeze(['CUSTOMER_SERVICE']), label: '客服 · CS-1', desc: '处理争议复核（不可标记支付成功）' }),
  Object.freeze({ userId: 'RECON-1', roles: Object.freeze(['RECONCILER']), label: '对账员 · RECON-1', desc: '核实渠道回执确认到账' }),
  Object.freeze({ userId: 'DEMO-ADMIN', roles: Object.freeze(['DEMO_ADMIN']), label: '演示管理员 · DEMO-ADMIN', desc: '仅用于演示控制台（无业务写权限）' }),
]);

const ACCOUNTS_BY_ID = new Map(DEMO_ACCOUNTS.map((a) => [a.userId, a]));

const SESSION_COOKIE_NAME = 'ret_session';
const MAX_SESSIONS = 500;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isPositiveSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

function validateLookupEntry(entry) {
  if (!isPlainObject(entry)) return 'lookupAfter entry must be an object';
  if (!contract.PROVIDER_REFUND_STATE_VALUES.includes(entry.state)) {
    return `lookupAfter entry has invalid state: ${String(entry.state)}`;
  }
  if (entry.providerRef !== undefined && (typeof entry.providerRef !== 'string' || !entry.providerRef.trim())) {
    return 'lookupAfter entry providerRef must be a non-empty string';
  }
  if (entry.amountFen !== undefined && !isPositiveSafeInt(entry.amountFen)) {
    return 'lookupAfter entry amountFen must be a positive safe integer';
  }
  return null;
}

function validateProviderBehaviors(behaviors) {
  if (!Array.isArray(behaviors)) return { ok: false, message: 'behaviors must be an array' };
  const normalized = [];
  for (let i = 0; i < behaviors.length; i += 1) {
    const b = behaviors[i];
    if (!isPlainObject(b)) {
      return { ok: false, message: `behaviors[${i}] must be a plain object` };
    }
    const copy = {};
    if (b.throw !== undefined) {
      if (b.throw !== 'timeout') {
        return { ok: false, message: `behaviors[${i}].throw must be "timeout"` };
      }
      copy.throw = 'timeout';
      if (b.booked !== undefined) {
        if (typeof b.booked !== 'boolean') {
          return { ok: false, message: `behaviors[${i}].booked must be a boolean` };
        }
        copy.booked = b.booked;
      }
    } else {
      if (!contract.PROVIDER_REFUND_STATE_VALUES.includes(b.state)) {
        return { ok: false, message: `behaviors[${i}].state is invalid: ${String(b.state)}` };
      }
      copy.state = b.state;
      if (b.loseResponse !== undefined) {
        if (typeof b.loseResponse !== 'boolean') {
          return { ok: false, message: `behaviors[${i}].loseResponse must be a boolean` };
        }
        copy.loseResponse = b.loseResponse;
      }
      if (b.providerRef !== undefined) {
        if (typeof b.providerRef !== 'string' || !b.providerRef.trim()) {
          return { ok: false, message: `behaviors[${i}].providerRef must be a non-empty string` };
        }
        copy.providerRef = b.providerRef.trim();
      }
    }
    if (b.lookupAfter !== undefined) {
      const list = Array.isArray(b.lookupAfter) ? b.lookupAfter : [b.lookupAfter];
      const cleanList = [];
      for (const entry of list) {
        const err = validateLookupEntry(entry);
        if (err) return { ok: false, message: `behaviors[${i}]: ${err}` };
        const cleanEntry = { state: entry.state };
        if (entry.providerRef !== undefined) cleanEntry.providerRef = entry.providerRef.trim();
        if (entry.amountFen !== undefined) cleanEntry.amountFen = entry.amountFen;
        cleanList.push(cleanEntry);
      }
      copy.lookupAfter = Array.isArray(b.lookupAfter) ? cleanList : cleanList[0];
    }
    normalized.push(copy);
  }
  return { ok: true, behaviors: normalized };
}

function computeAdvanceDeltaMs(body, currentMs) {
  let totalDeltaMs = 0;
  const specs = [
    ['ms', 1, false],
    ['hours', 60 * 60 * 1000, true],
    ['days', 24 * 60 * 60 * 1000, true],
  ];
  for (const [field, factor, shouldRound] of specs) {
    if (body[field] === undefined) continue;
    const raw = body[field];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      return { ok: false, message: `${field} must be a finite non-negative number` };
    }
    const delta = shouldRound ? Math.round(raw * factor) : Math.trunc(raw);
    if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(totalDeltaMs + delta)) {
      return { ok: false, message: `${field} value causes timestamp overflow` };
    }
    totalDeltaMs += delta;
  }
  if (!Number.isSafeInteger(currentMs + totalDeltaMs)) {
    return { ok: false, message: 'Clock advance exceeds safe integer range' };
  }
  return { ok: true, totalDeltaMs };
}

const HTML_SHELL = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>RET-001 退货与退款工作流</title>
</head>
<body>
  <div id="root"></div>
  <script src="/page.js"></script>
</body>
</html>`;

function decodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch (_err) {
    return raw;
  }
}

function makeScriptFromPreset(preset) {
  const { ProviderRefundState } = contract;
  switch (preset) {
    case 'normal':
      return null;
    case 'lose-response':
      return [{ state: ProviderRefundState.SUCCESS, loseResponse: true }];
    case 'temp-unaccepted-3':
      return [
        { state: ProviderRefundState.TEMP_UNACCEPTED },
        { state: ProviderRefundState.TEMP_UNACCEPTED },
        { state: ProviderRefundState.TEMP_UNACCEPTED },
      ];
    case 'late-confirmation':
      return [{ state: ProviderRefundState.UNKNOWN }];
    default:
      return undefined;
  }
}

async function bundlePageJs() {
  const esbuild = require('esbuild');
  const result = await esbuild.build({
    entryPoints: [START_PAGE_ENTRY],
    bundle: true,
    write: false,
    minify: true,
    loader: { '.jsx': 'jsx', '.js': 'js' },
  });
  return result.outputFiles[0].text;
}

async function createRetServer(options = {}) {
  const port = options.port !== undefined ? Number(options.port) : Number(process.env.RET_PORT || 8799);
  const host = options.host || '127.0.0.1';
  const demoControls = options.demoControls !== undefined
    ? Boolean(options.demoControls)
    : process.env.DEMO_CONTROLS !== '0';
  const dataFile = options.dataFile !== undefined
    ? (options.dataFile || null)
    : (process.env.RET_DATA_FILE || null);
  const retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : [0, 0];
  const logger = options.logger || null;
  const skipSeeds = Boolean(options.skipSeeds);

  const clock = options.clock || createClock();
  const sessions = new Map();

  let store;
  let provider;
  let orchestrator;
  let createReturnHandler;
  let lookupHandler;
  let inspectionHandler;
  let decisionHandler;
  let sweepHandler;
  let aliases = {};
  let inspectionMeta = new Map();
  let workerConfig = {
    autoEligibility: options.autoEligibility !== undefined ? Boolean(options.autoEligibility) : true,
    autoRefund: options.autoRefund !== undefined ? Boolean(options.autoRefund) : true,
  };
  let stateLockChain = Promise.resolve();

  function withStateLock(fn) {
    const next = stateLockChain.then(fn, fn);
    stateLockChain = next.then(() => undefined, () => undefined);
    return next;
  }

  function buildRuntime(targetStore, targetProvider, targetClock) {
    return {
      createReturnHandler: makeCreateReturnHandler({ store: targetStore.base, clock: targetClock }),
      lookupHandler: makeLookupHandler({ store: targetStore.base }),
      inspectionHandler: makeInspectionHandler({ store: targetStore, clock: targetClock }),
      decisionHandler: makeDecisionHandler({ store: targetStore, clock: targetClock }),
      sweepHandler: makeSweepTimeoutsHandler({ store: targetStore, clock: targetClock }),
      orchestrator: new RefundOrchestrator({
        store: targetStore,
        provider: targetProvider,
        clock: targetClock,
        retryDelaysMs,
      }),
    };
  }

  function wireRuntime() {
    const rt = buildRuntime(store, provider, clock);
    createReturnHandler = rt.createReturnHandler;
    lookupHandler = rt.lookupHandler;
    inspectionHandler = rt.inspectionHandler;
    decisionHandler = rt.decisionHandler;
    sweepHandler = rt.sweepHandler;
    orchestrator = rt.orchestrator;
  }

  function persistIfEnabled() {
    if (!dataFile) return;
    const snap = serializeState({ store, provider, clock, aliases, workerConfig, inspectionMeta });
    saveSnapshotAtomic(dataFile, snap);
  }

  async function initFreshState({ resetClock = false } = {}) {
    const stagingClock = createClock(resetClock ? clock.snapshot().initialMs : clock.now());
    const baseMs = stagingClock.now();
    const nextStore = new InMemoryRefundStore({
      seedOrderLines: buildSeedOrderLines(baseMs),
    });
    const nextProvider = new TrackedPaymentProvider({ clock: stagingClock });
    const nextRuntime = buildRuntime(nextStore, nextProvider, stagingClock);
    const nextWorkerConfig = {
      autoEligibility: options.autoEligibility !== undefined ? Boolean(options.autoEligibility) : true,
      autoRefund: options.autoRefund !== undefined ? Boolean(options.autoRefund) : true,
    };
    let nextAliases = {};
    const nextInspectionMeta = new Map();
    if (!skipSeeds) {
      const seeded = await buildSeeds({
        store: nextStore,
        provider: nextProvider,
        orchestrator: nextRuntime.orchestrator,
        clock: stagingClock,
      });
      nextAliases = seeded.aliases || {};
      if (seeded.inspectionMeta && typeof seeded.inspectionMeta === 'object') {
        for (const [returnId, meta] of Object.entries(seeded.inspectionMeta)) {
          if (meta && typeof meta === 'object') {
            nextInspectionMeta.set(returnId, {
              evidenceRef: typeof meta.evidenceRef === 'string' ? meta.evidenceRef : null,
              inspectionNote: typeof meta.inspectionNote === 'string' ? meta.inspectionNote : null,
            });
          }
        }
      }
    }

    // Atomic synchronous swap after all async seed work completes
    if (resetClock) clock.restore(stagingClock.snapshot());
    nextProvider.clock = clock;
    const swappedRuntime = buildRuntime(nextStore, nextProvider, clock);
    store = nextStore;
    provider = nextProvider;
    aliases = nextAliases;
    inspectionMeta = nextInspectionMeta;
    workerConfig = nextWorkerConfig;
    createReturnHandler = swappedRuntime.createReturnHandler;
    lookupHandler = swappedRuntime.lookupHandler;
    inspectionHandler = swappedRuntime.inspectionHandler;
    decisionHandler = swappedRuntime.decisionHandler;
    sweepHandler = swappedRuntime.sweepHandler;
    orchestrator = swappedRuntime.orchestrator;
    persistIfEnabled();
  }

  const existingSnapshot = dataFile ? loadSnapshot(dataFile) : null;
  if (existingSnapshot) {
    store = new InMemoryRefundStore({ seedOrderLines: [] });
    provider = new TrackedPaymentProvider({ clock });
    const restored = restoreState(existingSnapshot, { store, provider, clock });
    aliases = restored.aliases;
    workerConfig = restored.workerConfig;
    inspectionMeta = new Map();
    if (restored.inspectionMeta && typeof restored.inspectionMeta === 'object') {
      for (const [returnId, meta] of Object.entries(restored.inspectionMeta)) {
        if (meta && typeof meta === 'object') {
          inspectionMeta.set(returnId, {
            evidenceRef: typeof meta.evidenceRef === 'string' ? meta.evidenceRef : null,
            inspectionNote: typeof meta.inspectionNote === 'string' ? meta.inspectionNote : null,
          });
        }
      }
    }
    wireRuntime();
    if (workerConfig.autoRefund) {
      const refunding = await store.listReturnsByStatus(contract.ReturnStatus.REFUNDING);
      let recoveredAny = false;
      for (const rec of refunding) {
        try {
          await orchestrator.handleApproved(rec.returnId);
          recoveredAny = true;
        } catch (err) {
          if (logger) logger.error(`[ret-001] startup REFUNDING recovery failed for ${rec.returnId}:`, err);
        }
      }
      if (recoveredAny) persistIfEnabled();
    }
  } else {
    await initFreshState({ resetClock: false });
  }

  let cachedPageJs = null;

  function pruneSessions(nowMs = Date.now()) {
    for (const [token, sess] of sessions.entries()) {
      if (!sess || nowMs - sess.createdAtMs > SESSION_TTL_MS) {
        sessions.delete(token);
      }
    }
  }

  function getActiveSession(token) {
    if (!token) return null;
    const sess = sessions.get(token);
    if (!sess) return null;
    if (Date.now() - sess.createdAtMs > SESSION_TTL_MS) {
      sessions.delete(token);
      return null;
    }
    return { token, userId: sess.userId, roles: sess.roles.slice(), label: sess.label };
  }

  function resolveSession(req) {
    const authHeader = req.headers.authorization || req.headers.Authorization;
    if (typeof authHeader === 'string' && authHeader.length > 0) {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (!match) return null;
      return getActiveSession(match[1].trim());
    }
    const cookies = parseCookies(req.headers.cookie);
    return getActiveSession(cookies[SESSION_COOKIE_NAME]);
  }

  function toIdentity(session) {
    if (!session) return null;
    return { userId: session.userId, roles: session.roles.slice() };
  }

  function requireAuth(res, session, capability) {
    try {
      return authorize(toIdentity(session), capability);
    } catch (err) {
      sendError(res, err.http || 401, err.code || 'UNAUTHORIZED', err.message || err.code);
      return null;
    }
  }

  function requireDemoAdmin(res, session) {
    if (!demoControls) {
      sendError(res, 404, 'DEMO_CONTROLS_DISABLED', '演示控制台已关闭');
      return false;
    }
    if (!session) {
      sendError(res, 401, 'UNAUTHORIZED', 'UNAUTHORIZED');
      return false;
    }
    if (!session.roles.includes('DEMO_ADMIN')) {
      sendError(res, 403, 'FORBIDDEN_ROLE', 'FORBIDDEN_ROLE');
      return false;
    }
    return true;
  }

  function findAliasForReturn(returnId) {
    for (const [alias, id] of Object.entries(aliases)) {
      if (id === returnId) return alias;
    }
    return null;
  }

  function buildExceptionItem(rec) {
    const audits = store.audits.get(rec.returnId) || [];
    const lastInspOrTimeout = audits
      .slice()
      .reverse()
      .find((a) => a.toStatus === contract.ReturnStatus.REVIEW || a.fromStatus === contract.ReturnStatus.WAIT_INSPECTION);
    const refund = store.getRefund(rec.returnId);
    const type = rec.status === contract.ReturnStatus.RECONCILE
      ? contract.ExceptionType.REFUND_RECONCILE
      : contract.ExceptionType.INSPECTION_DISPUTE;
    const meta = inspectionMeta.get(rec.returnId) || null;
    const auditEvidence = (lastInspOrTimeout && lastInspOrTimeout.evidenceRef) || (refund && refund.evidenceRef) || null;
    const inspectionNote = (meta && meta.inspectionNote) || null;
    return {
      returnId: rec.returnId,
      orderLineId: rec.orderLineId,
      type,
      status: rec.status,
      version: rec.version,
      amountFen: rec.amountFen,
      inspectionResult: rec.inspectionResult || null,
      manualReason: rec.manualReason || (refund && refund.manualReason) || null,
      evidenceRef: (meta && meta.evidenceRef) || auditEvidence,
      inspectionNote,
      note: inspectionNote,
      updatedAt: rec.updatedAt || rec.submittedAt,
      refund,
    };
  }

  async function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();

    try {
      let url;
      try {
        url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      } catch (_urlErr) {
        return sendError(res, 400, 'INVALID_URL', 'Invalid request URL or Host header');
      }
      const pathname = url.pathname;

      // --- Static frontend ---
      if (method === 'GET' && pathname === '/') {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.writeHead(200);
        res.end(HTML_SHELL);
        return;
      }

      if (method === 'GET' && pathname === '/page.js') {
        if (!cachedPageJs || options.devRebuild) {
          cachedPageJs = await bundlePageJs();
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.writeHead(200);
        res.end(cachedPageJs);
        return;
      }

      // --- Health ---
      if (method === 'HEAD' && pathname === '/health') {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.writeHead(200);
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, demoControlsEnabled: demoControls, nowIso: clock.iso() });
      }

      const session = resolveSession(req);

      // --- Session API (always enabled even when DEMO_CONTROLS=0) ---
      if (method === 'GET' && pathname === '/v1/demo/accounts') {
        return sendJson(res, 200, {
          accounts: DEMO_ACCOUNTS.map((a) => ({ userId: a.userId, roles: a.roles.slice(), label: a.label, desc: a.desc })),
          demoControlsEnabled: demoControls,
        });
      }

      if (method === 'POST' && pathname === '/v1/demo/session') {
        const body = await readJsonBody(req);
        const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
        const account = ACCOUNTS_BY_ID.get(accountId);
        if (!account) {
          return sendError(res, 400, 'INVALID_ACCOUNT', `Unknown accountId: ${accountId}`);
        }
        const nowMs = Date.now();
        pruneSessions(nowMs);
        while (sessions.size >= MAX_SESSIONS) {
          const oldest = sessions.keys().next().value;
          if (oldest === undefined) break;
          sessions.delete(oldest);
        }
        const token = crypto.randomBytes(24).toString('hex');
        const sess = {
          userId: account.userId,
          roles: account.roles.slice(),
          label: account.label,
          createdAt: clock.iso(),
          createdAtMs: nowMs,
        };
        sessions.set(token, sess);
        return sendJson(
          res,
          200,
          { token, account: { userId: sess.userId, roles: sess.roles, label: sess.label } },
          { 'Set-Cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax` }
        );
      }

      if (method === 'GET' && pathname === '/v1/demo/session') {
        if (!session) return sendError(res, 401, 'UNAUTHORIZED', 'UNAUTHORIZED');
        return sendJson(res, 200, {
          account: { userId: session.userId, roles: session.roles, label: session.label },
        });
      }

      if (method === 'DELETE' && pathname === '/v1/demo/session') {
        if (session && session.token) sessions.delete(session.token);
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` }
        );
      }

      // --- Business API ---
      if (method === 'GET' && pathname === '/v1/order-lines') {
        const auth = requireAuth(res, session, 'createReturn');
        if (!auth) return;
        const lines = [];
        for (const line of store.base.orderLines.values()) {
          if (line.buyerId !== auth.userId) continue;
          const existing = store.base.returnsByLine.get(line.orderLineId);
          lines.push({
            orderLineId: line.orderLineId,
            orderId: line.orderId,
            amountFen: line.amountFen,
            signedAt: line.signedAt,
            returnable: line.returnable,
            label: line.label || line.orderLineId,
            returnId: existing ? existing.returnId : null,
            returnStatus: existing ? existing.status : null,
            returnVersion: existing ? existing.version : null,
            returnRefundConfirmed: existing
              ? Boolean(contract.mayShowRefundSuccess(existing.status, existing.refundConfirmed === true))
              : false,
            eligibilityReasonCode: existing ? (existing.eligibilityReasonCode || null) : null,
            demoAlias: existing ? findAliasForReturn(existing.returnId) : null,
          });
        }
        return sendJson(res, 200, { items: lines });
      }

      if (method === 'POST' && pathname === '/v1/returns') {
        const body = await readJsonBody(req);
        const outcome = await withStateLock(async () => {
          const preReturnCount = store.base.returnsById.size;
          const result = await createReturnHandler({
            identity: toIdentity(session),
            headers: req.headers,
            body,
          });
          if (result.status === 201 && workerConfig.autoEligibility) {
            let parsed = null;
            try { parsed = typeof result.body === 'string' ? JSON.parse(result.body) : result.body; } catch (_e) { /* noop */ }
            const isNewReturn = Boolean(parsed && parsed.returnId && store.base.returnsById.size > preReturnCount);
            if (isNewReturn) {
              const targetEvents = (store.events || []).filter(
                (e) => e && e.eventType === ELIGIBILITY_EVENT_TYPE && e.delivered !== true && e.returnId === parsed.returnId
              );
              for (const event of targetEvents) {
                const evaluatedAt = clock.iso();
                const evOutcome = await consumeEvent({ store, event, evaluatedAt, clock });
                if (evOutcome.action === 'APPLIED' || evOutcome.action === 'DUPLICATE' || evOutcome.action === 'LATE') {
                  event.delivered = true;
                  if (event.deliveredAt === undefined) event.deliveredAt = evaluatedAt;
                }
              }
              const fresh = await store.getReturnById(parsed.returnId);
              persistIfEnabled();
              if (fresh) {
                return {
                  json: {
                    ...parsed,
                    status: fresh.status,
                    version: fresh.version,
                    updatedAt: fresh.updatedAt || fresh.submittedAt,
                    eligibilityReasonCode: fresh.eligibilityReasonCode || null,
                    nextAction: fresh.nextAction || null,
                  },
                };
              }
            }
          }
          if (result.status >= 200 && result.status < 300) persistIfEnabled();
          return { result };
        });
        if (outcome.json) return sendJson(res, 201, outcome.json);
        return adaptHandlerResult(res, outcome.result);
      }

      if (method === 'GET' && pathname === '/v1/returns/lookup') {
        const result = await lookupHandler({
          identity: toIdentity(session),
          headers: req.headers,
        });
        return adaptHandlerResult(res, result);
      }

      const buyerReturnMatch = /^\/v1\/returns\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && buyerReturnMatch) {
        const returnId = decodeParam(buyerReturnMatch[1]);
        const result = await returnView.getReturn({
          store,
          identity: toIdentity(session),
          returnId,
        });
        if (result.status === 200 && result.body && typeof result.body === 'object') {
          const rec = await store.getReturnById(returnId);
          if (rec && rec.status === contract.ReturnStatus.REJECTED) {
            const enriched = {
              ...result.body,
              eligibilityReasonCode: rec.eligibilityReasonCode || null,
            };
            if (rec.decisionReason) enriched.decisionReason = rec.decisionReason;
            return sendJson(res, 200, enriched, result.headers);
          }
        }
        return adaptHandlerResult(res, result);
      }

      if (method === 'GET' && pathname === '/v1/inspections') {
        const auth = requireAuth(res, session, 'writeInspection');
        if (!auth) return;
        const rows = await store.listReturnsByStatus(contract.ReturnStatus.WAIT_INSPECTION);
        const items = rows.map((r) => ({
          returnId: r.returnId,
          status: r.status,
          version: r.version,
          updatedAt: r.updatedAt || r.submittedAt,
        }));
        return sendJson(res, 200, { items });
      }

      const inspItemMatch = /^\/v1\/inspections\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && inspItemMatch) {
        const auth = requireAuth(res, session, 'writeInspection');
        if (!auth) return;
        const returnId = decodeParam(inspItemMatch[1]);
        const rec = await store.getReturnById(returnId);
        if (!rec) return sendError(res, 404, 'NOT_FOUND', 'NOT_FOUND');
        return sendJson(res, 200, {
          returnId: rec.returnId,
          status: rec.status,
          version: rec.version,
          updatedAt: rec.updatedAt || rec.submittedAt,
        });
      }

      const inspPostMatch = /^\/v1\/returns\/([^/]+)\/inspection$/.exec(pathname);
      if (method === 'POST' && inspPostMatch) {
        const returnId = decodeParam(inspPostMatch[1]);
        const body = await readJsonBody(req);
        const outcome = await withStateLock(async () => {
          const result = await inspectionHandler({
            identity: toIdentity(session),
            params: { id: returnId },
            body,
          });
          if (result.status === 200) {
            let parsed = null;
            try { parsed = typeof result.body === 'string' ? JSON.parse(result.body) : result.body; } catch (_e) { /* noop */ }
            if (parsed && !parsed.duplicate && !parsed.lateEvent) {
              const evRef = typeof body.evidenceRef === 'string' && body.evidenceRef.trim()
                ? body.evidenceRef.trim()
                : null;
              const inspNote = typeof body.note === 'string' && body.note.trim()
                ? body.note.trim()
                : null;
              if (evRef || inspNote) {
                inspectionMeta.set(returnId, { evidenceRef: evRef, inspectionNote: inspNote });
              }
            }
            // Always persist committed transition BEFORE invoking autoRefund
            persistIfEnabled();

            let autoRefundError = null;
            if (parsed && !parsed.duplicate && !parsed.lateEvent && parsed.status === contract.ReturnStatus.APPROVED && workerConfig.autoRefund) {
              try {
                await orchestrator.handleApproved(returnId);
              } catch (refundErr) {
                autoRefundError = (refundErr && (refundErr.code || refundErr.message)) || 'AUTO_REFUND_FAILED';
                if (logger) logger.error('[ret-001] autoRefund failed after inspection:', refundErr);
              } finally {
                persistIfEnabled();
              }
            }
            if (parsed) {
              const fresh = await store.getReturnById(returnId);
              if (fresh) {
                const payload = {
                  ...parsed,
                  status: fresh.status,
                  version: fresh.version,
                  updatedAt: fresh.updatedAt || fresh.submittedAt,
                  refundConfirmed: Boolean(contract.mayShowRefundSuccess(fresh.status, fresh.refundConfirmed === true)),
                };
                if (autoRefundError) payload.autoRefundError = autoRefundError;
                return { json: payload };
              }
            }
          }
          return { result };
        });
        if (outcome.json) return sendJson(res, 200, outcome.json);
        return adaptHandlerResult(res, outcome.result);
      }

      if (method === 'GET' && pathname === '/v1/exceptions') {
        const auth = requireAuth(res, session, 'listExceptions');
        if (!auth) return;
        const typeFilter = url.searchParams.get('type');
        if (typeFilter !== null && typeFilter !== '' && !contract.EXCEPTION_TYPE_VALUES.includes(typeFilter)) {
          return sendError(res, 400, 'INVALID_INPUT', `Invalid exception type: ${typeFilter}`);
        }
        const items = [];
        for (const rec of store.base.returnsById.values()) {
          if (rec.status !== contract.ReturnStatus.REVIEW && rec.status !== contract.ReturnStatus.RECONCILE) continue;
          const item = buildExceptionItem(rec);
          if (typeFilter && item.type !== typeFilter) continue;
          items.push(item);
        }
        return sendJson(res, 200, { items });
      }

      const excItemMatch = /^\/v1\/exceptions\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && excItemMatch) {
        const auth = requireAuth(res, session, 'listExceptions');
        if (!auth) return;
        const returnId = decodeParam(excItemMatch[1]);
        const rec = await store.getReturnById(returnId);
        if (!rec || (rec.status !== contract.ReturnStatus.REVIEW && rec.status !== contract.ReturnStatus.RECONCILE)) {
          return sendError(res, 404, 'NOT_FOUND', 'NOT_FOUND');
        }
        return sendJson(res, 200, buildExceptionItem(rec));
      }

      const decisionPostMatch = /^\/v1\/returns\/([^/]+)\/decision$/.exec(pathname);
      if (method === 'POST' && decisionPostMatch) {
        const returnId = decodeParam(decisionPostMatch[1]);
        const body = await readJsonBody(req);
        const outcome = await withStateLock(async () => {
          const result = await decisionHandler({
            identity: toIdentity(session),
            params: { id: returnId },
            body,
          });
          if (result.status === 200) {
            let parsed = null;
            try { parsed = typeof result.body === 'string' ? JSON.parse(result.body) : result.body; } catch (_e) { /* noop */ }
            // Always persist committed transition BEFORE invoking autoRefund
            persistIfEnabled();

            let autoRefundError = null;
            if (parsed && !parsed.duplicate && !parsed.lateEvent && parsed.status === contract.ReturnStatus.APPROVED && workerConfig.autoRefund) {
              try {
                await orchestrator.handleApproved(returnId);
              } catch (refundErr) {
                autoRefundError = (refundErr && (refundErr.code || refundErr.message)) || 'AUTO_REFUND_FAILED';
                if (logger) logger.error('[ret-001] autoRefund failed after decision:', refundErr);
              } finally {
                persistIfEnabled();
              }
            }
            if (parsed) {
              const fresh = await store.getReturnById(returnId);
              if (fresh) {
                const payload = {
                  ...parsed,
                  status: fresh.status,
                  version: fresh.version,
                  updatedAt: fresh.updatedAt || fresh.submittedAt,
                  refundConfirmed: Boolean(contract.mayShowRefundSuccess(fresh.status, fresh.refundConfirmed === true)),
                };
                if (autoRefundError) payload.autoRefundError = autoRefundError;
                return { json: payload };
              }
            }
          }
          return { result };
        });
        if (outcome.json) return sendJson(res, 200, outcome.json);
        return adaptHandlerResult(res, outcome.result);
      }

      if (method === 'GET' && pathname === '/v1/reconcile') {
        const auth = requireAuth(res, session, 'reconcileRefund');
        if (!auth) return;
        const items = [];
        for (const rec of store.base.returnsById.values()) {
          if (rec.status !== contract.ReturnStatus.RECONCILE) continue;
          items.push({
            returnId: rec.returnId,
            status: rec.status,
            version: rec.version,
            amountFen: rec.amountFen,
            manualReason: rec.manualReason || null,
            updatedAt: rec.updatedAt || rec.submittedAt,
            refund: store.getRefund(rec.returnId),
          });
        }
        return sendJson(res, 200, { items });
      }

      const reconcileItemMatch = /^\/v1\/reconcile\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && reconcileItemMatch) {
        const auth = requireAuth(res, session, 'reconcileRefund');
        if (!auth) return;
        const returnId = decodeParam(reconcileItemMatch[1]);
        const rec = await store.getReturnById(returnId);
        if (!rec || rec.status !== contract.ReturnStatus.RECONCILE) {
          return sendError(res, 404, 'NOT_FOUND', 'NOT_FOUND');
        }
        return sendJson(res, 200, {
          returnId: rec.returnId,
          status: rec.status,
          version: rec.version,
          amountFen: rec.amountFen,
          manualReason: rec.manualReason || null,
          updatedAt: rec.updatedAt || rec.submittedAt,
          refund: store.getRefund(returnId),
        });
      }

      const reconcileConfirmMatch = /^\/v1\/reconcile\/([^/]+)\/confirm$/.exec(pathname);
      if (method === 'POST' && reconcileConfirmMatch) {
        const auth = requireAuth(res, session, 'reconcileRefund');
        if (!auth) return;
        const returnId = decodeParam(reconcileConfirmMatch[1]);
        const body = await readJsonBody(req);
        if (typeof body.providerRef !== 'string') {
          return sendError(res, 400, 'INVALID_INPUT', 'providerRef must be a string');
        }
        if (typeof body.evidenceRef !== 'string') {
          return sendError(res, 400, 'INVALID_INPUT', 'evidenceRef must be a string');
        }
        if (!isPositiveSafeInt(body.amountFen)) {
          return sendError(res, 400, 'INVALID_INPUT', 'amountFen must be a positive safe integer');
        }
        const normalizedReceipt = {
          providerRef: body.providerRef.trim(),
          evidenceRef: body.evidenceRef.trim(),
          amountFen: body.amountFen,
        };
        try {
          const payload = await withStateLock(async () => {
            const outcome = await orchestrator.confirmReceipt(auth, returnId, normalizedReceipt);
            const fresh = await store.getReturnById(returnId);
            persistIfEnabled();
            return {
              ...outcome,
              status: fresh ? fresh.status : null,
              version: fresh ? fresh.version : null,
              refundConfirmed: fresh
                ? Boolean(contract.mayShowRefundSuccess(fresh.status, fresh.refundConfirmed === true))
                : false,
            };
          });
          return sendJson(res, 200, payload);
        } catch (err) {
          if (err && err.http) {
            return sendError(res, err.http, err.code, err.message);
          }
          throw err;
        }
      }

      // --- Demo Control API (DEMO_ADMIN only, disabled when DEMO_CONTROLS=0) ---
      if (pathname.startsWith('/v1/demo/control/')) {
        if (!requireDemoAdmin(res, session)) return;

        if (method === 'GET' && pathname === '/v1/demo/control/state') {
          const pendingEvents = store.base.events.filter((e) => e.delivered !== true).length;
          return sendJson(res, 200, {
            nowIso: clock.iso(),
            clock: clock.snapshot(),
            workerConfig: { ...workerConfig },
            aliases: { ...aliases },
            demoControlsEnabled: demoControls,
            providerCalls: { ...provider.calls },
            scriptedReturnIds: provider.getScriptedReturnIds(),
            returnCount: store.base.returnsById.size,
            pendingEvents,
          });
        }

        if (method === 'POST' && pathname === '/v1/demo/control/clock/advance') {
          const body = await readJsonBody(req);
          const payload = await withStateLock(async () => {
            const check = computeAdvanceDeltaMs(body, clock.now());
            if (!check.ok) return { error: check.message };
            clock.advanceMs(check.totalDeltaMs);
            persistIfEnabled();
            return { data: { nowIso: clock.iso(), clock: clock.snapshot() } };
          });
          if (payload.error) return sendError(res, 400, 'INVALID_INPUT', payload.error);
          return sendJson(res, 200, payload.data);
        }

        if (method === 'POST' && pathname === '/v1/demo/control/clock/reset') {
          const body = await readJsonBody(req);
          const payload = await withStateLock(async () => {
            if (body.iso !== undefined) {
              try {
                parseStrictUtcIso(body.iso);
              } catch (err) {
                return { error: err.message };
              }
            }
            clock.reset(body.iso);
            persistIfEnabled();
            return { data: { nowIso: clock.iso(), clock: clock.snapshot() } };
          });
          if (payload.error) return sendError(res, 400, 'INVALID_INPUT', payload.error);
          return sendJson(res, 200, payload.data);
        }

        if (method === 'POST' && pathname === '/v1/demo/control/sweep-timeouts') {
          const payload = await withStateLock(async () => {
            const moved = await sweepHandler();
            persistIfEnabled();
            return { moved, nowIso: clock.iso() };
          });
          return sendJson(res, 200, payload);
        }

        if (method === 'POST' && pathname === '/v1/demo/control/workers') {
          const body = await readJsonBody(req);
          const payload = await withStateLock(async () => {
            if (typeof body.autoEligibility === 'boolean') workerConfig.autoEligibility = body.autoEligibility;
            if (typeof body.autoRefund === 'boolean') workerConfig.autoRefund = body.autoRefund;
            persistIfEnabled();
            return { workerConfig: { ...workerConfig } };
          });
          return sendJson(res, 200, payload);
        }

        if (method === 'POST' && pathname === '/v1/demo/control/workers/run') {
          const body = await readJsonBody(req);
          const payload = await withStateLock(async () => {
            const eligibility = await processEligibilityEvents({ store, clock });
            const refunds = [];
            if (body.includeRefunds !== false) {
              const approved = await store.listReturnsByStatus(contract.ReturnStatus.APPROVED);
              const refunding = await store.listReturnsByStatus(contract.ReturnStatus.REFUNDING);
              for (const rec of [...approved, ...refunding]) {
                try {
                  refunds.push(await orchestrator.handleApproved(rec.returnId));
                } catch (err) {
                  if (logger) logger.error(`[ret-001] worker recovery failed for ${rec.returnId}:`, err);
                  refunds.push({
                    returnId: rec.returnId,
                    error: (err && (err.code || err.message)) || 'WORKER_REFUND_FAILED',
                  });
                }
              }
            }
            persistIfEnabled();
            return { eligibility, refunds };
          });
          return sendJson(res, 200, payload);
        }

        if (method === 'POST' && pathname === '/v1/demo/control/provider/script') {
          const body = await readJsonBody(req);
          const returnId = typeof body.returnId === 'string' ? body.returnId.trim() : '';
          if (!returnId) return sendError(res, 400, 'INVALID_INPUT', 'returnId is required');
          if (body.preset !== undefined) {
            const presetBehaviors = makeScriptFromPreset(body.preset);
            if (presetBehaviors === undefined) {
              return sendError(res, 400, 'INVALID_PRESET', `Unknown preset: ${body.preset}`);
            }
            const payload = await withStateLock(async () => {
              if (presetBehaviors === null) {
                provider.clearScript(returnId);
              } else {
                provider.setScript(returnId, presetBehaviors);
              }
              persistIfEnabled();
              return { ok: true, returnId, script: provider.script[returnId] || [] };
            });
            return sendJson(res, 200, payload);
          }
          if (body.behaviors !== undefined) {
            const validated = validateProviderBehaviors(body.behaviors);
            if (!validated.ok) return sendError(res, 400, 'INVALID_INPUT', validated.message);
            const payload = await withStateLock(async () => {
              provider.setScript(returnId, validated.behaviors);
              persistIfEnabled();
              return { ok: true, returnId, script: provider.script[returnId] || [] };
            });
            return sendJson(res, 200, payload);
          }
          return sendError(res, 400, 'INVALID_INPUT', 'preset or behaviors array is required');
        }

        if (method === 'POST' && pathname === '/v1/demo/control/provider/settle') {
          const body = await readJsonBody(req);
          const returnId = typeof body.returnId === 'string' ? body.returnId.trim() : '';
          if (!returnId) return sendError(res, 400, 'INVALID_INPUT', 'returnId is required');
          if (body.amountFen !== undefined && !isPositiveSafeInt(body.amountFen)) {
            return sendError(res, 400, 'INVALID_INPUT', 'amountFen must be a positive safe integer');
          }
          if (body.providerRef !== undefined && typeof body.providerRef !== 'string') {
            return sendError(res, 400, 'INVALID_INPUT', 'providerRef must be a string');
          }
          const trimmedRef = typeof body.providerRef === 'string' && body.providerRef.trim()
            ? body.providerRef.trim()
            : undefined;
          const result = await withStateLock(async () => {
            const rec = await store.getReturnById(returnId);
            if (!rec) return { status: 404, code: 'NOT_FOUND', message: 'NOT_FOUND' };
            if (rec.status === contract.ReturnStatus.REFUNDED) {
              return { status: 409, code: 'INVALID_TRANSITION', message: 'Return is already REFUNDED' };
            }
            const amountFen = body.amountFen !== undefined ? body.amountFen : rec.amountFen;
            const entry = provider.settleReceipt(returnId, amountFen, trimmedRef);
            persistIfEnabled();
            return { data: { ok: true, returnId, entry } };
          });
          if (result.status) return sendError(res, result.status, result.code, result.message);
          return sendJson(res, 200, result.data);
        }

        if (method === 'POST' && pathname === '/v1/demo/control/reset') {
          const payload = await withStateLock(async () => {
            await initFreshState({ resetClock: true });
            return { ok: true, nowIso: clock.iso(), aliases: { ...aliases } };
          });
          return sendJson(res, 200, payload);
        }

        const traceMatch = /^\/v1\/demo\/control\/trace\/([^/]+)$/.exec(pathname);
        if (method === 'GET' && traceMatch) {
          const returnId = decodeParam(traceMatch[1]);
          const returnRecord = await store.getReturnById(returnId);
          if (!returnRecord) return sendError(res, 404, 'NOT_FOUND', 'NOT_FOUND');
          const events = await store.listEventsByReturn(returnId);
          const audits = await store.listAudits(returnId);
          const conflicts = Array.from(store.conflicts.values()).filter((c) => c.returnId === returnId);
          const refundInstruction = store.getRefund(returnId);
          return sendJson(res, 200, {
            returnId,
            demoAlias: findAliasForReturn(returnId),
            returnRecord,
            events,
            audits,
            conflicts,
            refundInstruction,
            inspectionMeta: inspectionMeta.get(returnId) || null,
            calls: provider.getCallsFor(returnId),
            successCount: provider.successCount(returnId),
            providerLedger: provider.submittedEntries(returnId),
          });
        }

        return sendError(res, 404, 'NOT_FOUND', 'Unknown control endpoint');
      }

      return sendError(res, 404, 'NOT_FOUND', 'Route not found');
    } catch (err) {
      if (res.headersSent || res.writableEnded) return;
      if (err && typeof err.http === 'number') {
        return sendError(res, err.http, err.code, err.message);
      }
      if (logger) logger.error('[ret-001]', err);
      return sendError(res, 500, 'INTERNAL_ERROR', 'INTERNAL_ERROR');
    }
  }

  const server = http.createServer(handleRequest);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    port: actualPort,
    host,
    baseUrl,
    get clock() { return clock; },
    get store() { return store; },
    get provider() { return provider; },
    get orchestrator() { return orchestrator; },
    get aliases() { return { ...aliases }; },
    get workerConfig() { return { ...workerConfig }; },
    close: () => new Promise((resolve, reject) => {
      let persistErr = null;
      try {
        persistIfEnabled();
      } catch (err) {
        persistErr = err;
        if (logger) logger.error('[ret-001] persist on close failed:', err);
      }
      server.close((err) => {
        if (persistErr) return reject(persistErr);
        if (err) return reject(err);
        return resolve();
      });
    }),
  };
}

module.exports = {
  createRetServer,
  DEMO_ACCOUNTS,
};
