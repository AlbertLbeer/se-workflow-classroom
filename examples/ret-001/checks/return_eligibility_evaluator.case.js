/*
 * TC2 / T9 单元测试：退货资格纯函数边界验证（目标 T3 / return_eligibility_evaluator）
 * 覆盖：R2、AC-03（第 168 小时整允许，多 1ms 拒绝）、AC-04（未签收 / 不可退返回明确原因且不生成退款指令）
 * 隔离：不依赖外部服务，不访问时钟，直接 import T3 与 T1 契约常量。
 * 运行：node --test checks/return_eligibility_evaluator.case.js
 */

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluate,
  solidifyEligibilityResult,
  mayEnterWarehouseFlow,
  mayCreateRefundInstruction,
  suggestedNextStatus,
  ELIGIBILITY_POLICY_VERSION,
  INVALID_ARGUMENT,
} = require('../src/return_eligibility_evaluator');

const { EligibilityReasonCode, ReturnStatus } = require('../src/contracts/returnDomainContract');

const SIGNED_AT = '2025-01-01T00:00:00.000Z';
const EXACT_168H = '2025-01-08T00:00:00.000Z'; // 签收后恰好 168 小时整
const OVER_1MS = '2025-01-08T00:00:00.001Z'; // 多 1 毫秒

function makeSnapshot(overrides) {
  return Object.assign(
    {
      orderLineId: 'OL-1',
      orderId: 'O-1',
      buyerId: 'B-1',
      amountFen: 12900,
      signedAt: SIGNED_AT,
      returnable: true,
      snapshotAt: SIGNED_AT,
    },
    overrides || {},
  );
}

function frozenCopy(obj) {
  return JSON.stringify(obj);
}

/* ---------------- AC-03：168 小时边界 ---------------- */

test('AC-03 签收后第 168 小时整允许申请', () => {
  const snapshot = makeSnapshot();
  const res = evaluate(snapshot, EXACT_168H);

  assert.equal(res.eligible, true);
  assert.equal(res.reasonCode, EligibilityReasonCode.ELIGIBLE);
  assert.equal(res.policyVersion, ELIGIBILITY_POLICY_VERSION);
});

test('AC-03 签收后多 1 毫秒拒绝，原因明确为超期', () => {
  const snapshot = makeSnapshot();
  const res = evaluate(snapshot, OVER_1MS);

  assert.equal(res.eligible, false);
  assert.equal(res.reasonCode, EligibilityReasonCode.OUT_OF_WINDOW);
  assert.equal(res.policyVersion, ELIGIBILITY_POLICY_VERSION);
});

/* ---------------- AC-04：未签收 / 不可退 ---------------- */

test('AC-04 未签收订单返回 NOT_SIGNED 且不可进入流程', () => {
  const snapshot = makeSnapshot({ signedAt: null });
  const res = evaluate(snapshot, EXACT_168H);

  assert.equal(res.eligible, false);
  assert.equal(res.reasonCode, EligibilityReasonCode.NOT_SIGNED);
  assert.equal(res.policyVersion, ELIGIBILITY_POLICY_VERSION);

  assert.equal(mayEnterWarehouseFlow(res), false);
  assert.equal(mayCreateRefundInstruction(res), false);
});

test('AC-04 不可退商品返回 PRODUCT_NOT_RETURNABLE 且不可进入流程', () => {
  const snapshot = makeSnapshot({ returnable: false });
  const res = evaluate(snapshot, EXACT_168H);

  assert.equal(res.eligible, false);
  assert.equal(res.reasonCode, EligibilityReasonCode.PRODUCT_NOT_RETURNABLE);
  assert.equal(res.policyVersion, ELIGIBILITY_POLICY_VERSION);

  assert.equal(mayEnterWarehouseFlow(res), false);
  assert.equal(mayCreateRefundInstruction(res), false);
});

test('AC-04 未签收且不可退时优先返回 NOT_SIGNED（固化优先级）', () => {
  const snapshot = makeSnapshot({ signedAt: null, returnable: false });
  const res = evaluate(snapshot, EXACT_168H);

  assert.equal(res.eligible, false);
  assert.equal(res.reasonCode, EligibilityReasonCode.NOT_SIGNED);
});

test('缺 orderLineId 返回 ORDER_LINE_NOT_FOUND，不混同为不可退', () => {
  const snapshot = makeSnapshot({ orderLineId: undefined });
  const res = evaluate(snapshot, EXACT_168H);

  assert.equal(res.eligible, false);
  assert.equal(res.reasonCode, EligibilityReasonCode.ORDER_LINE_NOT_FOUND);
  assert.equal(mayCreateRefundInstruction(res), false);
});

/* ---------------- 窗口内其它边界 ---------------- */

test('签收瞬间（0ms）允许申请', () => {
  const res = evaluate(makeSnapshot(), SIGNED_AT);
  assert.equal(res.eligible, true);
  assert.equal(res.reasonCode, EligibilityReasonCode.ELIGIBLE);
});

test('申请早于签收（负差值）拒绝为 OUT_OF_WINDOW', () => {
  const before = '2024-12-31T23:59:59.999Z';
  const res = evaluate(makeSnapshot(), before);

  assert.equal(res.eligible, false);
  assert.equal(res.reasonCode, EligibilityReasonCode.OUT_OF_WINDOW);
});

test('第 168 小时前后各 1ms 成对边界：-1ms 允许，+1ms 拒绝', () => {
  const snapshot = makeSnapshot();
  const lastAllowed = '2025-01-07T23:59:59.999Z'; // 167h59m59.999s
  const firstRejected = OVER_1MS;

  assert.equal(evaluate(snapshot, lastAllowed).eligible, true);
  assert.equal(evaluate(snapshot, firstRejected).eligible, false);
  assert.equal(evaluate(snapshot, firstRejected).reasonCode, EligibilityReasonCode.OUT_OF_WINDOW);
});

/* ---------------- 纯函数与异常输入 ---------------- */

test('非法时间戳抛 INVALID_ARGUMENT，不以业务原因掩盖调用方错误', () => {
  const snapshot = makeSnapshot();
  for (const badTime of ['2025-01-08', '2025-01-08T00:00:00Z', 'not-a-time', null, undefined]) {
    assert.throws(() => evaluate(snapshot, badTime), (err) => err && err.code === INVALID_ARGUMENT);
  }
});

test('快照结构错误（缺少 buyerId / returnable 非布尔）抛 INVALID_ARGUMENT', () => {
  assert.throws(
    () => evaluate(makeSnapshot({ buyerId: '' }), EXACT_168H),
    (err) => err && err.code === INVALID_ARGUMENT,
  );
  assert.throws(
    () => evaluate(makeSnapshot({ returnable: 'yes' }), EXACT_168H),
    (err) => err && err.code === INVALID_ARGUMENT,
  );
});

test('evaluate 不修改入参且重复调用结果一致（纯函数、无副作用）', () => {
  const snapshot = makeSnapshot();
  const before = frozenCopy(snapshot);

  const first = evaluate(snapshot, EXACT_168H);
  const second = evaluate(snapshot, EXACT_168H);

  assert.deepEqual(first, second);
  assert.equal(frozenCopy(snapshot), before);
  assert.deepEqual(Object.keys(first).sort(), ['eligible', 'policyVersion', 'reasonCode']);
});

/* ---------------- 拒绝场景不生成退款指令 ---------------- */

test('所有拒绝场景 mayCreateRefundInstruction 恒为 false', () => {
  const rejectedResults = [
    evaluate(makeSnapshot({ signedAt: null }), EXACT_168H),
    evaluate(makeSnapshot({ returnable: false }), EXACT_168H),
    evaluate(makeSnapshot(), OVER_1MS),
    evaluate(makeSnapshot({ orderLineId: '' }), EXACT_168H),
    evaluate(makeSnapshot(), '2024-12-31T23:59:59.999Z'),
  ];

  for (const res of rejectedResults) {
    assert.equal(res.eligible, false);
    assert.equal(mayEnterWarehouseFlow(res), false);
    assert.equal(mayCreateRefundInstruction(res), false);
  }
});

test('仅在 eligible=true 时允许进入仓库流程并提示 WAIT_INSPECTION', () => {
  const ok = evaluate(makeSnapshot(), EXACT_168H);
  assert.equal(mayEnterWarehouseFlow(ok), true);
  assert.equal(mayCreateRefundInstruction(ok), true);
  assert.equal(suggestedNextStatus(ok, ReturnStatus), ReturnStatus.WAIT_INSPECTION);

  const bad = evaluate(makeSnapshot({ returnable: false }), EXACT_168H);
  assert.equal(suggestedNextStatus(bad, ReturnStatus), ReturnStatus.REJECTED);
});

/* ---------------- 资格结果按 returnId 固化 ---------------- */

test('solidifyEligibilityResult 按 returnId 固化并保留 policyVersion', () => {
  const res = evaluate(makeSnapshot(), EXACT_168H);
  const solidified = solidifyEligibilityResult(res, 'RET-1', EXACT_168H);

  assert.equal(solidified.returnId, 'RET-1');
  assert.equal(solidified.eligible, true);
  assert.equal(solidified.reasonCode, EligibilityReasonCode.ELIGIBLE);
  assert.equal(solidified.policyVersion, ELIGIBILITY_POLICY_VERSION);
  assert.equal(solidified.evaluatedAt, EXACT_168H);
});

test('solidifyEligibilityResult 缺少 evaluatedAt 或 returnId 时抛 INVALID_ARGUMENT', () => {
  const res = evaluate(makeSnapshot(), EXACT_168H);

  assert.throws(
    () => solidifyEligibilityResult(res, 'RET-1', undefined),
    (err) => err && err.code === INVALID_ARGUMENT,
  );
  assert.throws(
    () => solidifyEligibilityResult(res, '', EXACT_168H),
    (err) => err && err.code === INVALID_ARGUMENT,
  );
});
