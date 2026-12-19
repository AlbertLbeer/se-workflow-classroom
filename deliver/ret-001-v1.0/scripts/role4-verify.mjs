import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findBrowserExecutable, launchHeadlessBrowser } from '../../../case/verify/browser.mjs';

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const { createRetServer } = require(join(ROOT_DIR, 'src', 'server', 'appServer.js'));
const { createClock } = require(join(ROOT_DIR, 'src', 'server', 'clock.js'));

const SCREENSHOT_DIR = process.env.ROLE4_SCREENSHOT_DIR || join(tmpdir(), 'ret001-role4-screenshots');

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const results = [];
let failed = 0;

async function test(name, fn) {
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    results.push({ name, ok: true, ms });
    console.log(`PASS [${ms}ms] ${name}`);
  } catch (err) {
    failed += 1;
    const ms = Date.now() - start;
    results.push({ name, ok: false, ms, error: err && err.stack ? err.stack : String(err) });
    console.error(`FAIL [${ms}ms] ${name}\n  ${err && err.message ? err.message : err}`);
  }
}

async function jsonReq(baseUrl, path, { method = 'GET', token, headers = {}, body } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: finalHeaders,
    body: payload,
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  return { status: res.status, headers: res.headers, data };
}

async function login(baseUrl, accountId) {
  const res = await jsonReq(baseUrl, '/v1/demo/session', {
    method: 'POST',
    body: { accountId },
  });
  assert.equal(res.status, 200, `login ${accountId} expected 200 got ${res.status}`);
  assert.ok(res.data && res.data.token, `login ${accountId} missing token`);
  return res.data;
}

async function withServer(opts, fn) {
  const srv = await createRetServer({ port: 0, logger: null, ...opts });
  try {
    return await fn(srv);
  } finally {
    if (srv.server && typeof srv.server.closeAllConnections === 'function') {
      srv.server.closeAllConnections();
    }
    await srv.close();
  }
}

// ============================================================
// SECTION A: HTTP & Boundary Checks (Real createRetServer)
// ============================================================
async function runHttpSuite() {
  console.log('\n=== Section A: HTTP & Boundary Checks ===');

  await test('A1. Happy path ¥129.00 end-to-end', async () => {
    await withServer({}, async (srv) => {
      const buyer = await login(srv.baseUrl, 'BUYER-1');
      const wh = await login(srv.baseUrl, 'WH-1');
      const admin = await login(srv.baseUrl, 'DEMO-ADMIN');

      const created = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A1-KEY-1' },
        body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'NO_LONGER_NEEDED' },
      });
      assert.equal(created.status, 201);
      assert.equal(created.data.status, 'WAIT_INSPECTION');
      const returnId = created.data.returnId;

      const insp = await jsonReq(srv.baseUrl, `/v1/returns/${returnId}/inspection`, {
        method: 'POST',
        token: wh.token,
        body: { eventId: 'A1-INSP-1', result: 'PASS', version: created.data.version },
      });
      assert.equal(insp.status, 200);
      assert.equal(insp.data.status, 'REFUNDED');
      assert.equal(insp.data.refundConfirmed, true);

      const view = await jsonReq(srv.baseUrl, `/v1/returns/${returnId}`, { token: buyer.token });
      assert.equal(view.status, 200);
      assert.equal(view.data.status, 'REFUNDED');
      assert.equal(view.data.refundConfirmed, true);

      const trace = await jsonReq(srv.baseUrl, `/v1/demo/control/trace/${returnId}`, { token: admin.token });
      assert.equal(trace.status, 200);
      assert.equal(trace.data.calls.refund, 1);
      assert.equal(trace.data.successCount, 1);
    });
  });

  await test('A2. Manual review approve & reject (empty reason 422)', async () => {
    await withServer({}, async (srv) => {
      const buyer = await login(srv.baseUrl, 'BUYER-1');
      const wh = await login(srv.baseUrl, 'WH-1');
      const cs = await login(srv.baseUrl, 'CS-1');

      // Approve path
      const c1 = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A2-APP-1' },
        body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'DAMAGED' },
      });
      assert.equal(c1.status, 201);
      const id1 = c1.data.returnId;

      const f1 = await jsonReq(srv.baseUrl, `/v1/returns/${id1}/inspection`, {
        method: 'POST',
        token: wh.token,
        body: { eventId: 'A2-FAIL-1', result: 'FAIL', version: c1.data.version, note: 'damaged box' },
      });
      assert.equal(f1.status, 200);
      assert.equal(f1.data.status, 'REVIEW');

      const empty = await jsonReq(srv.baseUrl, `/v1/returns/${id1}/decision`, {
        method: 'POST',
        token: cs.token,
        body: { eventId: 'A2-DEC-EMPTY', decision: 'APPROVE', reason: '   ', version: f1.data.version },
      });
      assert.equal(empty.status, 422);
      assert.equal(empty.data.error.code, 'MISSING_REASON');

      const app = await jsonReq(srv.baseUrl, `/v1/returns/${id1}/decision`, {
        method: 'POST',
        token: cs.token,
        body: { eventId: 'A2-DEC-APP', decision: 'APPROVE', reason: '核实运输破损同意退款', version: f1.data.version },
      });
      assert.equal(app.status, 200);
      assert.equal(app.data.status, 'REFUNDED');
      assert.equal(app.data.refundConfirmed, true);

      // Reject path
      const c2 = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A2-REJ-1' },
        body: { orderLineId: 'OL-DEMO-TIMEOUT', reasonCode: 'DAMAGED' },
      });
      const id2 = c2.data.returnId;
      const f2 = await jsonReq(srv.baseUrl, `/v1/returns/${id2}/inspection`, {
        method: 'POST',
        token: wh.token,
        body: { eventId: 'A2-FAIL-2', result: 'FAIL', version: c2.data.version },
      });
      assert.equal(f2.data.status, 'REVIEW');

      const rej = await jsonReq(srv.baseUrl, `/v1/returns/${id2}/decision`, {
        method: 'POST',
        token: cs.token,
        body: { eventId: 'A2-DEC-REJ', decision: 'REJECT', reason: '超出退货标准，予以拒绝', version: f2.data.version },
      });
      assert.equal(rej.status, 200);
      assert.equal(rej.data.status, 'REJECTED');
    });
  });

  await test('A3. Exact time boundaries: 168h vs 168h+1ms, 14d-1ms vs 14d', async () => {
    // 168h allowed
    await withServer({}, async (srv) => {
      const baseMs = srv.clock.now();
      srv.store.base.orderLines.set('OL-168H-EXACT', {
        orderLineId: 'OL-168H-EXACT',
        orderId: 'ORD-168H',
        buyerId: 'BUYER-1',
        amountFen: 5000,
        signedAt: new Date(baseMs - 168 * HOUR_MS).toISOString(),
        returnable: true,
        snapshotAt: new Date(baseMs).toISOString(),
        label: '168h exact',
      });
      srv.store.base.orderLines.set('OL-168H-PLUS1', {
        orderLineId: 'OL-168H-PLUS1',
        orderId: 'ORD-168H-OVER',
        buyerId: 'BUYER-1',
        amountFen: 5000,
        signedAt: new Date(baseMs - 168 * HOUR_MS - 1).toISOString(),
        returnable: true,
        snapshotAt: new Date(baseMs).toISOString(),
        label: '168h+1ms',
      });

      const buyer = await login(srv.baseUrl, 'BUYER-1');
      const ok = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A3-168-OK' },
        body: { orderLineId: 'OL-168H-EXACT', reasonCode: 'NO_LONGER_NEEDED' },
      });
      assert.equal(ok.status, 201);
      assert.equal(ok.data.status, 'WAIT_INSPECTION');

      const over = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A3-168-OVER' },
        body: { orderLineId: 'OL-168H-PLUS1', reasonCode: 'NO_LONGER_NEEDED' },
      });
      assert.equal(over.status, 201);
      assert.equal(over.data.status, 'REJECTED');
      assert.equal(over.data.eligibilityReasonCode, 'OUT_OF_WINDOW');

      // 14d-1ms stays WAIT_INSPECTION, 14d moves to REVIEW
      const admin = await login(srv.baseUrl, 'DEMO-ADMIN');
      await jsonReq(srv.baseUrl, '/v1/demo/control/clock/advance', {
        method: 'POST',
        token: admin.token,
        body: { ms: 14 * DAY_MS - 1 },
      });
      const sweepBefore = await jsonReq(srv.baseUrl, '/v1/demo/control/sweep-timeouts', {
        method: 'POST',
        token: admin.token,
      });
      assert.equal(sweepBefore.status, 200);
      const vBefore = await jsonReq(srv.baseUrl, `/v1/returns/${ok.data.returnId}`, { token: buyer.token });
      assert.equal(vBefore.data.status, 'WAIT_INSPECTION');

      await jsonReq(srv.baseUrl, '/v1/demo/control/clock/advance', {
        method: 'POST',
        token: admin.token,
        body: { ms: 1 },
      });
      await jsonReq(srv.baseUrl, '/v1/demo/control/sweep-timeouts', {
        method: 'POST',
        token: admin.token,
      });
      const vAfter = await jsonReq(srv.baseUrl, `/v1/returns/${ok.data.returnId}`, { token: buyer.token });
      assert.equal(vAfter.data.status, 'REVIEW');
    });
  });

  await test('A4. Payment scripts: lose-response, temp-unaccepted-3, late-confirmation + negative checks', async () => {
    await withServer({}, async (srv) => {
      const buyer = await login(srv.baseUrl, 'BUYER-1');
      const wh = await login(srv.baseUrl, 'WH-1');
      const recon = await login(srv.baseUrl, 'RECON-1');
      const admin = await login(srv.baseUrl, 'DEMO-ADMIN');

      // lose-response
      const c1 = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A4-LOSE' },
        body: { orderLineId: 'OL-DEMO-LOSE-RESP', reasonCode: 'QUALITY_ISSUE' },
      });
      const id1 = c1.data.returnId;
      await jsonReq(srv.baseUrl, '/v1/demo/control/provider/script', {
        method: 'POST',
        token: admin.token,
        body: { returnId: id1, preset: 'lose-response' },
      });
      const insp1 = await jsonReq(srv.baseUrl, `/v1/returns/${id1}/inspection`, {
        method: 'POST',
        token: wh.token,
        body: { eventId: 'A4-INSP-LOSE', result: 'PASS', version: c1.data.version },
      });
      assert.equal(insp1.data.status, 'REFUNDED');
      assert.equal(insp1.data.refundConfirmed, true);
      const t1 = await jsonReq(srv.baseUrl, `/v1/demo/control/trace/${id1}`, { token: admin.token });
      assert.equal(t1.data.calls.refund, 1);
      assert.ok(t1.data.calls.lookup >= 1, `expected lookup >= 1 got ${t1.data.calls.lookup}`);
      assert.equal(t1.data.successCount, 1);

      // temp-unaccepted-3
      const c2 = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A4-TEMP3' },
        body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'QUALITY_ISSUE' },
      });
      const id2 = c2.data.returnId;
      await jsonReq(srv.baseUrl, '/v1/demo/control/provider/script', {
        method: 'POST',
        token: admin.token,
        body: { returnId: id2, preset: 'temp-unaccepted-3' },
      });
      const insp2 = await jsonReq(srv.baseUrl, `/v1/returns/${id2}/inspection`, {
        method: 'POST',
        token: wh.token,
        body: { eventId: 'A4-INSP-TEMP3', result: 'PASS', version: c2.data.version },
      });
      assert.equal(insp2.data.status, 'RECONCILE');
      const t2 = await jsonReq(srv.baseUrl, `/v1/demo/control/trace/${id2}`, { token: admin.token });
      assert.equal(t2.data.calls.refund, 3);

      // late-confirmation + negative checks
      const c3 = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A4-LATE' },
        body: { orderLineId: 'OL-DEMO-LATE-CONFIRM', reasonCode: 'QUALITY_ISSUE' },
      });
      const id3 = c3.data.returnId;
      await jsonReq(srv.baseUrl, '/v1/demo/control/provider/script', {
        method: 'POST',
        token: admin.token,
        body: { returnId: id3, preset: 'late-confirmation' },
      });
      const insp3 = await jsonReq(srv.baseUrl, `/v1/returns/${id3}/inspection`, {
        method: 'POST',
        token: wh.token,
        body: { eventId: 'A4-INSP-LATE', result: 'PASS', version: c3.data.version },
      });
      assert.equal(insp3.data.status, 'RECONCILE');

      const settled = await jsonReq(srv.baseUrl, '/v1/demo/control/provider/settle', {
        method: 'POST',
        token: admin.token,
        body: { returnId: id3, amountFen: 12900 },
      });
      assert.equal(settled.status, 200);
      const realRef = settled.data.entry.providerRef;

      // Negative 1: wrong amount
      const negAmt = await jsonReq(srv.baseUrl, `/v1/reconcile/${id3}/confirm`, {
        method: 'POST',
        token: recon.token,
        body: { providerRef: realRef, amountFen: 100, evidenceRef: 'EV-BAD-AMT' },
      });
      assert.equal(negAmt.data.status, 'RECONCILE');

      // Negative 2: wrong providerRef
      const negRef = await jsonReq(srv.baseUrl, `/v1/reconcile/${id3}/confirm`, {
        method: 'POST',
        token: recon.token,
        body: { providerRef: 'PR-WRONG-999', amountFen: 12900, evidenceRef: 'EV-BAD-REF' },
      });
      assert.equal(negRef.data.status, 'RECONCILE');

      // Negative 3: missing evidenceRef
      const negEv = await jsonReq(srv.baseUrl, `/v1/reconcile/${id3}/confirm`, {
        method: 'POST',
        token: recon.token,
        body: { providerRef: realRef, amountFen: 12900, evidenceRef: '' },
      });
      assert.equal(negEv.data.status, 'RECONCILE');

      // Positive confirm
      const okConfirm = await jsonReq(srv.baseUrl, `/v1/reconcile/${id3}/confirm`, {
        method: 'POST',
        token: recon.token,
        body: { providerRef: realRef, amountFen: 12900, evidenceRef: 'EV-RCPT-VALID-1' },
      });
      assert.equal(okConfirm.status, 200);
      assert.equal(okConfirm.data.status, 'REFUNDED');
      assert.equal(okConfirm.data.refundConfirmed, true);
    });
  });

  await test('A5. Idempotency & concurrency (20 parallel same key, conflict 409, duplicate line 409, stale version 409)', async () => {
    await withServer({}, async (srv) => {
      const buyer = await login(srv.baseUrl, 'BUYER-1');
      const wh = await login(srv.baseUrl, 'WH-1');

      const parallel = await Promise.all(
        Array.from({ length: 20 }, () =>
          jsonReq(srv.baseUrl, '/v1/returns', {
            method: 'POST',
            token: buyer.token,
            headers: { 'Idempotency-Key': 'A5-PAR-KEY' },
            body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'QUALITY_ISSUE' },
          })
        )
      );
      const ids = new Set(parallel.map((r) => r.data && r.data.returnId));
      assert.equal(parallel.every((r) => r.status === 201), true);
      assert.equal(ids.size, 1);
      const returnId = parallel[0].data.returnId;

      // Same key different params -> 409
      const diffParams = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A5-PAR-KEY' },
        body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'DAMAGED' },
      });
      assert.equal(diffParams.status, 409);

      // Same orderLine different key -> 409
      const diffKey = await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A5-OTHER-KEY' },
        body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'QUALITY_ISSUE' },
      });
      assert.equal(diffKey.status, 409);

      // Stale version inspection -> 409
      const stale = await jsonReq(srv.baseUrl, `/v1/returns/${returnId}/inspection`, {
        method: 'POST',
        token: wh.token,
        body: { eventId: 'A5-STALE-INSP', result: 'PASS', version: 1 },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.data.error.code, 'VERSION_CONFLICT');
    });
  });

  await test('A6. RBAC matrix & DEMO_CONTROLS=0', async () => {
    await withServer({}, async (srv) => {
      const b1 = await login(srv.baseUrl, 'BUYER-1');
      const b2 = await login(srv.baseUrl, 'BUYER-2');
      const wh = await login(srv.baseUrl, 'WH-1');
      const cs = await login(srv.baseUrl, 'CS-1');
      const recon = await login(srv.baseUrl, 'RECON-1');

      const seedWait = srv.aliases['SEED-WAIT'];
      assert.ok(seedWait);

      // No token -> 401
      assert.equal((await jsonReq(srv.baseUrl, '/v1/returns', { method: 'POST', body: {} })).status, 401);
      assert.equal((await jsonReq(srv.baseUrl, `/v1/returns/${seedWait}`)).status, 401);
      assert.equal((await jsonReq(srv.baseUrl, '/v1/inspections')).status, 401);
      assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/state')).status, 401);

      // WH-1 / CS-1 / RECON-1 calling GET /v1/returns/:id -> 403
      assert.equal((await jsonReq(srv.baseUrl, `/v1/returns/${seedWait}`, { token: wh.token })).status, 403);
      assert.equal((await jsonReq(srv.baseUrl, `/v1/returns/${seedWait}`, { token: cs.token })).status, 403);
      assert.equal((await jsonReq(srv.baseUrl, `/v1/returns/${seedWait}`, { token: recon.token })).status, 403);

      // Cross-buyer -> 404 with no leaked order details
      const cross = await jsonReq(srv.baseUrl, `/v1/returns/${seedWait}`, { token: b2.token });
      assert.equal(cross.status, 404);
      const crossText = JSON.stringify(cross.data || {});
      assert.ok(!crossText.includes('OL-SEED-WAIT') && !crossText.includes('12900'), 'cross-buyer leaked details');

      // Warehouse list omits amountFen / evidenceRef
      const whList = await jsonReq(srv.baseUrl, '/v1/inspections', { token: wh.token });
      assert.equal(whList.status, 200);
      assert.ok(whList.data.items.length >= 1);
      for (const it of whList.data.items) {
        assert.equal('amountFen' in it, false);
        assert.equal('evidenceRef' in it, false);
      }

      // Normal roles calling /v1/demo/control/* -> 403
      for (const sess of [b1, b2, wh, cs, recon]) {
        const ctrl = await jsonReq(srv.baseUrl, '/v1/demo/control/state', { token: sess.token });
        assert.equal(ctrl.status, 403, `${sess.account.userId} should get 403 on control`);
      }

      // Cross-role write forbidden
      assert.equal((await jsonReq(srv.baseUrl, '/v1/inspections', { token: cs.token })).status, 403);
      assert.equal((await jsonReq(srv.baseUrl, '/v1/exceptions', { token: wh.token })).status, 403);
      assert.equal((await jsonReq(srv.baseUrl, '/v1/reconcile', { token: cs.token })).status, 403);
    });

    // DEMO_CONTROLS=0 disables control routes while keeping login & business APIs working
    await withServer({ demoControls: false }, async (srv) => {
      const b1 = await login(srv.baseUrl, 'BUYER-1');
      const admin = await login(srv.baseUrl, 'DEMO-ADMIN');
      const ctrl = await jsonReq(srv.baseUrl, '/v1/demo/control/state', { token: admin.token });
      assert.equal(ctrl.status, 404);
      const lines = await jsonReq(srv.baseUrl, '/v1/order-lines', { token: b1.token });
      assert.equal(lines.status, 200);
      assert.ok(lines.data.items.length > 0);
    });
  });

  await test('A7. Multi-tab session token isolation', async () => {
    await withServer({}, async (srv) => {
      const s1 = await login(srv.baseUrl, 'BUYER-1');
      const s2 = await login(srv.baseUrl, 'WH-1');
      const del = await jsonReq(srv.baseUrl, '/v1/demo/session', { method: 'DELETE', token: s1.token });
      assert.equal(del.status, 200);
      const me1 = await jsonReq(srv.baseUrl, '/v1/demo/session', { token: s1.token });
      assert.equal(me1.status, 401);
      const me2 = await jsonReq(srv.baseUrl, '/v1/demo/session', { token: s2.token });
      assert.equal(me2.status, 200);
      assert.equal(me2.data.account.userId, 'WH-1');
    });
  });

  await test('A8. Scene reset restores clock and fresh order lines', async () => {
    await withServer({}, async (srv) => {
      const buyer = await login(srv.baseUrl, 'BUYER-1');
      const admin = await login(srv.baseUrl, 'DEMO-ADMIN');

      const beforeClock = (await jsonReq(srv.baseUrl, '/v1/demo/control/state', { token: admin.token })).data.nowIso;
      await jsonReq(srv.baseUrl, '/v1/demo/control/clock/advance', { method: 'POST', token: admin.token, body: { days: 10 } });
      await jsonReq(srv.baseUrl, '/v1/returns', {
        method: 'POST',
        token: buyer.token,
        headers: { 'Idempotency-Key': 'A8-KEY' },
        body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'QUALITY_ISSUE' },
      });

      const reset = await jsonReq(srv.baseUrl, '/v1/demo/control/reset', { method: 'POST', token: admin.token });
      assert.equal(reset.status, 200);
      const afterClock = (await jsonReq(srv.baseUrl, '/v1/demo/control/state', { token: admin.token })).data.nowIso;
      assert.equal(afterClock, beforeClock);

      const lines = await jsonReq(srv.baseUrl, '/v1/order-lines', { token: buyer.token });
      const demoLine = lines.data.items.find((l) => l.orderLineId === 'OL-DEMO-12900');
      assert.equal(demoLine.returnId, null);
    });
  });

  await test('A9. Optional persistence (RET_DATA_FILE): restart recovery after REFUNDED & RECONCILE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ret001-persist-'));
    const dataFile = join(dir, 'state.json');
    try {
      let paidId;
      let reconId;
      await withServer({ dataFile }, async (srv) => {
        paidId = srv.aliases['SEED-PAID'];
        reconId = srv.aliases['SEED-RECON'];
        assert.ok(paidId && reconId);
      });
      assert.ok(existsSync(dataFile));

      await withServer({ dataFile }, async (srv) => {
        const b1 = await login(srv.baseUrl, 'BUYER-1');
        const recon = await login(srv.baseUrl, 'RECON-1');
        const admin = await login(srv.baseUrl, 'DEMO-ADMIN');

        const vPaid = await jsonReq(srv.baseUrl, `/v1/returns/${paidId}`, { token: b1.token });
        assert.equal(vPaid.status, 200);
        assert.equal(vPaid.data.status, 'REFUNDED');
        assert.equal(vPaid.data.refundConfirmed, true);

        // Re-driving handleApproved after restart must NOT duplicate refund
        const beforeCalls = srv.provider.getCallsFor(paidId).refund;
        await srv.orchestrator.handleApproved(paidId);
        const afterCalls = srv.provider.getCallsFor(paidId).refund;
        assert.equal(afterCalls, beforeCalls);

        // RECONCILE survives restart
        const recItem = await jsonReq(srv.baseUrl, `/v1/reconcile/${reconId}`, { token: recon.token });
        assert.equal(recItem.status, 200);
        assert.equal(recItem.data.status, 'RECONCILE');

        // Control trace matches
        const trace = await jsonReq(srv.baseUrl, `/v1/demo/control/trace/${paidId}`, { token: admin.token });
        assert.equal(trace.data.successCount, 1);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('A10. Security, validation, concurrency & contract hardening checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ret001-harden-'));
    const dataFile = join(dir, 'state.json');
    try {
      await withServer({ dataFile }, async (srv) => {
        const b1 = await login(srv.baseUrl, 'BUYER-1');
        const wh = await login(srv.baseUrl, 'WH-1');
        const cs = await login(srv.baseUrl, 'CS-1');
        const recon = await login(srv.baseUrl, 'RECON-1');
        const admin = await login(srv.baseUrl, 'DEMO-ADMIN');

        // HEAD /health & X-Content-Type-Options: nosniff
        const headHealth = await fetch(`${srv.baseUrl}/health`, { method: 'HEAD' });
        assert.equal(headHealth.status, 200);
        assert.equal(headHealth.headers.get('x-content-type-options'), 'nosniff');
        const homeRes = await fetch(`${srv.baseUrl}/`);
        assert.equal(homeRes.status, 200);
        assert.equal(homeRes.headers.get('x-content-type-options'), 'nosniff');

        // Malformed Host header -> 400 INVALID_URL (no hang, no unhandledRejection)
        const badHostResp = await new Promise((resolveRaw, rejectRaw) => {
          const req = http.request({
            host: srv.host,
            port: srv.port,
            path: '/health',
            method: 'GET',
            headers: { Host: '[invalid', Connection: 'close' },
          }, (res) => {
            let raw = '';
            res.on('data', (c) => { raw += c; });
            res.on('end', () => resolveRaw({ status: res.statusCode, raw }));
          });
          req.on('error', rejectRaw);
          req.end();
        });
        assert.equal(badHostResp.status, 400);
        assert.equal(JSON.parse(badHostResp.raw).error.code, 'INVALID_URL');

        // Oversized >1MB body -> clean 413 PAYLOAD_TOO_LARGE
        const bigBody = JSON.stringify({ pad: 'x'.repeat(1100 * 1024) });
        const bigRes = await fetch(`${srv.baseUrl}/v1/returns`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${b1.token}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': 'A10-BIG',
          },
          body: bigBody,
        });
        assert.equal(bigRes.status, 413);
        const bigJson = await bigRes.json();
        assert.equal(bigJson.error.code, 'PAYLOAD_TOO_LARGE');

        // SEED-REVIEW inspection metadata sidecar exposed to CS, NOT Warehouse
        const reviewId = srv.aliases['SEED-REVIEW'];
        const paidId = srv.aliases['SEED-PAID'];
        const reconId = srv.aliases['SEED-RECON'];
        const excReview = await jsonReq(srv.baseUrl, `/v1/exceptions/${reviewId}`, { token: cs.token });
        assert.equal(excReview.status, 200);
        assert.equal(excReview.data.evidenceRef, 'evidence:seed-damage-photo');
        assert.equal(excReview.data.inspectionNote, '外包装破损且附件缺失，转客服复核');
        assert.equal((await jsonReq(srv.baseUrl, `/v1/exceptions/${paidId}`, { token: cs.token })).status, 404);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/exceptions?type=BOGUS', { token: cs.token })).status, 400);

        const whList = await jsonReq(srv.baseUrl, '/v1/inspections', { token: wh.token });
        assert.equal(JSON.stringify(whList.data).includes('seed-damage-photo'), false);
        const whDetail = await jsonReq(srv.baseUrl, `/v1/inspections/${reviewId}`, { token: wh.token });
        assert.equal(whDetail.status, 200);
        assert.equal('evidenceRef' in whDetail.data, false);
        assert.equal('inspectionNote' in whDetail.data, false);

        // Exhausted scripts absent from scriptedReturnIds; bad scripts rejected
        const ctrlState = await jsonReq(srv.baseUrl, '/v1/demo/control/state', { token: admin.token });
        assert.equal(ctrlState.data.scriptedReturnIds.includes(reconId), false);
        const badScript = await jsonReq(srv.baseUrl, '/v1/demo/control/provider/script', {
          method: 'POST',
          token: admin.token,
          body: { returnId: 'RET-999999', behaviors: [null, 'bad', { state: 'BOGUS' }] },
        });
        assert.equal(badScript.status, 400);
        assert.equal(badScript.data.error.code, 'INVALID_INPUT');

        // Confirm receipt rejects non-string/invalid types with 400 and trims whitespace
        const badEvType = await jsonReq(srv.baseUrl, `/v1/reconcile/${reconId}/confirm`, {
          method: 'POST',
          token: recon.token,
          body: { providerRef: 'PR-1', evidenceRef: 123, amountFen: 5600 },
        });
        assert.equal(badEvType.status, 400);
        const badRefType = await jsonReq(srv.baseUrl, `/v1/reconcile/${reconId}/confirm`, {
          method: 'POST',
          token: recon.token,
          body: { providerRef: {}, evidenceRef: 'EV-1', amountFen: 5600 },
        });
        assert.equal(badRefType.status, 400);

        // Invalid clock advance/reset -> 400 with zero mutation
        const clockBefore = (await jsonReq(srv.baseUrl, '/v1/demo/control/state', { token: admin.token })).data.nowIso;
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/clock/advance', {
          method: 'POST',
          token: admin.token,
          body: { ms: 1000, hours: 'bad' },
        })).status, 400);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/clock/advance', {
          method: 'POST',
          token: admin.token,
          body: { ms: -10 },
        })).status, 400);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/clock/reset', {
          method: 'POST',
          token: admin.token,
          body: { iso: '2026-12-19T00:00:00' },
        })).status, 400);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/clock/reset', {
          method: 'POST',
          token: admin.token,
          body: { iso: null },
        })).status, 400);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/state', { token: admin.token })).data.nowIso, clockBefore);

        // Invalid settle amountFen -> 400; already REFUNDED -> 409; valid settle + trimmed confirm -> 200 REFUNDED
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/provider/settle', {
          method: 'POST',
          token: admin.token,
          body: { returnId: reconId, amountFen: -100 },
        })).status, 400);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/provider/settle', {
          method: 'POST',
          token: admin.token,
          body: { returnId: reconId, amountFen: 12.5 },
        })).status, 400);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/provider/settle', {
          method: 'POST',
          token: admin.token,
          body: { returnId: reconId, amountFen: '5600' },
        })).status, 400);
        assert.equal((await jsonReq(srv.baseUrl, '/v1/demo/control/provider/settle', {
          method: 'POST',
          token: admin.token,
          body: { returnId: paidId },
        })).status, 409);

        const settledRecon = await jsonReq(srv.baseUrl, '/v1/demo/control/provider/settle', {
          method: 'POST',
          token: admin.token,
          body: { returnId: reconId, amountFen: 5600 },
        });
        assert.equal(settledRecon.status, 200);
        const trimmedConfirm = await jsonReq(srv.baseUrl, `/v1/reconcile/${reconId}/confirm`, {
          method: 'POST',
          token: recon.token,
          body: {
            providerRef: `  ${settledRecon.data.entry.providerRef}  `,
            evidenceRef: '  EV-TRIM-OK  ',
            amountFen: 5600,
          },
        });
        assert.equal(trimmedConfirm.status, 200);
        assert.equal(trimmedConfirm.data.status, 'REFUNDED');
        assert.equal(trimmedConfirm.data.refundConfirmed, true);

        // order-lines new contract fields & REJECTED view enrichment
        const rejectedCreate = await jsonReq(srv.baseUrl, '/v1/returns', {
          method: 'POST',
          token: b1.token,
          headers: { 'Idempotency-Key': 'A10-EXPIRED' },
          body: { orderLineId: 'OL-EDGE-EXPIRED', reasonCode: 'NO_LONGER_NEEDED' },
        });
        assert.equal(rejectedCreate.status, 201);
        assert.equal(rejectedCreate.data.status, 'REJECTED');
        const rejView = await jsonReq(srv.baseUrl, `/v1/returns/${rejectedCreate.data.returnId}`, { token: b1.token });
        assert.equal(rejView.status, 200);
        assert.equal(rejView.data.eligibilityReasonCode, 'OUT_OF_WINDOW');
        const lines = await jsonReq(srv.baseUrl, '/v1/order-lines', { token: b1.token });
        const paidLine = lines.data.items.find((l) => l.orderLineId === 'OL-SEED-PAID');
        const expLine = lines.data.items.find((l) => l.orderLineId === 'OL-EDGE-EXPIRED');
        assert.equal(paidLine.returnRefundConfirmed, true);
        assert.equal(expLine.returnRefundConfirmed, false);
        assert.equal(expLine.eligibilityReasonCode, 'OUT_OF_WINDOW');

        // Concurrent reset + create safety: snapshot matches live store cleanly
        await Promise.all([
          jsonReq(srv.baseUrl, '/v1/demo/control/reset', { method: 'POST', token: admin.token }),
          jsonReq(srv.baseUrl, '/v1/demo/control/reset', { method: 'POST', token: admin.token }),
          jsonReq(srv.baseUrl, '/v1/returns', {
            method: 'POST',
            token: b1.token,
            headers: { 'Idempotency-Key': 'A10-RACE-CREATE' },
            body: { orderLineId: 'OL-DEMO-12900', reasonCode: 'QUALITY_ISSUE' },
          }),
        ]);
        const snap = JSON.parse(readFileSync(dataFile, 'utf8'));
        assert.equal(snap.returns.length, srv.store.base.returnsById.size);
        assert.equal(Object.keys(snap.aliases).length, Object.keys(srv.aliases).length);
        assert.ok(snap.inspectionMeta && snap.inspectionMeta[srv.aliases['SEED-REVIEW']]);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ============================================================
// SECTION B: Real Browser Dual-Viewport & Multi-Tab Checks
// ============================================================
async function checkViewportLayout(page, label) {
  const report = await page.evaluate(`(() => {
    const scrollW = document.documentElement.scrollWidth;
    const innerW = window.innerWidth;
    const buttons = Array.from(document.querySelectorAll('button')).filter(el => {
      if (el.closest('details:not([open])')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    });
    const smallButtons = [];
    const occludedButtons = [];
    for (const btn of buttons) {
      const r = btn.getBoundingClientRect();
      if (r.height < 43.5) {
        smallButtons.push({ text: (btn.innerText || '').trim().slice(0, 30), height: Math.round(r.height * 10) / 10 });
      }
      // Check center hit-test only when inside viewport vertically
      if (r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== btn && !btn.contains(hit)) {
          occludedButtons.push({
            text: (btn.innerText || '').trim().slice(0, 30),
            rect: { t: Math.round(r.top), l: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height) },
            hitTag: hit.tagName,
            hitClass: hit.className || '',
            parentTag: btn.parentElement ? btn.parentElement.tagName : '',
            outer: (btn.outerHTML || '').slice(0, 120),
          });
        }
      }
    }
    return { scrollW, innerW, buttonCount: buttons.length, smallButtons, occludedButtons };
  })()`);

  assert.ok(report.scrollW <= report.innerW, `${label}: horizontal overflow scrollWidth=${report.scrollW} > innerWidth=${report.innerW}`);
  assert.equal(report.smallButtons.length, 0, `${label}: buttons < 44px: ${JSON.stringify(report.smallButtons)}`);
  assert.equal(report.occludedButtons.length, 0, `${label}: occluded buttons: ${JSON.stringify(report.occludedButtons)}`);
}

async function clickButtonByText(page, text) {
  const ok = await page.evaluate(`(() => {
    const target = ${JSON.stringify(text)};
    const btns = Array.from(document.querySelectorAll('button'));
    const btn = btns.find(b => (b.innerText || '').trim() === target && !b.disabled);
    if (!btn) return false;
    btn.scrollIntoView({ block: 'center' });
    btn.click();
    return true;
  })()`);
  assert.ok(ok, `button "${text}" not found or disabled`);
}

async function setInputValue(page, selector, value) {
  const ok = await page.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  assert.ok(ok, `input ${selector} not found`);
}

async function runBrowserSuite() {
  console.log('\n=== Section B: Real Browser Dual-Viewport & Multi-Tab Checks ===');
  const { executable } = findBrowserExecutable();
  const profileDir = mkdtempSync(join(tmpdir(), 'ret001-browser-'));
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const browser = await launchHeadlessBrowser({ executable, profileDir });

  try {
    // B1: Dual-tab live polling (BUYER-1 submits in Tab1, WH-1 passes in Tab2 -> Tab1 auto-polls to REFUNDED)
    await test('B1. Multi-tab live polling (1440x1000) & logout isolation + duplicate click', async () => {
      await withServer({}, async (srv) => {
        // Use two separate browser contexts via two targets? Note CDP Target.createTarget shares cookies,
        // NOT sessionStorage — perfect for testing Bearer sessionStorage isolation against real Chrome/Edge tabs!
        const page1 = await browser.withPage({ url: srv.baseUrl, width: 1440, height: 1000, initialSelector: '[data-account-id="BUYER-1"]' }, async (p1) => {
          await p1.evaluate(`document.querySelector('[data-account-id="BUYER-1"]').click()`);
          await p1.waitFor(`document.body.innerText.includes('买家 · BUYER-1')`);
          await p1.waitFor(`document.querySelector('select option[value="OL-DEMO-12900"]') !== null`);

          // Select OL-DEMO-12900 and test duplicate click sends only 1 POST /v1/returns
          await p1.evaluate(`(() => {
            const sel = document.querySelector('select');
            const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
            setter.call(sel, 'OL-DEMO-12900');
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          })()`);
          await p1.evaluate(`(() => {
            const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === '提交申请');
            btn.click();
            btn.click();
          })()`);
          await p1.waitFor(`document.body.innerText.includes('退货单 RET-')`);
          const returnId = await p1.evaluate(`(() => {
            const m = document.body.innerText.match(/退货单\\s+(RET-\\d+)/);
            return m ? m[1] : null;
          })()`);
          assert.ok(returnId, 'expected returnId on progress page');

          const createCalls = p1.getTelemetry().requests.filter((r) => r.method === 'POST' && r.pathname === '/v1/returns');
          assert.equal(createCalls.length, 1, `expected 1 POST /v1/returns, got ${createCalls.length}`);

          // Open Tab 2 as WH-1 and submit PASS
          await browser.withPage({ url: srv.baseUrl, width: 1440, height: 1000, initialSelector: '[data-account-id="WH-1"]' }, async (p2) => {
            await p2.evaluate(`document.querySelector('[data-account-id="WH-1"]').click()`);
            await p2.waitFor(`document.body.innerText.includes('仓库 · WH-1')`);
            await p2.waitFor(`document.body.innerText.includes(${JSON.stringify(returnId)})`);

            // Click 查看详情 for that returnId
            await p2.evaluate(`(() => {
              const items = Array.from(document.querySelectorAll('li'));
              const li = items.find(el => el.innerText.includes(${JSON.stringify(returnId)}));
              if (!li) throw new Error('li not found');
              const btn = Array.from(li.querySelectorAll('button')).find(b => b.innerText.trim() === '查看详情');
              btn.click();
            })()`);
            await p2.waitFor(`document.body.innerText.includes('提交验货结果')`);
            await clickButtonByText(p2, '提交验货结果');
            await p2.waitFor(`document.body.innerText.includes('退款已完成') || document.body.innerText.includes('验货结果已提交')`);
            assert.equal(p2.getTelemetry().pageErrors.length, 0);
          });

          // Back in Tab 1: MUST auto-poll and update WITHOUT manual refresh!
          await p1.waitFor(`document.body.innerText.includes('渠道已确认退款')`, 10000);
          await checkViewportLayout(p1, 'buyer-1440');
          await p1.captureScreenshot(join(SCREENSHOT_DIR, 'buyer-1440.png'), { fullPage: true });

          // Logout in Tab 1 must NOT inherit WH-1 cookie identity and must clear ?returnId=
          await p1.evaluate(`document.querySelector('[data-testid="logout-btn"]').click()`);
          await p1.waitFor(`document.body.innerText.includes('未登录')`);
          await p1.sleep(300);
          const badge = await p1.evaluate(`document.querySelector('[data-testid="role-badge"]').innerText`);
          assert.ok(badge.includes('未登录'), `expected 未登录 after logout, got ${badge}`);
          const afterLogoutSearch = await p1.evaluate(`window.location.search`);
          assert.ok(!afterLogoutSearch.includes('returnId='), `expected ?returnId= cleared after logout, got ${afterLogoutSearch}`);

          // Cross-buyer isolation in UI: BUYER-2 cannot view BUYER-1's returnId
          await p1.evaluate(`document.querySelector('[data-account-id="BUYER-2"]').click()`);
          await p1.waitFor(`document.body.innerText.includes('买家 · BUYER-2')`);
          await setInputValue(p1, 'input[aria-label="退货单号直达"]', returnId);
          await clickButtonByText(p1, '查看单号');
          await p1.waitFor(`document.body.innerText.includes('未找到该退货单或无权访问') || document.body.innerText.includes('404') || document.body.innerText.includes('不存在') || document.body.innerText.includes('NOT_FOUND')`, 6000);
          const buyer2Body = await p1.evaluate(`document.body.innerText`);
          assert.ok(!buyer2Body.includes('渠道已确认退款'), 'BUYER-2 must not see BUYER-1 refund confirmation');
          assert.ok(!buyer2Body.includes('退款金额：'), 'BUYER-2 must not see BUYER-1 return amount details');
          assert.ok(!buyer2Body.includes('OL-DEMO-12900'), 'BUYER-2 must not see BUYER-1 order line');

          assert.equal(p1.getTelemetry().pageErrors.length, 0, `page1 errors: ${p1.getTelemetry().pageErrors.join('; ')}`);
          return returnId;
        });
        assert.ok(page1);
      });
    });

    // B2: 390x844 mobile viewport check on Buyer Progress Page + CS review + ReconcilerPanel
    await test('B2. Mobile 390x844 layout & hit-test (buyer-390.png)', async () => {
      await withServer({}, async (srv) => {
        const paidId = srv.aliases['SEED-PAID'];
        await browser.withPage({ url: `${srv.baseUrl}/?returnId=${paidId}`, width: 390, height: 844, initialSelector: '[data-account-id="BUYER-1"]' }, async (p) => {
          await p.evaluate(`document.querySelector('[data-account-id="BUYER-1"]').click()`);
          await p.waitFor(`document.body.innerText.includes('渠道已确认退款')`);
          await checkViewportLayout(p, 'buyer-390');
          await p.captureScreenshot(join(SCREENSHOT_DIR, 'buyer-390.png'), { fullPage: true });
          assert.equal(p.getTelemetry().pageErrors.length, 0);
        });
      });
    });

    await test('B3. CS-1 review UI (cs-1440.png) & stale version 409 conflict prompt', async () => {
      await withServer({}, async (srv) => {
        const reviewId = srv.aliases['SEED-REVIEW'];
        await browser.withPage({ url: srv.baseUrl, width: 1440, height: 1000, initialSelector: '[data-account-id="CS-1"]' }, async (p) => {
          await p.evaluate(`document.querySelector('[data-account-id="CS-1"]').click()`);
          await p.waitFor(`document.body.innerText.includes('客服 · CS-1')`);
          await p.waitFor(`document.body.innerText.includes(${JSON.stringify(reviewId)})`);
          await p.evaluate(`(() => {
            const items = Array.from(document.querySelectorAll('li'));
            const li = items.find(el => el.innerText.includes(${JSON.stringify(reviewId)}));
            Array.from(li.querySelectorAll('button')).find(b => b.innerText.trim() === '查看详情').click();
          })()`);
          await p.waitFor(`document.querySelector('textarea') !== null`);
          await checkViewportLayout(p, 'cs-1440');
          await p.captureScreenshot(join(SCREENSHOT_DIR, 'cs-1440.png'), { fullPage: true });

          // Mutate version behind the scenes to trigger 409 VERSION_CONFLICT
          const csApi = await login(srv.baseUrl, 'CS-1');
          const current = await jsonReq(srv.baseUrl, `/v1/exceptions/${reviewId}`, { token: csApi.token });
          await jsonReq(srv.baseUrl, `/v1/returns/${reviewId}/decision`, {
            method: 'POST',
            token: csApi.token,
            body: { eventId: 'BG-CONFLICT-1', decision: 'REJECT', reason: '并发已拒绝', version: current.data.version },
          });

          await setInputValue(p, 'textarea', '尝试过期版本批准');
          await clickButtonByText(p, '批准');
          await p.waitFor(`document.body.innerText.includes('版本过期') || document.body.innerText.includes('已被其他人处理')`);
          assert.equal(p.getTelemetry().pageErrors.length, 0);
        });
      });
    });

    await test('B4. RECON-1 UI (reconciler-1440.png) late-confirmation confirm flow', async () => {
      await withServer({}, async (srv) => {
        const b1 = await login(srv.baseUrl, 'BUYER-1');
        const wh = await login(srv.baseUrl, 'WH-1');
        const admin = await login(srv.baseUrl, 'DEMO-ADMIN');

        const c = await jsonReq(srv.baseUrl, '/v1/returns', {
          method: 'POST',
          token: b1.token,
          headers: { 'Idempotency-Key': 'B4-LATE' },
          body: { orderLineId: 'OL-DEMO-LATE-CONFIRM', reasonCode: 'QUALITY_ISSUE' },
        });
        const lateId = c.data.returnId;
        await jsonReq(srv.baseUrl, '/v1/demo/control/provider/script', {
          method: 'POST',
          token: admin.token,
          body: { returnId: lateId, preset: 'late-confirmation' },
        });
        await jsonReq(srv.baseUrl, `/v1/returns/${lateId}/inspection`, {
          method: 'POST',
          token: wh.token,
          body: { eventId: 'B4-INSP', result: 'PASS', version: c.data.version },
        });
        const settled = await jsonReq(srv.baseUrl, '/v1/demo/control/provider/settle', {
          method: 'POST',
          token: admin.token,
          body: { returnId: lateId, amountFen: 12900 },
        });
        const realRef = settled.data.entry.providerRef;

        await browser.withPage({ url: `${srv.baseUrl}/?returnId=${lateId}`, width: 1440, height: 1000, initialSelector: '[data-account-id="RECON-1"]' }, async (p) => {
          await p.evaluate(`document.querySelector('[data-account-id="RECON-1"]').click()`);
          await p.waitFor(`document.body.innerText.includes('退款对账工作台')`);
          await p.waitFor(`document.body.innerText.includes(${JSON.stringify(lateId)})`);
          await checkViewportLayout(p, 'reconciler-1440');
          await p.captureScreenshot(join(SCREENSHOT_DIR, 'reconciler-1440.png'), { fullPage: true });

          // Fill valid receipt and confirm
          await setInputValue(p, 'input[placeholder="例如 PRV-..."]', realRef);
          await setInputValue(p, 'section[aria-label="渠道回执核实表单"] input[inputmode="numeric"]', '12900');
          await setInputValue(p, 'input[placeholder="例如 EV-RCPT-..."]', 'EV-UI-RCPT-1');
          await clickButtonByText(p, '核实渠道回执');
          await p.waitFor(`document.body.innerText.includes('对账核实通过')`);
          assert.equal(p.getTelemetry().pageErrors.length, 0);
        });
      });
    });

    // B5: Mobile 390x844 check on ReconcilerPanel
    await test('B5. Mobile 390x844 ReconcilerPanel & CS-1 overflow check', async () => {
      await withServer({}, async (srv) => {
        await browser.withPage({ url: srv.baseUrl, width: 390, height: 844, initialSelector: '[data-account-id="RECON-1"]' }, async (p) => {
          await p.evaluate(`document.querySelector('[data-account-id="RECON-1"]').click()`);
          await p.waitFor(`document.body.innerText.includes('退款对账工作台')`);
          await checkViewportLayout(p, 'reconciler-390');
          assert.equal(p.getTelemetry().pageErrors.length, 0);
        });
        await browser.withPage({ url: srv.baseUrl, width: 390, height: 844, initialSelector: '[data-account-id="CS-1"]' }, async (p) => {
          await p.evaluate(`document.querySelector('[data-account-id="CS-1"]').click()`);
          await p.waitFor(`document.body.innerText.includes('客服 · CS-1')`);
          await checkViewportLayout(p, 'cs-390');
          assert.equal(p.getTelemetry().pageErrors.length, 0);
        });
      });
    });
  } finally {
    await browser.close();
    try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore busy lock */ }
  }
}

async function main() {
  await runHttpSuite();
  await runBrowserSuite();

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n=== Summary: ${passed}/${results.length} passed, ${failed} failed ===`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
