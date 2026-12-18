/*
 * T8 单元测试 · 退货申请与幂等落库（TC1，隔离验证 T2 / return_application_api）
 *
 * 覆盖：
 *  - AC-01 同一买家并发提交 20 次相同请求：只落 1 张单 + 1 条初始事件；成功响应码 201，其余为原单信息且不新增记录
 *  - AC-02 同键改参数 409；访问他人订单 404 且响应体不含订单金额/详情
 *  - R7 缺身份 401、角色不符 403、买家只读本人申请（幂等查询越权 404）
 *  - 超时后用原幂等键重试/查询：返回原单当前状态，不重复创建
 *  - 幂等重放/查询回查主记录当前 status/version（T14 修订点回归）
 *  - R8 证据：每次调用记录 status/body/副作用，并统计本用例内申请接口耗时（P95 仅作单测基线记录，不等于 10 分钟压测）
 *
 * 依赖：仅 Node 内置模块（node:test / node:assert），不引入第三方库；
 * 前置产物：src/application/returnApplicationService.js、src/infrastructure/inMemoryReturnStore.js、
 *            src/contracts/returnDomainContract.js（T1 契约）。
 *
 * 运行方式：
 *   node --test checks/unit/returnApplication.TC1.case.js
 *   node --test checks/unit/   (需 Node >= 18，内置测试运行器)
 *
 * 缺口/待确认：
 *   - 角色枚举按 T1 契约使用 BUYER / CUSTOMER_SERVICE / WAREHOUSE / RECONCILER；
 *     若 T2 authorize 对大小写有额外归一，请以 src/contracts/returnDomainContract.js 为准。
 *   - 幂等重放返回 201 为 T2 当前约定（契约外由网关决定是否改 200），断言按 201 编写。
 *   - AC-01 计数为单测内的内存并发；真实 10 分钟 20 用户压测与 P95≤500ms 属 M6 验收。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const contract = require(path.join(ROOT, 'src', 'contracts', 'returnDomainContract.js'));
const svc = require(path.join(ROOT, 'src', 'application', 'returnApplicationService.js'));
const { InMemoryReturnStore } = require(path.join(ROOT, 'src', 'infrastructure', 'inMemoryReturnStore.js'));

/* =========================================================================
 * 契约枚举对齐的常量与替身
 * ========================================================================= */

const BUYER_1 = 'buyer-1';
const BUYER_2 = 'buyer-2';
const ORDER_LINE_ID = 'OL-100';
const AMOUNT_FEN = 12900;
const SIGNED_AT = '2025-01-01T00:00:00.000Z';
// 可控时钟：固定在申请提交时刻（UTC 毫秒），保证 submittedAt 断言稳定
const NOW_ISO = '2025-01-02T03:04:05.006Z';

const REASON = contract.ReturnReasonCode.QUALITY_ISSUE;
const REASON_OTHER = contract.ReturnReasonCode.OTHER;
const INITIAL_STATUS = contract.ReturnStatus.CHECKING;
const NEXT_STATUS = contract.ReturnStatus.WAIT_INSPECTION;

// 角色取自契约 RoleCapabilities 的键：BUYER / CUSTOMER_SERVICE / WAREHOUSE / RECONCILER
const IDENTITY_BUYER_1 = { userId: BUYER_1, roles: ['BUYER'] };
const IDENTITY_BUYER_2 = { userId: BUYER_2, roles: ['BUYER'] };
const IDENTITY_CS = { userId: 'cs-1', roles: ['CUSTOMER_SERVICE'] }; // 角色不符 -> 403

function makeStore() {
  return new InMemoryReturnStore({
    seedOrderLines: [
      {
        orderLineId: ORDER_LINE_ID,
        buyerId: BUYER_1,
        amountFen: AMOUNT_FEN,
        signedAt: SIGNED_AT,
        returnable: true,
        policyVersion: 'POL-1.0',
      },
      // 第二条订单行，用于验证同键跨订单行并发不会误判（T14 修订点）
      {
        orderLineId: 'OL-101',
        buyerId: BUYER_1,
        amountFen: 5000,
        signedAt: SIGNED_AT,
        returnable: true,
        policyVersion: 'POL-1.0',
      },
    ],
  });
}

function headers(key) {
  return { 'Idempotency-Key': key };
}

/** 统一调用包装：捕获状态码/响应体/耗时，失败时返回 error { status, code } 便于断言 409/404/401/403 */
async function invoke(fn) {
  const start = process.hrtime.bigint();
  try {
    const res = await fn();
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    return { status: res.status, body: res.body, replayed: !!res.replayed, error: null, ms };
  } catch (err) {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    return {
      status: err && typeof err.http === 'number' ? err.http : 500,
      body: err && typeof err.toJSON === 'function' ? err.toJSON() : { error: { code: 'UNEXPECTED' } },
      replayed: false,
      error: { code: err && err.code, message: err && err.message },
      ms,
    };
  }
}

/** 收集证据：脱敏接口记录（不含完整订单/买家信息，仅 code 与关键字段） */
function record(log, label, r) {
  log.push({
    label,
    status: r.status,
    returnId: r.body && r.body.returnId,
    bodyStatus: r.body && r.body.status,
    version: r.body && r.body.version,
    errorCode: r.body && r.body.error && r.body.error.code,
    replayed: r.replayed,
    ms: Number(r.ms.toFixed(3)),
  });
  return r;
}

/* =========================================================================
 * 用例：TC1 退货申请幂等与越权
 * ========================================================================= */

test('TC1-A AC-01: 同一买家并发 20 次相同请求只落 1 单 1 事件', async (t) => {
  const store = makeStore();
  const log = [];
  const callCreate = (identity, key, body) =>
    invoke(() => svc.createReturn({
      identity,
      headers: headers(key),
      body,
      store,
      clock: () => new Date(NOW_ISO),
    }));

  const payload = { orderLineId: ORDER_LINE_ID, reasonCode: REASON };
  const N = 20;

  // 并发 20 次相同请求（Promise.all 模拟同时到达）
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) => callCreate(IDENTITY_BUYER_1, 'idem-001', payload).then((r) => record(log, `concurrent#${i + 1}`, r)))
  );

  // 1) 所有成功响应应为 201，且指向同一 returnId
  const returnIds = new Set(results.map((r) => r.body && r.body.returnId).filter(Boolean));
  assert.equal(returnIds.size, 1, '20 并发只应产生一个 returnId');
  const [returnId] = [...returnIds];
  assert.equal(results.filter((r) => r.status === 201).length, N, '全部请求应返回 201（首建或重放原单）');
  assert.equal(results.filter((r) => r.replayed === true).length, N - 1, '其余 19 次应标记为 replayed');

  // 2) 持久化副作用：1 条退货记录、1 条初始事件、1 条幂等记录
  const allReturns = Array.from(store.returnsById.values());
  assert.equal(allReturns.length, 1, '只应落一张退货单');
  const saved = await store.getReturnById(returnId);
  assert.ok(saved, '退货记录应存在');
  assert.equal(saved.orderLineId, ORDER_LINE_ID);
  assert.equal(saved.buyerId, BUYER_1);
  assert.equal(saved.amountFen, AMOUNT_FEN, '金额应取服务端订单快照');
  assert.equal(saved.signedAt, SIGNED_AT, '应保存签收时间快照');
  assert.equal(saved.submittedAt, NOW_ISO, 'submittedAt 应来自可控时钟 UTC');
  assert.equal(saved.reasonCode, REASON, '应保存申请摘要');
  assert.equal(saved.status, INITIAL_STATUS, '初始状态 CHECKING');
  assert.equal(saved.version, contract.INITIAL_VERSION, '初始版本 1');

  const events = await store.listEventsByReturn(returnId);
  assert.equal(events.length, 1, '应只投递一条初始资格检查事件');
  assert.equal(events[0].eventType, 'RETURN_ELIGIBILITY_CHECK_REQUESTED');
  assert.equal(events[0].delivered, false);
  assert.equal(store.idempotency.size, 1, '只应存在一条幂等记录');

  // 3) 证据留存（脱敏）
  t.diagnostic('TC1-A evidence ' + JSON.stringify({
    concurrentCount: N,
    uniqueReturnIds: returnIds.size,
    status201: results.filter((r) => r.status === 201).length,
    replayed: results.filter((r) => r.replayed === true).length,
    events: events.length,
    sample: log.slice(0, 3),
  }));
});

test('TC1-B AC-02: 同键改参数返回 409，且不新增记录', async () => {
  const store = makeStore();
  const base = { orderLineId: ORDER_LINE_ID, reasonCode: REASON };

  const first = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-001'), body: base, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(first.status, 201, '首次申请应 201');
  const returnId = first.body.returnId;

  // 同键 idem-001，但 reasonCode 改为 OTHER
  const conflict = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-001'), body: { orderLineId: ORDER_LINE_ID, reasonCode: REASON_OTHER }, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(conflict.status, 409, '同键异参应返回 409');
  assert.equal(conflict.body.error.code, contract.ErrorCode.IDEMPOTENCY_CONFLICT.code);

  // 不产生新单/新事件
  assert.equal(store.returnsById.size, 1, '不应新增退货单');
  assert.equal(store.idempotency.size, 1, '不应新增幂等记录');
  const events = await store.listEventsByReturn(returnId);
  assert.equal(events.length, 1, '不应新增事件');
  assert.equal(conflict.body.error.message.includes(String(AMOUNT_FEN)), false, '错误体不得泄露订单金额');
});

test('TC1-C 越权与权限: 跨买家 404 且不泄露订单详情；缺身份 401；角色不符 403', async () => {
  const store = makeStore();
  const body = { orderLineId: ORDER_LINE_ID, reasonCode: REASON };

  // buyer-2 携幂等键 idem-002 访问属于 buyer-1 的 OL-100
  const cross = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_2, headers: headers('idem-002'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(cross.status, contract.ErrorCode.NOT_FOUND.http, '跨买家访问应返回 404');
  const crossJson = JSON.stringify(cross.body);
  assert.equal(crossJson.includes(String(AMOUNT_FEN)), false, '404 响应体不得包含订单金额');
  assert.equal(/OL-100/.test(crossJson), false, '404 响应体不得包含订单行标识/详情');
  assert.equal(store.returnsById.size, 0, '越权请求不得落库');
  assert.equal(store.idempotency.size, 0, '越权请求不得写幂等记录');

  // 缺少身份 -> 401
  const noId = await invoke(() => svc.createReturn({
    identity: null, headers: headers('idem-003'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(noId.status, contract.ErrorCode.UNAUTHORIZED.http, '缺少身份应返回 401');
  assert.equal(noId.body.error.code, contract.ErrorCode.UNAUTHORIZED.code);

  // 角色不符（客服调用买家申请接口）-> 403
  const wrongRole = await invoke(() => svc.createReturn({
    identity: IDENTITY_CS, headers: headers('idem-004'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(wrongRole.status, contract.ErrorCode.FORBIDDEN_ROLE.http, '角色不符应返回 403');
  assert.equal(wrongRole.body.error.code, contract.ErrorCode.FORBIDDEN_ROLE.code);

  // 客户端传 amountFen -> 400（禁止客户端指定金额）
  const withAmount = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-005'), body: { ...body, amountFen: 1 }, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(withAmount.status, contract.ErrorCode.AMOUNT_NOT_ALLOWED.http, '客户端指定金额应返回 400');
  assert.equal(withAmount.body.error.code, contract.ErrorCode.AMOUNT_NOT_ALLOWED.code);
  assert.equal(store.returnsById.size, 0, '400 请求不得落库');
});

test('TC1-D 同订单行换幂等键重复申请返回 409 DUPLICATE_APPLICATION', async () => {
  const store = makeStore();
  const body = { orderLineId: ORDER_LINE_ID, reasonCode: REASON };

  const first = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-010'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(first.status, 201);

  const dup = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-011'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(dup.status, 409, '同订单行换键应返回 409');
  assert.equal(dup.body.error.code, contract.ErrorCode.DUPLICATE_APPLICATION.code);
  assert.equal(store.returnsById.size, 1, '不应新增退货单');
});

test('TC1-E 超时后用原幂等键重试/查询复用原单，不重复提交', async () => {
  const store = makeStore();
  const body = { orderLineId: ORDER_LINE_ID, reasonCode: REASON };

  // 模拟：首次以 idem-003 提交后客户端“未收到响应”——服务端实际已落库
  const first = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-003'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(first.status, 201);
  const returnId = first.body.returnId;

  // 客户端超时后用相同幂等键与参数重试
  const retry = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-003'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(retry.status, 201, '原键重试应返回原单（201 重放）');
  assert.equal(retry.replayed, true, '重试应标记为 replayed');
  assert.equal(retry.body.returnId, returnId, '应复用同一 returnId');

  // 客户端超时后用原幂等键查询（R7：超时后用原幂等键查询或重试）
  const lookup = await invoke(() => svc.lookupByIdempotencyKey({
    identity: IDENTITY_BUYER_1, headers: headers('idem-003'), store,
  }));
  assert.equal(lookup.status, 200, '幂等查询应返回 200');
  assert.equal(lookup.body.returnId, returnId);

  // 越权查询他人幂等记录 -> 404
  const lookupCross = await invoke(() => svc.lookupByIdempotencyKey({
    identity: IDENTITY_BUYER_2, headers: headers('idem-003'), store,
  }));
  assert.equal(lookupCross.status, 404, '跨买家幂等查询应返回 404');

  // 全程只落 1 单 1 事件
  assert.equal(store.returnsById.size, 1, '重试与查询不得新增退货单');
  assert.equal((await store.listEventsByReturn(returnId)).length, 1, '不得重复投递初始事件');
});

test('TC1-F T14 修订回归: 幂等重放/查询返回主记录当前 status/version 而非固化快照', async () => {
  const store = makeStore();
  const body = { orderLineId: ORDER_LINE_ID, reasonCode: REASON };

  const first = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-020'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(first.status, 201);
  assert.equal(first.body.version, 1);
  const returnId = first.body.returnId;

  // 模拟后续状态推进（例如 M2/M3 将单子推进到 WAIT_INSPECTION / version=2）
  const current = store.returnsById.get(returnId);
  assert.ok(current, '主记录应存在');
  current.status = NEXT_STATUS;
  current.version = 2;

  // 原幂等键重放应回查当前状态，而非创建时刻快照
  const replay = await invoke(() => svc.createReturn({
    identity: IDENTITY_BUYER_1, headers: headers('idem-020'), body, store, clock: () => new Date(NOW_ISO),
  }));
  assert.equal(replay.status, 201);
  assert.equal(replay.body.returnId, returnId);
  assert.equal(replay.body.status, NEXT_STATUS, '重放应返回当前状态');
  assert.equal(replay.body.version, 2, '重放应返回当前版本，不得返回 1');

  const lookup = await invoke(() => svc.lookupByIdempotencyKey({
    identity: IDENTITY_BUYER_1, headers: headers('idem-020'), store,
  }));
  assert.equal(lookup.body.status, NEXT_STATUS);
  assert.equal(lookup.body.version, 2);
});

test('TC1-G T14 修订回归: 同一幂等键跨不同订单行并发被正确串行（同参/异参均不误判）', async () => {
  const store = makeStore();

  // 同键 idem-030 同时请求 OL-100 与 OL-101（异参）：应一个成功、另一个 409 IDEMPOTENCY_CONFLICT
  const [r1, r2] = await Promise.all([
    invoke(() => svc.createReturn({
      identity: IDENTITY_BUYER_1, headers: headers('idem-030'),
      body: { orderLineId: ORDER_LINE_ID, reasonCode: REASON }, store, clock: () => new Date(NOW_ISO),
    })),
    invoke(() => svc.createReturn({
      identity: IDENTITY_BUYER_1, headers: headers('idem-030'),
      body: { orderLineId: 'OL-101', reasonCode: REASON }, store, clock: () => new Date(NOW_ISO),
    })),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [201, 409], '同键异订单行并发应为一个 201、一个 409');
  const conflictRes = r1.status === 409 ? r1 : r2;
  assert.equal(conflictRes.body.error.code, contract.ErrorCode.IDEMPOTENCY_CONFLICT.code, '应为幂等冲突而非 DUPLICATE_APPLICATION');
  assert.equal(store.returnsById.size, 1, '只应落一张单');
  assert.equal(store.idempotency.size, 1, '只应落一条幂等记录');
});

test('TC1-H R8 单测记录: 申请接口本用例耗时与 P95 基线（非 10 分钟压测）', async (t) => {
  const store = makeStore();
  const samples = [];
  for (let i = 0; i < 20; i += 1) {
    const r = await invoke(() => svc.createReturn({
      identity: IDENTITY_BUYER_1,
      headers: headers('idem-100'),
      body: { orderLineId: ORDER_LINE_ID, reasonCode: REASON },
      store,
      clock: () => new Date(NOW_ISO),
    }));
    assert.equal(r.status, 201);
    samples.push(r.ms);
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
  // 单测环境无网络/DB，仅记录基线；正式 P95<=500ms 需在 M6/R8 压测环境验证
  assert.ok(p95 >= 0, 'P95 应为非负数值');
  t.diagnostic('TC1-H p95-baseline ' + JSON.stringify({
    samples: sorted.length,
    p95Ms: Number(p95.toFixed(3)),
    note: 'unit-level baseline only; formal AC/R8 P95<=500ms requires M6 load test',
  }));
});
