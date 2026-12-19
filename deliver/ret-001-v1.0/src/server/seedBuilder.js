'use strict';

const path = require('node:path');
const returnAppSvc = require(path.join(__dirname, '..', 'application', 'returnApplicationService.js'));
const { processEligibilityEvents } = require(path.join(__dirname, '..', 'application', 'eligibilityCheckConsumer.js'));
const inspectionSvc = require(path.join(__dirname, '..', 'application', 'inspectionDecisionService.js'));
const { ProviderRefundState } = require(path.join(__dirname, '..', 'contracts', 'returnDomainContract.js'));

const HOUR_MS = 60 * 60 * 1000;

function hoursAgoIso(baseMs, hours) {
  return new Date(baseMs - hours * HOUR_MS).toISOString();
}

/**
 * Build initial order line definitions anchored to `baseMs`.
 * Deliberately omits `policyVersion` on order lines so CR-01 policy upgrades can
 * apply to newly submitted returns against older order lines.
 */
function buildSeedOrderLines(baseMs) {
  const snapshotAt = new Date(baseMs).toISOString();
  const makeLine = (orderLineId, orderId, buyerId, amountFen, signedAt, returnable, label) => ({
    orderLineId,
    orderId,
    buyerId,
    amountFen,
    signedAt,
    returnable,
    snapshotAt,
    label,
  });

  return [
    // Lines consumed by the 4 seeded returns below
    makeLine('OL-SEED-WAIT', 'ORD-SEED-001', 'BUYER-1', 12900, hoursAgoIso(baseMs, 24), true, '种子待验货商品'),
    makeLine('OL-SEED-PAID', 'ORD-SEED-002', 'BUYER-1', 12900, hoursAgoIso(baseMs, 24), true, '种子已退款商品'),
    makeLine('OL-SEED-REVIEW', 'ORD-SEED-003', 'BUYER-1', 12900, hoursAgoIso(baseMs, 24), true, '种子待复核商品'),
    makeLine('OL-SEED-RECON', 'ORD-SEED-004', 'BUYER-1', 5600, hoursAgoIso(baseMs, 24), true, '种子待对账商品'),

    // Open lines available for interactive demos & verification
    makeLine('OL-DEMO-12900', 'ORD-DEMO-001', 'BUYER-1', 12900, hoursAgoIso(baseMs, 24), true, '演示订单 · 正常退款 ¥129.00'),
    makeLine('OL-DEMO-TIMEOUT', 'ORD-DEMO-002', 'BUYER-1', 12900, hoursAgoIso(baseMs, 24), true, '演示订单 · 超时转人工 ¥129.00'),
    makeLine('OL-DEMO-LOSE-RESP', 'ORD-DEMO-003', 'BUYER-1', 12900, hoursAgoIso(baseMs, 24), true, '演示订单 · 丢响应恢复 ¥129.00'),
    makeLine('OL-DEMO-LATE-CONFIRM', 'ORD-DEMO-004', 'BUYER-1', 12900, hoursAgoIso(baseMs, 24), true, '演示订单 · 迟到确认对账 ¥129.00'),
    makeLine('OL-BUYER2-001', 'ORD-B2-001', 'BUYER-2', 8800, hoursAgoIso(baseMs, 24), true, '买家2订单 · 隔离测试 ¥88.00'),
    makeLine('OL-EDGE-EXPIRED', 'ORD-EDGE-001', 'BUYER-1', 9900, hoursAgoIso(baseMs, 169), true, '边界订单 · 已签收169小时（超窗）'),
    makeLine('OL-EDGE-UNSIGNED', 'ORD-EDGE-002', 'BUYER-1', 9900, null, true, '边界订单 · 未签收'),
    makeLine('OL-EDGE-NORETURN', 'ORD-EDGE-003', 'BUYER-1', 9900, hoursAgoIso(baseMs, 24), false, '边界订单 · 不可退商品'),
  ];
}

/**
 * Populate the store with realistic seeded returns by running the REAL
 * application services (never hand-crafting status records).
 */
async function buildSeeds({ store, provider, orchestrator, clock }) {
  const buyer1 = { userId: 'BUYER-1', roles: ['BUYER'] };
  const wh1 = { userId: 'WH-1', roles: ['WAREHOUSE'] };
  const aliases = {};
  const inspectionMeta = {};

  async function applyAndCheck(alias, orderLineId, reasonCode, idemKey) {
    const created = await returnAppSvc.createReturn({
      identity: buyer1,
      headers: { 'Idempotency-Key': idemKey },
      body: { orderLineId, reasonCode },
      store: store.base,
      clock,
    });
    const returnId = created.body.returnId;
    await processEligibilityEvents({ store, clock });
    aliases[alias] = returnId;
    return returnId;
  }

  // 1) SEED-WAIT: CHECKING -> WAIT_INSPECTION (v2)
  await applyAndCheck('SEED-WAIT', 'OL-SEED-WAIT', 'NO_LONGER_NEEDED', 'SEED-KEY-WAIT');

  // 2) SEED-PAID: CHECKING -> WAIT_INSPECTION -> APPROVED -> REFUNDING -> REFUNDED (v5)
  const paidId = await applyAndCheck('SEED-PAID', 'OL-SEED-PAID', 'QUALITY_ISSUE', 'SEED-KEY-PAID');
  const paidRec = await store.getReturnById(paidId);
  await inspectionSvc.recordInspection({
    identity: wh1,
    returnId: paidId,
    body: {
      eventId: `SEED-INSP-PASS-${paidId}`,
      result: 'PASS',
      version: paidRec.version,
      occurredAt: clock.iso(),
    },
    store,
    clock,
  });
  await orchestrator.handleApproved(paidId);

  // 3) SEED-REVIEW: CHECKING -> WAIT_INSPECTION -> REVIEW (v3)
  const reviewId = await applyAndCheck('SEED-REVIEW', 'OL-SEED-REVIEW', 'DAMAGED', 'SEED-KEY-REVIEW');
  const reviewRec = await store.getReturnById(reviewId);
  const reviewEvidenceRef = 'evidence:seed-damage-photo';
  const reviewNote = '外包装破损且附件缺失，转客服复核';
  await inspectionSvc.recordInspection({
    identity: wh1,
    returnId: reviewId,
    body: {
      eventId: `SEED-INSP-FAIL-${reviewId}`,
      result: 'FAIL',
      version: reviewRec.version,
      occurredAt: clock.iso(),
      evidenceRef: reviewEvidenceRef,
      note: reviewNote,
    },
    store,
    clock,
  });
  inspectionMeta[reviewId] = {
    evidenceRef: reviewEvidenceRef,
    inspectionNote: reviewNote,
  };

  // 4) SEED-RECON: CHECKING -> WAIT_INSPECTION -> APPROVED -> REFUNDING -> RECONCILE (v5)
  const reconId = await applyAndCheck('SEED-RECON', 'OL-SEED-RECON', 'WRONG_ITEM', 'SEED-KEY-RECON');
  provider.setScript(reconId, [
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
    { state: ProviderRefundState.TEMP_UNACCEPTED },
  ]);
  const reconRec = await store.getReturnById(reconId);
  await inspectionSvc.recordInspection({
    identity: wh1,
    returnId: reconId,
    body: {
      eventId: `SEED-INSP-PASS-${reconId}`,
      result: 'PASS',
      version: reconRec.version,
      occurredAt: clock.iso(),
    },
    store,
    clock,
  });
  await orchestrator.handleApproved(reconId);

  return { aliases, inspectionMeta };
}

module.exports = {
  buildSeedOrderLines,
  buildSeeds,
};
