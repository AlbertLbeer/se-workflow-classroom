'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SNAPSHOT_SCHEMA_VERSION = 1;

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function serializeState({ store, provider, clock, aliases, workerConfig, inspectionMeta }) {
  const base = store.base;

  const orderLines = Array.from(base.orderLines.values()).map(cloneJson);
  const returns = Array.from(base.returnsById.values()).map(cloneJson);
  const idempotency = Array.from(base.idempotency.values()).map(cloneJson);
  const events = base.events.map(cloneJson);

  const audits = {};
  for (const [returnId, list] of store.audits.entries()) {
    audits[returnId] = list.map(cloneJson);
  }

  const auditEventIds = {};
  for (const [returnId, indexMap] of store.auditEventIds.entries()) {
    auditEventIds[returnId] = Array.from(indexMap.entries()).map(([eventId, meta]) => [eventId, cloneJson(meta)]);
  }

  const conflicts = Array.from(store.conflicts.entries()).map(([key, value]) => [key, cloneJson(value)]);
  const refunds = Array.from(store.refunds.values()).map(cloneJson);

  const serializedMeta = {};
  if (inspectionMeta instanceof Map) {
    for (const [returnId, meta] of inspectionMeta.entries()) {
      if (meta && typeof meta === 'object') {
        serializedMeta[returnId] = {
          evidenceRef: typeof meta.evidenceRef === 'string' ? meta.evidenceRef : null,
          inspectionNote: typeof meta.inspectionNote === 'string' ? meta.inspectionNote : null,
        };
      }
    }
  } else if (inspectionMeta && typeof inspectionMeta === 'object') {
    for (const [returnId, meta] of Object.entries(inspectionMeta)) {
      if (meta && typeof meta === 'object') {
        serializedMeta[returnId] = {
          evidenceRef: typeof meta.evidenceRef === 'string' ? meta.evidenceRef : null,
          inspectionNote: typeof meta.inspectionNote === 'string' ? meta.inspectionNote : null,
        };
      }
    }
  }

  return {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    clock: clock.snapshot(),
    seq: base._seq,
    orderLines,
    returns,
    idempotency,
    events,
    audits,
    auditEventIds,
    conflicts,
    refunds,
    provider: provider.snapshot(),
    aliases: cloneJson(aliases || {}),
    inspectionMeta: serializedMeta,
    workerConfig: cloneJson(workerConfig || { autoEligibility: true, autoRefund: true }),
  };
}

/**
 * Restore state into fresh store/provider/clock instances while rebuilding all
 * cross-referenced indices so `returnsById` and `returnsByLine` point to the
 * exact same object references and `auditEventIds` stays a nested Map.
 */
function restoreState(snapshot, { store, provider, clock }) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Invalid snapshot data');
  }
  const base = store.base;

  base.orderLines = new Map();
  for (const line of snapshot.orderLines || []) {
    if (line && line.orderLineId) {
      base.orderLines.set(line.orderLineId, cloneJson(line));
    }
  }

  base.returnsById = new Map();
  base.returnsByLine = new Map();
  for (const rec of snapshot.returns || []) {
    if (!rec || !rec.returnId) continue;
    const sharedObj = cloneJson(rec);
    base.returnsById.set(sharedObj.returnId, sharedObj);
    if (sharedObj.orderLineId) {
      base.returnsByLine.set(sharedObj.orderLineId, sharedObj);
    }
  }

  base.idempotency = new Map();
  for (const idem of snapshot.idempotency || []) {
    if (idem && idem.scopeKey) {
      base.idempotency.set(idem.scopeKey, cloneJson(idem));
    }
  }

  base.events = Array.isArray(snapshot.events) ? snapshot.events.map(cloneJson) : [];
  let maxReturnNum = 0;
  for (const returnId of base.returnsById.keys()) {
    const m = /^RET-(\d+)$/.exec(returnId);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isSafeInteger(n) && n > maxReturnNum) maxReturnNum = n;
    }
  }
  const snapSeq = Number.isInteger(snapshot.seq) && snapshot.seq >= 0 ? snapshot.seq : 0;
  base._seq = Math.max(snapSeq, maxReturnNum, base.returnsById.size);
  base._locks = new Map();

  store.audits = new Map();
  if (snapshot.audits && typeof snapshot.audits === 'object') {
    for (const [returnId, list] of Object.entries(snapshot.audits)) {
      if (Array.isArray(list)) store.audits.set(returnId, list.map(cloneJson));
    }
  }

  store.auditEventIds = new Map();
  if (snapshot.auditEventIds && typeof snapshot.auditEventIds === 'object') {
    for (const [returnId, entries] of Object.entries(snapshot.auditEventIds)) {
      const innerMap = new Map();
      if (Array.isArray(entries)) {
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length >= 2) {
            innerMap.set(pair[0], cloneJson(pair[1]));
          }
        }
      }
      store.auditEventIds.set(returnId, innerMap);
    }
  }

  store.conflicts = new Map();
  if (Array.isArray(snapshot.conflicts)) {
    for (const pair of snapshot.conflicts) {
      if (Array.isArray(pair) && pair.length >= 2) {
        store.conflicts.set(pair[0], cloneJson(pair[1]));
      }
    }
  }

  store.refunds = new Map();
  for (const refund of snapshot.refunds || []) {
    if (refund && refund.returnId) {
      store.refunds.set(refund.returnId, cloneJson(refund));
    }
  }

  if (snapshot.clock) clock.restore(snapshot.clock);
  if (snapshot.provider) provider.restore(snapshot.provider);

  const inspectionMeta = {};
  if (snapshot.inspectionMeta && typeof snapshot.inspectionMeta === 'object') {
    for (const [returnId, meta] of Object.entries(snapshot.inspectionMeta)) {
      if (meta && typeof meta === 'object') {
        inspectionMeta[returnId] = {
          evidenceRef: typeof meta.evidenceRef === 'string' ? meta.evidenceRef : null,
          inspectionNote: typeof meta.inspectionNote === 'string' ? meta.inspectionNote : null,
        };
      }
    }
  }

  return {
    aliases: cloneJson(snapshot.aliases || {}),
    inspectionMeta,
    workerConfig: cloneJson(snapshot.workerConfig || { autoEligibility: true, autoRefund: true }),
  };
}

function loadSnapshot(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return null;
  return JSON.parse(raw);
}

function saveSnapshotAtomic(filePath, snapshot) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

module.exports = {
  SNAPSHOT_SCHEMA_VERSION,
  serializeState,
  restoreState,
  loadSnapshot,
  saveSnapshotAtomic,
};
