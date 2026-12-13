# 4 号独立测试与视觉审查证据索引（run-20261213-191356-51b9）

- **规格基线**：`SPEC-CAMPUS` `v1.0`
- **实测名额契约**：`quota.v2`（规格保留 `quota.v1` 描述；v2 字段兼容单列核对，不改写 AC-01 语义）
- **整轮演示复现判定**：**passed**
- **执行模式**：`acceptance`
- **基线提交号**：`unavailable (not a git repo)`
- **浏览器**：`Edg/159.0.4402.55` (Microsoft Edge (x86): `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`)
- **时间窗口**：2026-12-13 19:14:03 → 2026-12-13 19:14:31
- **核心产物**：[verification-report.json](verification-report.json) · [report.html](report.html) · [运行/故障日志](run.log)
- **整轮判定说明**：
  - acceptance 执行结果与预期签名一致，证据完整且临时目录已清理

## 契约版本与 v2 字段兼容说明

- 规格描述契约：`quota.v1`
- 实测运行契约：`quota.v2`
- case/spec/campus.confirmed.json 保留 quota.v1 原始描述；当前实现已按 CR1 升级至 quota.v2。
- GET /api/activities 透传 quotaVersion=2，活动详情 quota 对象包含 { remaining, capacity, version: 2 }，v2 兼容检查单列核对且不改写 AC-01 页面语义。

## 模式执行总览

| 模式 | 说明 | 产品判定 | 预期签名核对 | v2 兼容 | 用例统计 (通过/失败/未测) | 环境清理 | 产物链接 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `baseline` | 基线版本（无缺陷补丁） | **passed** | 匹配 | 通过 | 6 / 0 / 0 | 已清理 | [API 日志](baseline/api-log.json)、[浏览器日志](baseline/browser-log.json)、[ACT-1001-registrations.csv](baseline/downloads/ACT-1001-registrations.csv) |
| `defect-quota` | 名额边界缺陷版（D1-T1 · quota-store.mjs） | **failed** | 匹配 | 通过 | 4 / 2 / 0 | 已清理 | [API 日志](defect-quota/api-log.json)、[浏览器日志](defect-quota/browser-log.json)、[ACT-1001-registrations.csv](defect-quota/downloads/ACT-1001-registrations.csv) |
| `defect-mixed` | 混合缺陷 · 名额越界与窄屏遮挡共存 | **failed** | 匹配 | 通过 | 3 / 3 / 0 | 已清理 | [API 日志](defect-mixed/api-log.json)、[浏览器日志](defect-mixed/browser-log.json)、[ACT-1001-registrations.csv](defect-mixed/downloads/ACT-1001-registrations.csv) |
| `defect-narrow` | 窄屏遮挡缺陷版（D2-T3 · registration.css） | **failed** | 匹配 | 通过 | 5 / 1 / 0 | 已清理 | [API 日志](defect-narrow/api-log.json)、[浏览器日志](defect-narrow/browser-log.json)、[ACT-1001-registrations.csv](defect-narrow/downloads/ACT-1001-registrations.csv) |
| `restored` | 两项补丁均撤除 · 独立回归 | **passed** | 匹配 | 通过 | 6 / 0 / 0 | 已清理 | [API 日志](restored/api-log.json)、[浏览器日志](restored/browser-log.json)、[ACT-1001-registrations.csv](restored/downloads/ACT-1001-registrations.csv) |

## 模式：`baseline`（基线版本（无缺陷补丁））

- **产品判定**：`passed`
- **预期缺陷签名**：匹配
- **v2 兼容检查**：通过（GET /api/activities 返回 quotaVersion = 2:✓，ACT-1001 quota 包含 { remaining, capacity, version: 2 }:✓）

### 补丁与基线摘要

- 本模式未应用任何缺陷补丁（纯净基线 `case/app/` 副本）。

- **被测文件摘要**（共 15 个文件）：`data/seed-registrations.mjs` (sha256:1898d71667c…)、`data/seed.mjs` (sha256:5f51aa42a4c…)、`modules/activity/activity-service.mjs` (sha256:815a76e241d…)、`modules/activity/quota-store.mjs` (sha256:398a2ffb786…)、`modules/activity/routes.mjs` (sha256:61ea71a9b78…)、`modules/registration/index.mjs` (sha256:39ffcb13232…) 等（完整摘要见 `verification-report.json`）

### 需求与固定用例追溯（Requirement / AC / BND / PG → TC → Task）

| 固定用例 | 需求 / 边界 / 页面 | 模块与任务 | 操作 | 期望 | 实测 | 判定 | 症状 / 责任定位 / 根因 | 证据链接 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `TC-DISPLAY` 活动列表与详情展示（PG-1 与 API 一致性） | AC-01、PG-1 | D1 / D1-T2 / D1-T3 | GET /api/activities 与 GET /api/activities/ACT-1001 核对列表、详情及 quota.v2 字段；浏览器 PG-1 桌面端打开 ACT-1001 详情页，核对标题、开始时间与剩余/总名额与 API 一致 | HTTP 200，ACT-1001 标题为「周末校园定向越野」、remaining=10、capacity=12、quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12 | API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 baseline/screenshots/tc-display-1440x1000.png） | **passed** | — | [api-log.json](baseline/api-log.json)、[browser-log.json](baseline/browser-log.json)、[tc-display-1440x1000.png](baseline/screenshots/tc-display-1440x1000.png) |
| `TC-LAST-SEAT` 两人并发争抢最后一个名额 | AC-02、BND-3 | D1 / D2 / D1-T1 / D2-T1 | 组织者创建容量 1 的活动 ACT-1004，两名学生 S-RACE-1 与 S-RACE-2 并发 POST 报名 | 恰好 1 次 201/reserved 与 1 次 200/full，最终 remaining=0，名单恰 1 条且学号等于胜者 | 并发响应 [201/reserved, 200/full]，最终 remaining=0，名单 1 条 (S-RACE-1) | **passed** | — | [api-log.json](baseline/api-log.json) |
| `TC-DUPLICATE` 同一学生重复报名同一活动 | AC-03、PG-1 | D2 / D2-T1 / D2-T3 | 在容量 3 新活动 ACT-1004 中，同一学生 2026801 连续两次 POST 报名；桌面端学生 2026821 在新活动 ACT-1004(容量 3) 真实指针连点两次「提交报名」 | 首次 201/reserved (remaining=2)，第二次 200/duplicate (record=null, remaining=2)，名单前后均为 1 条且内容相同；第 1 次成功余量变 2/3，第 2 次提示「你已报过该活动，本次未重复写入记录。」，名单保持 1 条 | 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 | **passed** | — | [api-log.json](baseline/api-log.json)、[browser-log.json](baseline/browser-log.json)、[tc-duplicate-1440x1000.png](baseline/screenshots/tc-duplicate-1440x1000.png) |
| `TC-FULL` 满员活动拒绝新增报名与按钮禁用态 | AC-04、PG-1 | D1 / D2 / D1-T1 / D2-T1 / D2-T3 | 新实例确认 ACT-1002 名单 2 条、remaining=0 后，未报名学生 2026888 发出首个越界 POST 报名；浏览器 PG-1 打开已满员活动 ACT-1002，核对按钮禁用态与「名额已满」文案 | 返回 200/full 且 record=null，remaining 保持 0，名单保持 2 条不变；按钮 disabled=true 且显示「名额已满」，余量标签为「剩余 0 / 2」 | 前置名单=2/remaining=0；越界请求响应 200/full，随后 remaining=0，名单 2 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 | **passed** | — | [api-log.json](baseline/api-log.json)、[browser-log.json](baseline/browser-log.json)、[tc-full-1440x1000.png](baseline/screenshots/tc-full-1440x1000.png) |
| `TC-EXPORT` 组织者导出真实 CSV 与非本活动组织者鉴权 | AC-05、PG-2、BND-1 | D2 / D2-T2 / D2-T3 | 校验学生与非本活动组织者 T2002 请求名单/CSV 均被拒 (403 x4)，及 T1001 API 导出结果；T1001 在 PG-2 ACT-1001 名单页真实点击「导出 CSV」，并通过 CDP Browser.setDownloadBehavior 校验落盘 CSV | 4 次越权请求均返回 403；T1001 名单 200 且 CSV 含 EF BB BF BOM、表头「学号,报名时间」及 2 条匹配记录；Toast 为「已导出 2 条报名记录。」，下载事件 completed，CSV 以 EF BB BF 开头、表头「学号,报名时间」、2 行数据与 API 一致 | 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 baseline/downloads/ACT-1001-registrations.csv） | **passed** | — | [api-log.json](baseline/api-log.json)、[browser-log.json](baseline/browser-log.json)、[tc-export-1440x1000.png](baseline/screenshots/tc-export-1440x1000.png)、[ACT-1001-registrations.csv](baseline/downloads/ACT-1001-registrations.csv) |
| `TC-VIEWPORT` 桌面 1440×1000 与窄屏 390×844 交互可点与布局检查 | BND-4、PG-1、PG-2 | D1 / D2 / D1-T3 / D2-T3 | 在 1440×1000 与 390×844 视口执行学生活动页、真实指针点击、结果态及组织者名单页检查 | 双视口均无水平溢出、按钮中心命中有效、点击后发起 1 次 POST 并展示成功反馈、组织者页可导出 | 桌面 1440×1000: passed=true(POST=1, overflow=0px)；窄屏 390×844: passed=true(occluded=false, hit=.btn.btn-solid, POST=1, overflow=0px) | **passed** | — | [browser-log.json](baseline/browser-log.json)、[tc-viewport-student-1440x1000.png](baseline/screenshots/tc-viewport-student-1440x1000.png)、[tc-viewport-result-1440x1000.png](baseline/screenshots/tc-viewport-result-1440x1000.png)、[tc-viewport-organizer-1440x1000.png](baseline/screenshots/tc-viewport-organizer-1440x1000.png)、[tc-viewport-student-390x844.png](baseline/screenshots/tc-viewport-student-390x844.png)、[tc-viewport-result-390x844.png](baseline/screenshots/tc-viewport-result-390x844.png)、[tc-viewport-organizer-390x844.png](baseline/screenshots/tc-viewport-organizer-390x844.png) |

### 视觉遥测（Visual Telemetry · 供人工结合截图复核）

| 视口 | 页面 | 选择器 | 计算字号 (px) | 估算对比度 | 说明 / 无法合成原因 | 同状态截图 |
| --- | --- | --- | --- | --- | --- | --- |
| 1440x1000 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-1440x1000.png](baseline/screenshots/tc-viewport-student-1440x1000.png) |
| 1440x1000 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-1440x1000.png](baseline/screenshots/tc-viewport-result-1440x1000.png) |
| 1440x1000 | PG-2 | `.roster th` | 12 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-1440x1000.png](baseline/screenshots/tc-viewport-organizer-1440x1000.png) |
| 1440x1000 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-1440x1000.png](baseline/screenshots/tc-viewport-organizer-1440x1000.png) |
| 390x844 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-390x844.png](baseline/screenshots/tc-viewport-student-390x844.png) |
| 390x844 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-390x844.png](baseline/screenshots/tc-viewport-result-390x844.png) |
| 390x844 | PG-2 | `.roster th` | 12.5 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-390x844.png](baseline/screenshots/tc-viewport-organizer-390x844.png) |
| 390x844 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-390x844.png](baseline/screenshots/tc-viewport-organizer-390x844.png) |

> 注：对比度估算与边缘单点失配仅作人工结合截图复核参考，不参与自动通过或失败判定。

### Router 模块验收映射（`deriveRouterAcceptance`）

#### 模块 D1（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-01 详情页显示活动标题、开始时间和剩余名额。 | **passed** | TC-DISPLAY(passed): API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 baseline/screenshots/tc-display-1440x1000.png） [baseline/api-log.json, baseline/browser-log.json, baseline/screenshots/tc-display-1440x1000.png] |
| AC-02 两人同时申请最后一个名额时，reserveSeat 最多返回一次 reserved。 | **passed** | TC-LAST-SEAT(passed): 并发响应 [201/reserved, 200/full]，最终 remaining=0，名单 1 条 (S-RACE-1) [baseline/api-log.json] |

#### 模块 D2（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-03 同一学生重复提交同一活动只产生一条成功报名记录。 | **passed** | TC-DUPLICATE(passed): 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 [baseline/api-log.json, baseline/browser-log.json, baseline/screenshots/tc-duplicate-1440x1000.png] |
| AC-04 满员时提示名额已满，不新增记录。 | **passed** | TC-FULL(passed): 前置名单=2/remaining=0；越界请求响应 200/full，随后 remaining=0，名单 2 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 [baseline/api-log.json, baseline/browser-log.json, baseline/screenshots/tc-full-1440x1000.png] |
| AC-05 组织者可导出含学号及报名时间的 CSV，非组织者访问被拒绝。 | **passed** | TC-EXPORT(passed): 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 baseline/downloads/ACT-1001-registrations.csv） [baseline/api-log.json, baseline/browser-log.json, baseline/screenshots/tc-export-1440x1000.png, baseline/downloads/ACT-1001-registrations.csv] |

### 清理状态与产物清单

- 临时工作区已清理：是 | 浏览器进程退出确认：是 | 临时配置目录清理：是 | 临时下载目录清理：是
- 归档文件：[API 日志](baseline/api-log.json)、[浏览器日志](baseline/browser-log.json)、[下载文件: ACT-1001-registrations.csv](baseline/downloads/ACT-1001-registrations.csv)、[截图: tc-display-1440x1000.png](baseline/screenshots/tc-display-1440x1000.png)、[截图: tc-duplicate-1440x1000.png](baseline/screenshots/tc-duplicate-1440x1000.png)、[截图: tc-full-1440x1000.png](baseline/screenshots/tc-full-1440x1000.png)、[截图: tc-export-1440x1000.png](baseline/screenshots/tc-export-1440x1000.png)、[截图: tc-viewport-student-1440x1000.png](baseline/screenshots/tc-viewport-student-1440x1000.png)、[截图: tc-viewport-result-1440x1000.png](baseline/screenshots/tc-viewport-result-1440x1000.png)、[截图: tc-viewport-organizer-1440x1000.png](baseline/screenshots/tc-viewport-organizer-1440x1000.png)、[截图: tc-viewport-student-390x844.png](baseline/screenshots/tc-viewport-student-390x844.png)、[截图: tc-viewport-result-390x844.png](baseline/screenshots/tc-viewport-result-390x844.png)、[截图: tc-viewport-organizer-390x844.png](baseline/screenshots/tc-viewport-organizer-390x844.png)

## 模式：`defect-quota`（名额边界缺陷版（D1-T1 · quota-store.mjs））

- **产品判定**：`failed`
- **预期缺陷签名**：匹配
- **v2 兼容检查**：通过（GET /api/activities 返回 quotaVersion = 2:✓，ACT-1001 quota 包含 { remaining, capacity, version: 2 }:✓）

### 补丁与基线摘要

- **目标文件**：`modules/activity/quota-store.mjs` | **责任定位**：`D1-T1 · modules/activity/quota-store.mjs · reserve()` | **说明**：名额占用边界由 >= 错写为 >，导致剩余 0 人时仍多准入 1 人
  - 文件摘要：`sha256:398a2ffb786acf0084a6623ae8a65f8643583849a4320b880e9799284ebe7aca` → `sha256:61ee1f732ab0c5f03fb8f302d1cc713e0982db994593704baa5c2dc0e353be5a`
```diff
- if (row.reserved.size >= row.capacity) return {result: 'full', remaining: 0};
+ if (row.reserved.size > row.capacity) return {result: 'full', remaining: 0};
```

- **被测文件摘要**（共 15 个文件）：`data/seed-registrations.mjs` (sha256:1898d71667c…)、`data/seed.mjs` (sha256:5f51aa42a4c…)、`modules/activity/activity-service.mjs` (sha256:815a76e241d…)、`modules/activity/quota-store.mjs` (sha256:61ee1f732ab…)、`modules/activity/routes.mjs` (sha256:61ea71a9b78…)、`modules/registration/index.mjs` (sha256:39ffcb13232…) 等（完整摘要见 `verification-report.json`）

### 需求与固定用例追溯（Requirement / AC / BND / PG → TC → Task）

| 固定用例 | 需求 / 边界 / 页面 | 模块与任务 | 操作 | 期望 | 实测 | 判定 | 症状 / 责任定位 / 根因 | 证据链接 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `TC-DISPLAY` 活动列表与详情展示（PG-1 与 API 一致性） | AC-01、PG-1 | D1 / D1-T2 / D1-T3 | GET /api/activities 与 GET /api/activities/ACT-1001 核对列表、详情及 quota.v2 字段；浏览器 PG-1 桌面端打开 ACT-1001 详情页，核对标题、开始时间与剩余/总名额与 API 一致 | HTTP 200，ACT-1001 标题为「周末校园定向越野」、remaining=10、capacity=12、quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12 | API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 defect-quota/screenshots/tc-display-1440x1000.png） | **passed** | — | [api-log.json](defect-quota/api-log.json)、[browser-log.json](defect-quota/browser-log.json)、[tc-display-1440x1000.png](defect-quota/screenshots/tc-display-1440x1000.png) |
| `TC-LAST-SEAT` 两人并发争抢最后一个名额 | AC-02、BND-3 | D1 / D2 / D1-T1 / D2-T1 | 组织者创建容量 1 的活动 ACT-1004，两名学生 S-RACE-1 与 S-RACE-2 并发 POST 报名 | 恰好 1 次 201/reserved 与 1 次 200/full，最终 remaining=0，名单恰 1 条且学号等于胜者 | 并发响应 [201/reserved, 201/reserved]，最终 remaining=-1，名单 2 条 (S-RACE-1, S-RACE-2) | **failed** | 症状：容量 1 活动并发抢座出现 2 次 reserved，remaining=-1，名单增至 2 条；责任：D1-T1 · modules/activity/quota-store.mjs · reserve()；根因：quota-store.mjs reserve() 容量满额边界判断失效（容量 1 被两名并发请求同时占用导致超卖） | [api-log.json](defect-quota/api-log.json) |
| `TC-DUPLICATE` 同一学生重复报名同一活动 | AC-03、PG-1 | D2 / D2-T1 / D2-T3 | 在容量 3 新活动 ACT-1004 中，同一学生 2026801 连续两次 POST 报名；桌面端学生 2026821 在新活动 ACT-1004(容量 3) 真实指针连点两次「提交报名」 | 首次 201/reserved (remaining=2)，第二次 200/duplicate (record=null, remaining=2)，名单前后均为 1 条且内容相同；第 1 次成功余量变 2/3，第 2 次提示「你已报过该活动，本次未重复写入记录。」，名单保持 1 条 | 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 | **passed** | — | [api-log.json](defect-quota/api-log.json)、[browser-log.json](defect-quota/browser-log.json)、[tc-duplicate-1440x1000.png](defect-quota/screenshots/tc-duplicate-1440x1000.png) |
| `TC-FULL` 满员活动拒绝新增报名与按钮禁用态 | AC-04、PG-1 | D1 / D2 / D1-T1 / D2-T1 / D2-T3 | 新实例确认 ACT-1002 名单 2 条、remaining=0 后，未报名学生 2026888 发出首个越界 POST 报名；浏览器 PG-1 打开已满员活动 ACT-1002，核对按钮禁用态与「名额已满」文案 | 返回 200/full 且 record=null，remaining 保持 0，名单保持 2 条不变；按钮 disabled=true 且显示「名额已满」，余量标签为「剩余 0 / 2」 | 前置名单=2/remaining=0；越界请求响应 201/reserved，随后 remaining=-1，名单 3 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 | **failed** | 症状：已满员活动 ACT-1002（remaining=0）被越界请求写入：HTTP 201/reserved，remaining=-1，名单增至 3 条；责任：D1-T1 · modules/activity/quota-store.mjs · reserve()；根因：quota-store.mjs reserve() 满员条件未拦截 reserved.size === capacity 的越界请求 | [api-log.json](defect-quota/api-log.json)、[browser-log.json](defect-quota/browser-log.json)、[tc-full-1440x1000.png](defect-quota/screenshots/tc-full-1440x1000.png) |
| `TC-EXPORT` 组织者导出真实 CSV 与非本活动组织者鉴权 | AC-05、PG-2、BND-1 | D2 / D2-T2 / D2-T3 | 校验学生与非本活动组织者 T2002 请求名单/CSV 均被拒 (403 x4)，及 T1001 API 导出结果；T1001 在 PG-2 ACT-1001 名单页真实点击「导出 CSV」，并通过 CDP Browser.setDownloadBehavior 校验落盘 CSV | 4 次越权请求均返回 403；T1001 名单 200 且 CSV 含 EF BB BF BOM、表头「学号,报名时间」及 2 条匹配记录；Toast 为「已导出 2 条报名记录。」，下载事件 completed，CSV 以 EF BB BF 开头、表头「学号,报名时间」、2 行数据与 API 一致 | 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 defect-quota/downloads/ACT-1001-registrations.csv） | **passed** | — | [api-log.json](defect-quota/api-log.json)、[browser-log.json](defect-quota/browser-log.json)、[tc-export-1440x1000.png](defect-quota/screenshots/tc-export-1440x1000.png)、[ACT-1001-registrations.csv](defect-quota/downloads/ACT-1001-registrations.csv) |
| `TC-VIEWPORT` 桌面 1440×1000 与窄屏 390×844 交互可点与布局检查 | BND-4、PG-1、PG-2 | D1 / D2 / D1-T3 / D2-T3 | 在 1440×1000 与 390×844 视口执行学生活动页、真实指针点击、结果态及组织者名单页检查 | 双视口均无水平溢出、按钮中心命中有效、点击后发起 1 次 POST 并展示成功反馈、组织者页可导出 | 桌面 1440×1000: passed=true(POST=1, overflow=0px)；窄屏 390×844: passed=true(occluded=false, hit=.btn.btn-solid, POST=1, overflow=0px) | **passed** | — | [browser-log.json](defect-quota/browser-log.json)、[tc-viewport-student-1440x1000.png](defect-quota/screenshots/tc-viewport-student-1440x1000.png)、[tc-viewport-result-1440x1000.png](defect-quota/screenshots/tc-viewport-result-1440x1000.png)、[tc-viewport-organizer-1440x1000.png](defect-quota/screenshots/tc-viewport-organizer-1440x1000.png)、[tc-viewport-student-390x844.png](defect-quota/screenshots/tc-viewport-student-390x844.png)、[tc-viewport-result-390x844.png](defect-quota/screenshots/tc-viewport-result-390x844.png)、[tc-viewport-organizer-390x844.png](defect-quota/screenshots/tc-viewport-organizer-390x844.png) |

### 失败用例故障详情

- **TC-LAST-SEAT**（AC-02 / BND-3）
  - 症状：容量 1 活动并发抢座出现 2 次 reserved，remaining=-1，名单增至 2 条
  - 责任位置：`D1-T1 · modules/activity/quota-store.mjs · reserve()`
  - 根因：quota-store.mjs reserve() 容量满额边界判断失效（容量 1 被两名并发请求同时占用导致超卖）
  - 直接证据：[api-log.json](defect-quota/api-log.json)
- **TC-FULL**（AC-04 / PG-1）
  - 症状：已满员活动 ACT-1002（remaining=0）被越界请求写入：HTTP 201/reserved，remaining=-1，名单增至 3 条
  - 责任位置：`D1-T1 · modules/activity/quota-store.mjs · reserve()`
  - 根因：quota-store.mjs reserve() 满员条件未拦截 reserved.size === capacity 的越界请求
  - 直接证据：[api-log.json](defect-quota/api-log.json)、[browser-log.json](defect-quota/browser-log.json)、[tc-full-1440x1000.png](defect-quota/screenshots/tc-full-1440x1000.png)

### 视觉遥测（Visual Telemetry · 供人工结合截图复核）

| 视口 | 页面 | 选择器 | 计算字号 (px) | 估算对比度 | 说明 / 无法合成原因 | 同状态截图 |
| --- | --- | --- | --- | --- | --- | --- |
| 1440x1000 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-1440x1000.png](defect-quota/screenshots/tc-viewport-student-1440x1000.png) |
| 1440x1000 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-1440x1000.png](defect-quota/screenshots/tc-viewport-result-1440x1000.png) |
| 1440x1000 | PG-2 | `.roster th` | 12 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-1440x1000.png](defect-quota/screenshots/tc-viewport-organizer-1440x1000.png) |
| 1440x1000 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-1440x1000.png](defect-quota/screenshots/tc-viewport-organizer-1440x1000.png) |
| 390x844 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-390x844.png](defect-quota/screenshots/tc-viewport-student-390x844.png) |
| 390x844 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-390x844.png](defect-quota/screenshots/tc-viewport-result-390x844.png) |
| 390x844 | PG-2 | `.roster th` | 12.5 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-390x844.png](defect-quota/screenshots/tc-viewport-organizer-390x844.png) |
| 390x844 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-390x844.png](defect-quota/screenshots/tc-viewport-organizer-390x844.png) |

> 注：对比度估算与边缘单点失配仅作人工结合截图复核参考，不参与自动通过或失败判定。

### Router 模块验收映射（`deriveRouterAcceptance`）

#### 模块 D1（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-01 详情页显示活动标题、开始时间和剩余名额。 | **passed** | TC-DISPLAY(passed): API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 defect-quota/screenshots/tc-display-1440x1000.png） [defect-quota/api-log.json, defect-quota/browser-log.json, defect-quota/screenshots/tc-display-1440x1000.png] |
| AC-02 两人同时申请最后一个名额时，reserveSeat 最多返回一次 reserved。 | **failed** | TC-LAST-SEAT(failed): 并发响应 [201/reserved, 201/reserved]，最终 remaining=-1，名单 2 条 (S-RACE-1, S-RACE-2) [defect-quota/api-log.json] |

#### 模块 D2（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-03 同一学生重复提交同一活动只产生一条成功报名记录。 | **passed** | TC-DUPLICATE(passed): 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 [defect-quota/api-log.json, defect-quota/browser-log.json, defect-quota/screenshots/tc-duplicate-1440x1000.png] |
| AC-04 满员时提示名额已满，不新增记录。 | **failed** | TC-FULL(failed): 前置名单=2/remaining=0；越界请求响应 201/reserved，随后 remaining=-1，名单 3 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 [defect-quota/api-log.json, defect-quota/browser-log.json, defect-quota/screenshots/tc-full-1440x1000.png] |
| AC-05 组织者可导出含学号及报名时间的 CSV，非组织者访问被拒绝。 | **passed** | TC-EXPORT(passed): 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 defect-quota/downloads/ACT-1001-registrations.csv） [defect-quota/api-log.json, defect-quota/browser-log.json, defect-quota/screenshots/tc-export-1440x1000.png, defect-quota/downloads/ACT-1001-registrations.csv] |

### 清理状态与产物清单

- 临时工作区已清理：是 | 浏览器进程退出确认：是 | 临时配置目录清理：是 | 临时下载目录清理：是
- 归档文件：[API 日志](defect-quota/api-log.json)、[浏览器日志](defect-quota/browser-log.json)、[下载文件: ACT-1001-registrations.csv](defect-quota/downloads/ACT-1001-registrations.csv)、[截图: tc-display-1440x1000.png](defect-quota/screenshots/tc-display-1440x1000.png)、[截图: tc-duplicate-1440x1000.png](defect-quota/screenshots/tc-duplicate-1440x1000.png)、[截图: tc-full-1440x1000.png](defect-quota/screenshots/tc-full-1440x1000.png)、[截图: tc-export-1440x1000.png](defect-quota/screenshots/tc-export-1440x1000.png)、[截图: tc-viewport-student-1440x1000.png](defect-quota/screenshots/tc-viewport-student-1440x1000.png)、[截图: tc-viewport-result-1440x1000.png](defect-quota/screenshots/tc-viewport-result-1440x1000.png)、[截图: tc-viewport-organizer-1440x1000.png](defect-quota/screenshots/tc-viewport-organizer-1440x1000.png)、[截图: tc-viewport-student-390x844.png](defect-quota/screenshots/tc-viewport-student-390x844.png)、[截图: tc-viewport-result-390x844.png](defect-quota/screenshots/tc-viewport-result-390x844.png)、[截图: tc-viewport-organizer-390x844.png](defect-quota/screenshots/tc-viewport-organizer-390x844.png)

## 模式：`defect-mixed`（混合缺陷 · 名额越界与窄屏遮挡共存）

- **产品判定**：`failed`
- **预期缺陷签名**：匹配
- **v2 兼容检查**：通过（GET /api/activities 返回 quotaVersion = 2:✓，ACT-1001 quota 包含 { remaining, capacity, version: 2 }:✓）

### 补丁与基线摘要

- **目标文件**：`modules/activity/quota-store.mjs` | **责任定位**：`D1-T1 · modules/activity/quota-store.mjs · reserve()` | **说明**：名额占用边界由 >= 错写为 >，导致剩余 0 人时仍多准入 1 人
  - 文件摘要：`sha256:398a2ffb786acf0084a6623ae8a65f8643583849a4320b880e9799284ebe7aca` → `sha256:61ee1f732ab0c5f03fb8f302d1cc713e0982db994593704baa5c2dc0e353be5a`
```diff
- if (row.reserved.size >= row.capacity) return {result: 'full', remaining: 0};
+ if (row.reserved.size > row.capacity) return {result: 'full', remaining: 0};
```
- **目标文件**：`public/registration.css` | **责任定位**：`D2-T3 · public/registration.css · .registration-actions::after` | **说明**：仅在 520px 以下窄屏为 .registration-actions 添加可见且接收指针事件的 ::after 覆盖层，遮挡学生报名按钮中心
  - 文件摘要：`sha256:846a6542da7c83bd72ab50580a1efadc2abb8ecd1fa32a41d08414cac7a2f97c` → `sha256:dbcae7b60be3162c68e72e7f0746734e2c91efa0b9a707e9a52fcc7c142a8fa9`
```diff
-   .registration-actions .btn { width: 100%; }
+   .registration-actions { position: relative; }
+   .registration-actions .btn { width: 100%; }
+   .registration-actions::after {
+     content: '';
+     position: absolute;
+     top: 0;
+     left: 0;
+     right: 0;
+     height: 36px;
+     z-index: 5;
+     border-radius: 9px;
+     background: rgba(255, 244, 214, 0.48);
+     border: 1.5px dashed rgba(180, 35, 24, 0.72);
+     pointer-events: auto;
+   }
```

- **被测文件摘要**（共 15 个文件）：`data/seed-registrations.mjs` (sha256:1898d71667c…)、`data/seed.mjs` (sha256:5f51aa42a4c…)、`modules/activity/activity-service.mjs` (sha256:815a76e241d…)、`modules/activity/quota-store.mjs` (sha256:61ee1f732ab…)、`modules/activity/routes.mjs` (sha256:61ea71a9b78…)、`modules/registration/index.mjs` (sha256:39ffcb13232…) 等（完整摘要见 `verification-report.json`）

### 需求与固定用例追溯（Requirement / AC / BND / PG → TC → Task）

| 固定用例 | 需求 / 边界 / 页面 | 模块与任务 | 操作 | 期望 | 实测 | 判定 | 症状 / 责任定位 / 根因 | 证据链接 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `TC-DISPLAY` 活动列表与详情展示（PG-1 与 API 一致性） | AC-01、PG-1 | D1 / D1-T2 / D1-T3 | GET /api/activities 与 GET /api/activities/ACT-1001 核对列表、详情及 quota.v2 字段；浏览器 PG-1 桌面端打开 ACT-1001 详情页，核对标题、开始时间与剩余/总名额与 API 一致 | HTTP 200，ACT-1001 标题为「周末校园定向越野」、remaining=10、capacity=12、quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12 | API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 defect-mixed/screenshots/tc-display-1440x1000.png） | **passed** | — | [api-log.json](defect-mixed/api-log.json)、[browser-log.json](defect-mixed/browser-log.json)、[tc-display-1440x1000.png](defect-mixed/screenshots/tc-display-1440x1000.png) |
| `TC-LAST-SEAT` 两人并发争抢最后一个名额 | AC-02、BND-3 | D1 / D2 / D1-T1 / D2-T1 | 组织者创建容量 1 的活动 ACT-1004，两名学生 S-RACE-1 与 S-RACE-2 并发 POST 报名 | 恰好 1 次 201/reserved 与 1 次 200/full，最终 remaining=0，名单恰 1 条且学号等于胜者 | 并发响应 [201/reserved, 201/reserved]，最终 remaining=-1，名单 2 条 (S-RACE-1, S-RACE-2) | **failed** | 症状：容量 1 活动并发抢座出现 2 次 reserved，remaining=-1，名单增至 2 条；责任：D1-T1 · modules/activity/quota-store.mjs · reserve()；根因：quota-store.mjs reserve() 容量满额边界判断失效（容量 1 被两名并发请求同时占用导致超卖） | [api-log.json](defect-mixed/api-log.json) |
| `TC-DUPLICATE` 同一学生重复报名同一活动 | AC-03、PG-1 | D2 / D2-T1 / D2-T3 | 在容量 3 新活动 ACT-1004 中，同一学生 2026801 连续两次 POST 报名；桌面端学生 2026821 在新活动 ACT-1004(容量 3) 真实指针连点两次「提交报名」 | 首次 201/reserved (remaining=2)，第二次 200/duplicate (record=null, remaining=2)，名单前后均为 1 条且内容相同；第 1 次成功余量变 2/3，第 2 次提示「你已报过该活动，本次未重复写入记录。」，名单保持 1 条 | 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 | **passed** | — | [api-log.json](defect-mixed/api-log.json)、[browser-log.json](defect-mixed/browser-log.json)、[tc-duplicate-1440x1000.png](defect-mixed/screenshots/tc-duplicate-1440x1000.png) |
| `TC-FULL` 满员活动拒绝新增报名与按钮禁用态 | AC-04、PG-1 | D1 / D2 / D1-T1 / D2-T1 / D2-T3 | 新实例确认 ACT-1002 名单 2 条、remaining=0 后，未报名学生 2026888 发出首个越界 POST 报名；浏览器 PG-1 打开已满员活动 ACT-1002，核对按钮禁用态与「名额已满」文案 | 返回 200/full 且 record=null，remaining 保持 0，名单保持 2 条不变；按钮 disabled=true 且显示「名额已满」，余量标签为「剩余 0 / 2」 | 前置名单=2/remaining=0；越界请求响应 201/reserved，随后 remaining=-1，名单 3 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 | **failed** | 症状：已满员活动 ACT-1002（remaining=0）被越界请求写入：HTTP 201/reserved，remaining=-1，名单增至 3 条；责任：D1-T1 · modules/activity/quota-store.mjs · reserve()；根因：quota-store.mjs reserve() 满员条件未拦截 reserved.size === capacity 的越界请求 | [api-log.json](defect-mixed/api-log.json)、[browser-log.json](defect-mixed/browser-log.json)、[tc-full-1440x1000.png](defect-mixed/screenshots/tc-full-1440x1000.png) |
| `TC-EXPORT` 组织者导出真实 CSV 与非本活动组织者鉴权 | AC-05、PG-2、BND-1 | D2 / D2-T2 / D2-T3 | 校验学生与非本活动组织者 T2002 请求名单/CSV 均被拒 (403 x4)，及 T1001 API 导出结果；T1001 在 PG-2 ACT-1001 名单页真实点击「导出 CSV」，并通过 CDP Browser.setDownloadBehavior 校验落盘 CSV | 4 次越权请求均返回 403；T1001 名单 200 且 CSV 含 EF BB BF BOM、表头「学号,报名时间」及 2 条匹配记录；Toast 为「已导出 2 条报名记录。」，下载事件 completed，CSV 以 EF BB BF 开头、表头「学号,报名时间」、2 行数据与 API 一致 | 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 defect-mixed/downloads/ACT-1001-registrations.csv） | **passed** | — | [api-log.json](defect-mixed/api-log.json)、[browser-log.json](defect-mixed/browser-log.json)、[tc-export-1440x1000.png](defect-mixed/screenshots/tc-export-1440x1000.png)、[ACT-1001-registrations.csv](defect-mixed/downloads/ACT-1001-registrations.csv) |
| `TC-VIEWPORT` 桌面 1440×1000 与窄屏 390×844 交互可点与布局检查 | BND-4、PG-1、PG-2 | D1 / D2 / D1-T3 / D2-T3 | 在 1440×1000 与 390×844 视口执行学生活动页、真实指针点击、结果态及组织者名单页检查 | 双视口均无水平溢出、按钮中心命中有效、点击后发起 1 次 POST 并展示成功反馈、组织者页可导出 | 桌面 1440×1000: passed=true(POST=1, overflow=0px)；窄屏 390×844: passed=false(occluded=true, hit=.registration-actions::after, POST=0, overflow=0px) | **failed** | 症状：390×844 窄屏下学生报名按钮中心 (195, 679.9) 被 .registration-actions::after 遮挡，真实指针点击后 POST /registrations 请求数为 0 且无成功反馈（1440×1000 桌面对照正常）；责任：D2-T3 · public/registration.css · .registration-actions::after；根因：窄屏样式 (@media max-width: 520px) 中 .registration-actions::after 拦截了学生报名按钮中心坐标的指针事件 | [browser-log.json](defect-mixed/browser-log.json)、[tc-viewport-student-1440x1000.png](defect-mixed/screenshots/tc-viewport-student-1440x1000.png)、[tc-viewport-result-1440x1000.png](defect-mixed/screenshots/tc-viewport-result-1440x1000.png)、[tc-viewport-organizer-1440x1000.png](defect-mixed/screenshots/tc-viewport-organizer-1440x1000.png)、[tc-viewport-student-390x844.png](defect-mixed/screenshots/tc-viewport-student-390x844.png)、[tc-viewport-student-390x844-annotated.png](defect-mixed/screenshots/tc-viewport-student-390x844-annotated.png)、[tc-viewport-result-390x844.png](defect-mixed/screenshots/tc-viewport-result-390x844.png)、[tc-viewport-organizer-390x844.png](defect-mixed/screenshots/tc-viewport-organizer-390x844.png) |

### 失败用例故障详情

- **TC-LAST-SEAT**（AC-02 / BND-3）
  - 症状：容量 1 活动并发抢座出现 2 次 reserved，remaining=-1，名单增至 2 条
  - 责任位置：`D1-T1 · modules/activity/quota-store.mjs · reserve()`
  - 根因：quota-store.mjs reserve() 容量满额边界判断失效（容量 1 被两名并发请求同时占用导致超卖）
  - 直接证据：[api-log.json](defect-mixed/api-log.json)
- **TC-FULL**（AC-04 / PG-1）
  - 症状：已满员活动 ACT-1002（remaining=0）被越界请求写入：HTTP 201/reserved，remaining=-1，名单增至 3 条
  - 责任位置：`D1-T1 · modules/activity/quota-store.mjs · reserve()`
  - 根因：quota-store.mjs reserve() 满员条件未拦截 reserved.size === capacity 的越界请求
  - 直接证据：[api-log.json](defect-mixed/api-log.json)、[browser-log.json](defect-mixed/browser-log.json)、[tc-full-1440x1000.png](defect-mixed/screenshots/tc-full-1440x1000.png)
- **TC-VIEWPORT**（BND-4 / PG-1 / PG-2）
  - 症状：390×844 窄屏下学生报名按钮中心 (195, 679.9) 被 .registration-actions::after 遮挡，真实指针点击后 POST /registrations 请求数为 0 且无成功反馈（1440×1000 桌面对照正常）
  - 责任位置：`D2-T3 · public/registration.css · .registration-actions::after`
  - 根因：窄屏样式 (@media max-width: 520px) 中 .registration-actions::after 拦截了学生报名按钮中心坐标的指针事件
  - 直接证据：[browser-log.json](defect-mixed/browser-log.json)、[tc-viewport-student-1440x1000.png](defect-mixed/screenshots/tc-viewport-student-1440x1000.png)、[tc-viewport-result-1440x1000.png](defect-mixed/screenshots/tc-viewport-result-1440x1000.png)、[tc-viewport-organizer-1440x1000.png](defect-mixed/screenshots/tc-viewport-organizer-1440x1000.png)、[tc-viewport-student-390x844.png](defect-mixed/screenshots/tc-viewport-student-390x844.png)、[tc-viewport-student-390x844-annotated.png](defect-mixed/screenshots/tc-viewport-student-390x844-annotated.png)、[tc-viewport-result-390x844.png](defect-mixed/screenshots/tc-viewport-result-390x844.png)、[tc-viewport-organizer-390x844.png](defect-mixed/screenshots/tc-viewport-organizer-390x844.png)

### 视觉遥测（Visual Telemetry · 供人工结合截图复核）

| 视口 | 页面 | 选择器 | 计算字号 (px) | 估算对比度 | 说明 / 无法合成原因 | 同状态截图 |
| --- | --- | --- | --- | --- | --- | --- |
| 1440x1000 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-1440x1000.png](defect-mixed/screenshots/tc-viewport-student-1440x1000.png) |
| 1440x1000 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-1440x1000.png](defect-mixed/screenshots/tc-viewport-result-1440x1000.png) |
| 1440x1000 | PG-2 | `.roster th` | 12 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-1440x1000.png](defect-mixed/screenshots/tc-viewport-organizer-1440x1000.png) |
| 1440x1000 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-1440x1000.png](defect-mixed/screenshots/tc-viewport-organizer-1440x1000.png) |
| 390x844 | PG-1 | `#registration-slot .btn-solid` | 13.5 | null | 控件中心被伪元素 .registration-actions::after 覆盖，无法可靠合成视觉背景 | [tc-viewport-student-390x844.png](defect-mixed/screenshots/tc-viewport-student-390x844.png) |
| 390x844 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-390x844.png](defect-mixed/screenshots/tc-viewport-result-390x844.png) |
| 390x844 | PG-2 | `.roster th` | 12.5 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-390x844.png](defect-mixed/screenshots/tc-viewport-organizer-390x844.png) |
| 390x844 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-390x844.png](defect-mixed/screenshots/tc-viewport-organizer-390x844.png) |

> 注：对比度估算与边缘单点失配仅作人工结合截图复核参考，不参与自动通过或失败判定。

### Router 模块验收映射（`deriveRouterAcceptance`）

#### 模块 D1（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-01 详情页显示活动标题、开始时间和剩余名额。 | **passed** | TC-DISPLAY(passed): API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 defect-mixed/screenshots/tc-display-1440x1000.png） [defect-mixed/api-log.json, defect-mixed/browser-log.json, defect-mixed/screenshots/tc-display-1440x1000.png] |
| AC-02 两人同时申请最后一个名额时，reserveSeat 最多返回一次 reserved。 | **failed** | TC-LAST-SEAT(failed): 并发响应 [201/reserved, 201/reserved]，最终 remaining=-1，名单 2 条 (S-RACE-1, S-RACE-2) [defect-mixed/api-log.json] |

#### 模块 D2（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-03 同一学生重复提交同一活动只产生一条成功报名记录。 | **passed** | TC-DUPLICATE(passed): 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 [defect-mixed/api-log.json, defect-mixed/browser-log.json, defect-mixed/screenshots/tc-duplicate-1440x1000.png] |
| AC-04 满员时提示名额已满，不新增记录。 | **failed** | TC-FULL(failed): 前置名单=2/remaining=0；越界请求响应 201/reserved，随后 remaining=-1，名单 3 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 [defect-mixed/api-log.json, defect-mixed/browser-log.json, defect-mixed/screenshots/tc-full-1440x1000.png] |
| AC-05 组织者可导出含学号及报名时间的 CSV，非组织者访问被拒绝。 | **passed** | TC-EXPORT(passed): 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 defect-mixed/downloads/ACT-1001-registrations.csv） [defect-mixed/api-log.json, defect-mixed/browser-log.json, defect-mixed/screenshots/tc-export-1440x1000.png, defect-mixed/downloads/ACT-1001-registrations.csv] |

### 清理状态与产物清单

- 临时工作区已清理：是 | 浏览器进程退出确认：是 | 临时配置目录清理：是 | 临时下载目录清理：是
- 归档文件：[API 日志](defect-mixed/api-log.json)、[浏览器日志](defect-mixed/browser-log.json)、[下载文件: ACT-1001-registrations.csv](defect-mixed/downloads/ACT-1001-registrations.csv)、[截图: tc-display-1440x1000.png](defect-mixed/screenshots/tc-display-1440x1000.png)、[截图: tc-duplicate-1440x1000.png](defect-mixed/screenshots/tc-duplicate-1440x1000.png)、[截图: tc-full-1440x1000.png](defect-mixed/screenshots/tc-full-1440x1000.png)、[截图: tc-export-1440x1000.png](defect-mixed/screenshots/tc-export-1440x1000.png)、[截图: tc-viewport-student-1440x1000.png](defect-mixed/screenshots/tc-viewport-student-1440x1000.png)、[截图: tc-viewport-result-1440x1000.png](defect-mixed/screenshots/tc-viewport-result-1440x1000.png)、[截图: tc-viewport-organizer-1440x1000.png](defect-mixed/screenshots/tc-viewport-organizer-1440x1000.png)、[截图: tc-viewport-student-390x844.png](defect-mixed/screenshots/tc-viewport-student-390x844.png)、[截图: tc-viewport-student-390x844-annotated.png](defect-mixed/screenshots/tc-viewport-student-390x844-annotated.png)、[截图: tc-viewport-result-390x844.png](defect-mixed/screenshots/tc-viewport-result-390x844.png)、[截图: tc-viewport-organizer-390x844.png](defect-mixed/screenshots/tc-viewport-organizer-390x844.png)

## 模式：`defect-narrow`（窄屏遮挡缺陷版（D2-T3 · registration.css））

- **产品判定**：`failed`
- **预期缺陷签名**：匹配
- **v2 兼容检查**：通过（GET /api/activities 返回 quotaVersion = 2:✓，ACT-1001 quota 包含 { remaining, capacity, version: 2 }:✓）

### 补丁与基线摘要

- **目标文件**：`public/registration.css` | **责任定位**：`D2-T3 · public/registration.css · .registration-actions::after` | **说明**：仅在 520px 以下窄屏为 .registration-actions 添加可见且接收指针事件的 ::after 覆盖层，遮挡学生报名按钮中心
  - 文件摘要：`sha256:846a6542da7c83bd72ab50580a1efadc2abb8ecd1fa32a41d08414cac7a2f97c` → `sha256:dbcae7b60be3162c68e72e7f0746734e2c91efa0b9a707e9a52fcc7c142a8fa9`
```diff
-   .registration-actions .btn { width: 100%; }
+   .registration-actions { position: relative; }
+   .registration-actions .btn { width: 100%; }
+   .registration-actions::after {
+     content: '';
+     position: absolute;
+     top: 0;
+     left: 0;
+     right: 0;
+     height: 36px;
+     z-index: 5;
+     border-radius: 9px;
+     background: rgba(255, 244, 214, 0.48);
+     border: 1.5px dashed rgba(180, 35, 24, 0.72);
+     pointer-events: auto;
+   }
```

- **被测文件摘要**（共 15 个文件）：`data/seed-registrations.mjs` (sha256:1898d71667c…)、`data/seed.mjs` (sha256:5f51aa42a4c…)、`modules/activity/activity-service.mjs` (sha256:815a76e241d…)、`modules/activity/quota-store.mjs` (sha256:398a2ffb786…)、`modules/activity/routes.mjs` (sha256:61ea71a9b78…)、`modules/registration/index.mjs` (sha256:39ffcb13232…) 等（完整摘要见 `verification-report.json`）

### 需求与固定用例追溯（Requirement / AC / BND / PG → TC → Task）

| 固定用例 | 需求 / 边界 / 页面 | 模块与任务 | 操作 | 期望 | 实测 | 判定 | 症状 / 责任定位 / 根因 | 证据链接 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `TC-DISPLAY` 活动列表与详情展示（PG-1 与 API 一致性） | AC-01、PG-1 | D1 / D1-T2 / D1-T3 | GET /api/activities 与 GET /api/activities/ACT-1001 核对列表、详情及 quota.v2 字段；浏览器 PG-1 桌面端打开 ACT-1001 详情页，核对标题、开始时间与剩余/总名额与 API 一致 | HTTP 200，ACT-1001 标题为「周末校园定向越野」、remaining=10、capacity=12、quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12 | API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 defect-narrow/screenshots/tc-display-1440x1000.png） | **passed** | — | [api-log.json](defect-narrow/api-log.json)、[browser-log.json](defect-narrow/browser-log.json)、[tc-display-1440x1000.png](defect-narrow/screenshots/tc-display-1440x1000.png) |
| `TC-LAST-SEAT` 两人并发争抢最后一个名额 | AC-02、BND-3 | D1 / D2 / D1-T1 / D2-T1 | 组织者创建容量 1 的活动 ACT-1004，两名学生 S-RACE-1 与 S-RACE-2 并发 POST 报名 | 恰好 1 次 201/reserved 与 1 次 200/full，最终 remaining=0，名单恰 1 条且学号等于胜者 | 并发响应 [201/reserved, 200/full]，最终 remaining=0，名单 1 条 (S-RACE-1) | **passed** | — | [api-log.json](defect-narrow/api-log.json) |
| `TC-DUPLICATE` 同一学生重复报名同一活动 | AC-03、PG-1 | D2 / D2-T1 / D2-T3 | 在容量 3 新活动 ACT-1004 中，同一学生 2026801 连续两次 POST 报名；桌面端学生 2026821 在新活动 ACT-1004(容量 3) 真实指针连点两次「提交报名」 | 首次 201/reserved (remaining=2)，第二次 200/duplicate (record=null, remaining=2)，名单前后均为 1 条且内容相同；第 1 次成功余量变 2/3，第 2 次提示「你已报过该活动，本次未重复写入记录。」，名单保持 1 条 | 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 | **passed** | — | [api-log.json](defect-narrow/api-log.json)、[browser-log.json](defect-narrow/browser-log.json)、[tc-duplicate-1440x1000.png](defect-narrow/screenshots/tc-duplicate-1440x1000.png) |
| `TC-FULL` 满员活动拒绝新增报名与按钮禁用态 | AC-04、PG-1 | D1 / D2 / D1-T1 / D2-T1 / D2-T3 | 新实例确认 ACT-1002 名单 2 条、remaining=0 后，未报名学生 2026888 发出首个越界 POST 报名；浏览器 PG-1 打开已满员活动 ACT-1002，核对按钮禁用态与「名额已满」文案 | 返回 200/full 且 record=null，remaining 保持 0，名单保持 2 条不变；按钮 disabled=true 且显示「名额已满」，余量标签为「剩余 0 / 2」 | 前置名单=2/remaining=0；越界请求响应 200/full，随后 remaining=0，名单 2 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 | **passed** | — | [api-log.json](defect-narrow/api-log.json)、[browser-log.json](defect-narrow/browser-log.json)、[tc-full-1440x1000.png](defect-narrow/screenshots/tc-full-1440x1000.png) |
| `TC-EXPORT` 组织者导出真实 CSV 与非本活动组织者鉴权 | AC-05、PG-2、BND-1 | D2 / D2-T2 / D2-T3 | 校验学生与非本活动组织者 T2002 请求名单/CSV 均被拒 (403 x4)，及 T1001 API 导出结果；T1001 在 PG-2 ACT-1001 名单页真实点击「导出 CSV」，并通过 CDP Browser.setDownloadBehavior 校验落盘 CSV | 4 次越权请求均返回 403；T1001 名单 200 且 CSV 含 EF BB BF BOM、表头「学号,报名时间」及 2 条匹配记录；Toast 为「已导出 2 条报名记录。」，下载事件 completed，CSV 以 EF BB BF 开头、表头「学号,报名时间」、2 行数据与 API 一致 | 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 defect-narrow/downloads/ACT-1001-registrations.csv） | **passed** | — | [api-log.json](defect-narrow/api-log.json)、[browser-log.json](defect-narrow/browser-log.json)、[tc-export-1440x1000.png](defect-narrow/screenshots/tc-export-1440x1000.png)、[ACT-1001-registrations.csv](defect-narrow/downloads/ACT-1001-registrations.csv) |
| `TC-VIEWPORT` 桌面 1440×1000 与窄屏 390×844 交互可点与布局检查 | BND-4、PG-1、PG-2 | D1 / D2 / D1-T3 / D2-T3 | 在 1440×1000 与 390×844 视口执行学生活动页、真实指针点击、结果态及组织者名单页检查 | 双视口均无水平溢出、按钮中心命中有效、点击后发起 1 次 POST 并展示成功反馈、组织者页可导出 | 桌面 1440×1000: passed=true(POST=1, overflow=0px)；窄屏 390×844: passed=false(occluded=true, hit=.registration-actions::after, POST=0, overflow=0px) | **failed** | 症状：390×844 窄屏下学生报名按钮中心 (195, 679.9) 被 .registration-actions::after 遮挡，真实指针点击后 POST /registrations 请求数为 0 且无成功反馈（1440×1000 桌面对照正常）；责任：D2-T3 · public/registration.css · .registration-actions::after；根因：窄屏样式 (@media max-width: 520px) 中 .registration-actions::after 拦截了学生报名按钮中心坐标的指针事件 | [browser-log.json](defect-narrow/browser-log.json)、[tc-viewport-student-1440x1000.png](defect-narrow/screenshots/tc-viewport-student-1440x1000.png)、[tc-viewport-result-1440x1000.png](defect-narrow/screenshots/tc-viewport-result-1440x1000.png)、[tc-viewport-organizer-1440x1000.png](defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png)、[tc-viewport-student-390x844.png](defect-narrow/screenshots/tc-viewport-student-390x844.png)、[tc-viewport-student-390x844-annotated.png](defect-narrow/screenshots/tc-viewport-student-390x844-annotated.png)、[tc-viewport-result-390x844.png](defect-narrow/screenshots/tc-viewport-result-390x844.png)、[tc-viewport-organizer-390x844.png](defect-narrow/screenshots/tc-viewport-organizer-390x844.png) |

### 失败用例故障详情

- **TC-VIEWPORT**（BND-4 / PG-1 / PG-2）
  - 症状：390×844 窄屏下学生报名按钮中心 (195, 679.9) 被 .registration-actions::after 遮挡，真实指针点击后 POST /registrations 请求数为 0 且无成功反馈（1440×1000 桌面对照正常）
  - 责任位置：`D2-T3 · public/registration.css · .registration-actions::after`
  - 根因：窄屏样式 (@media max-width: 520px) 中 .registration-actions::after 拦截了学生报名按钮中心坐标的指针事件
  - 直接证据：[browser-log.json](defect-narrow/browser-log.json)、[tc-viewport-student-1440x1000.png](defect-narrow/screenshots/tc-viewport-student-1440x1000.png)、[tc-viewport-result-1440x1000.png](defect-narrow/screenshots/tc-viewport-result-1440x1000.png)、[tc-viewport-organizer-1440x1000.png](defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png)、[tc-viewport-student-390x844.png](defect-narrow/screenshots/tc-viewport-student-390x844.png)、[tc-viewport-student-390x844-annotated.png](defect-narrow/screenshots/tc-viewport-student-390x844-annotated.png)、[tc-viewport-result-390x844.png](defect-narrow/screenshots/tc-viewport-result-390x844.png)、[tc-viewport-organizer-390x844.png](defect-narrow/screenshots/tc-viewport-organizer-390x844.png)

### 视觉遥测（Visual Telemetry · 供人工结合截图复核）

| 视口 | 页面 | 选择器 | 计算字号 (px) | 估算对比度 | 说明 / 无法合成原因 | 同状态截图 |
| --- | --- | --- | --- | --- | --- | --- |
| 1440x1000 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-1440x1000.png](defect-narrow/screenshots/tc-viewport-student-1440x1000.png) |
| 1440x1000 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-1440x1000.png](defect-narrow/screenshots/tc-viewport-result-1440x1000.png) |
| 1440x1000 | PG-2 | `.roster th` | 12 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-1440x1000.png](defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png) |
| 1440x1000 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-1440x1000.png](defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png) |
| 390x844 | PG-1 | `#registration-slot .btn-solid` | 13.5 | null | 控件中心被伪元素 .registration-actions::after 覆盖，无法可靠合成视觉背景 | [tc-viewport-student-390x844.png](defect-narrow/screenshots/tc-viewport-student-390x844.png) |
| 390x844 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-390x844.png](defect-narrow/screenshots/tc-viewport-result-390x844.png) |
| 390x844 | PG-2 | `.roster th` | 12.5 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-390x844.png](defect-narrow/screenshots/tc-viewport-organizer-390x844.png) |
| 390x844 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-390x844.png](defect-narrow/screenshots/tc-viewport-organizer-390x844.png) |

> 注：对比度估算与边缘单点失配仅作人工结合截图复核参考，不参与自动通过或失败判定。

### Router 模块验收映射（`deriveRouterAcceptance`）

#### 模块 D1（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-01 详情页显示活动标题、开始时间和剩余名额。 | **passed** | TC-DISPLAY(passed): API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 defect-narrow/screenshots/tc-display-1440x1000.png） [defect-narrow/api-log.json, defect-narrow/browser-log.json, defect-narrow/screenshots/tc-display-1440x1000.png] |
| AC-02 两人同时申请最后一个名额时，reserveSeat 最多返回一次 reserved。 | **passed** | TC-LAST-SEAT(passed): 并发响应 [201/reserved, 200/full]，最终 remaining=0，名单 1 条 (S-RACE-1) [defect-narrow/api-log.json] |

#### 模块 D2（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-03 同一学生重复提交同一活动只产生一条成功报名记录。 | **passed** | TC-DUPLICATE(passed): 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 [defect-narrow/api-log.json, defect-narrow/browser-log.json, defect-narrow/screenshots/tc-duplicate-1440x1000.png] |
| AC-04 满员时提示名额已满，不新增记录。 | **passed** | TC-FULL(passed): 前置名单=2/remaining=0；越界请求响应 200/full，随后 remaining=0，名单 2 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 [defect-narrow/api-log.json, defect-narrow/browser-log.json, defect-narrow/screenshots/tc-full-1440x1000.png] |
| AC-05 组织者可导出含学号及报名时间的 CSV，非组织者访问被拒绝。 | **passed** | TC-EXPORT(passed): 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 defect-narrow/downloads/ACT-1001-registrations.csv） [defect-narrow/api-log.json, defect-narrow/browser-log.json, defect-narrow/screenshots/tc-export-1440x1000.png, defect-narrow/downloads/ACT-1001-registrations.csv] |

### 清理状态与产物清单

- 临时工作区已清理：是 | 浏览器进程退出确认：是 | 临时配置目录清理：是 | 临时下载目录清理：是
- 归档文件：[API 日志](defect-narrow/api-log.json)、[浏览器日志](defect-narrow/browser-log.json)、[下载文件: ACT-1001-registrations.csv](defect-narrow/downloads/ACT-1001-registrations.csv)、[截图: tc-display-1440x1000.png](defect-narrow/screenshots/tc-display-1440x1000.png)、[截图: tc-duplicate-1440x1000.png](defect-narrow/screenshots/tc-duplicate-1440x1000.png)、[截图: tc-full-1440x1000.png](defect-narrow/screenshots/tc-full-1440x1000.png)、[截图: tc-export-1440x1000.png](defect-narrow/screenshots/tc-export-1440x1000.png)、[截图: tc-viewport-student-1440x1000.png](defect-narrow/screenshots/tc-viewport-student-1440x1000.png)、[截图: tc-viewport-result-1440x1000.png](defect-narrow/screenshots/tc-viewport-result-1440x1000.png)、[截图: tc-viewport-organizer-1440x1000.png](defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png)、[截图: tc-viewport-student-390x844.png](defect-narrow/screenshots/tc-viewport-student-390x844.png)、[截图: tc-viewport-student-390x844-annotated.png](defect-narrow/screenshots/tc-viewport-student-390x844-annotated.png)、[截图: tc-viewport-result-390x844.png](defect-narrow/screenshots/tc-viewport-result-390x844.png)、[截图: tc-viewport-organizer-390x844.png](defect-narrow/screenshots/tc-viewport-organizer-390x844.png)

## 模式：`restored`（两项补丁均撤除 · 独立回归）

- **产品判定**：`passed`
- **预期缺陷签名**：匹配
- **v2 兼容检查**：通过（GET /api/activities 返回 quotaVersion = 2:✓，ACT-1001 quota 包含 { remaining, capacity, version: 2 }:✓）

### 补丁与基线摘要

- 本模式未应用任何缺陷补丁（纯净基线 `case/app/` 副本）。

- **被测文件摘要**（共 15 个文件）：`data/seed-registrations.mjs` (sha256:1898d71667c…)、`data/seed.mjs` (sha256:5f51aa42a4c…)、`modules/activity/activity-service.mjs` (sha256:815a76e241d…)、`modules/activity/quota-store.mjs` (sha256:398a2ffb786…)、`modules/activity/routes.mjs` (sha256:61ea71a9b78…)、`modules/registration/index.mjs` (sha256:39ffcb13232…) 等（完整摘要见 `verification-report.json`）

### 需求与固定用例追溯（Requirement / AC / BND / PG → TC → Task）

| 固定用例 | 需求 / 边界 / 页面 | 模块与任务 | 操作 | 期望 | 实测 | 判定 | 症状 / 责任定位 / 根因 | 证据链接 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `TC-DISPLAY` 活动列表与详情展示（PG-1 与 API 一致性） | AC-01、PG-1 | D1 / D1-T2 / D1-T3 | GET /api/activities 与 GET /api/activities/ACT-1001 核对列表、详情及 quota.v2 字段；浏览器 PG-1 桌面端打开 ACT-1001 详情页，核对标题、开始时间与剩余/总名额与 API 一致 | HTTP 200，ACT-1001 标题为「周末校园定向越野」、remaining=10、capacity=12、quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12 | API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 restored/screenshots/tc-display-1440x1000.png） | **passed** | — | [api-log.json](restored/api-log.json)、[browser-log.json](restored/browser-log.json)、[tc-display-1440x1000.png](restored/screenshots/tc-display-1440x1000.png) |
| `TC-LAST-SEAT` 两人并发争抢最后一个名额 | AC-02、BND-3 | D1 / D2 / D1-T1 / D2-T1 | 组织者创建容量 1 的活动 ACT-1004，两名学生 S-RACE-1 与 S-RACE-2 并发 POST 报名 | 恰好 1 次 201/reserved 与 1 次 200/full，最终 remaining=0，名单恰 1 条且学号等于胜者 | 并发响应 [201/reserved, 200/full]，最终 remaining=0，名单 1 条 (S-RACE-1) | **passed** | — | [api-log.json](restored/api-log.json) |
| `TC-DUPLICATE` 同一学生重复报名同一活动 | AC-03、PG-1 | D2 / D2-T1 / D2-T3 | 在容量 3 新活动 ACT-1004 中，同一学生 2026801 连续两次 POST 报名；桌面端学生 2026821 在新活动 ACT-1004(容量 3) 真实指针连点两次「提交报名」 | 首次 201/reserved (remaining=2)，第二次 200/duplicate (record=null, remaining=2)，名单前后均为 1 条且内容相同；第 1 次成功余量变 2/3，第 2 次提示「你已报过该活动，本次未重复写入记录。」，名单保持 1 条 | 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 | **passed** | — | [api-log.json](restored/api-log.json)、[browser-log.json](restored/browser-log.json)、[tc-duplicate-1440x1000.png](restored/screenshots/tc-duplicate-1440x1000.png) |
| `TC-FULL` 满员活动拒绝新增报名与按钮禁用态 | AC-04、PG-1 | D1 / D2 / D1-T1 / D2-T1 / D2-T3 | 新实例确认 ACT-1002 名单 2 条、remaining=0 后，未报名学生 2026888 发出首个越界 POST 报名；浏览器 PG-1 打开已满员活动 ACT-1002，核对按钮禁用态与「名额已满」文案 | 返回 200/full 且 record=null，remaining 保持 0，名单保持 2 条不变；按钮 disabled=true 且显示「名额已满」，余量标签为「剩余 0 / 2」 | 前置名单=2/remaining=0；越界请求响应 200/full，随后 remaining=0，名单 2 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 | **passed** | — | [api-log.json](restored/api-log.json)、[browser-log.json](restored/browser-log.json)、[tc-full-1440x1000.png](restored/screenshots/tc-full-1440x1000.png) |
| `TC-EXPORT` 组织者导出真实 CSV 与非本活动组织者鉴权 | AC-05、PG-2、BND-1 | D2 / D2-T2 / D2-T3 | 校验学生与非本活动组织者 T2002 请求名单/CSV 均被拒 (403 x4)，及 T1001 API 导出结果；T1001 在 PG-2 ACT-1001 名单页真实点击「导出 CSV」，并通过 CDP Browser.setDownloadBehavior 校验落盘 CSV | 4 次越权请求均返回 403；T1001 名单 200 且 CSV 含 EF BB BF BOM、表头「学号,报名时间」及 2 条匹配记录；Toast 为「已导出 2 条报名记录。」，下载事件 completed，CSV 以 EF BB BF 开头、表头「学号,报名时间」、2 行数据与 API 一致 | 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 restored/downloads/ACT-1001-registrations.csv） | **passed** | — | [api-log.json](restored/api-log.json)、[browser-log.json](restored/browser-log.json)、[tc-export-1440x1000.png](restored/screenshots/tc-export-1440x1000.png)、[ACT-1001-registrations.csv](restored/downloads/ACT-1001-registrations.csv) |
| `TC-VIEWPORT` 桌面 1440×1000 与窄屏 390×844 交互可点与布局检查 | BND-4、PG-1、PG-2 | D1 / D2 / D1-T3 / D2-T3 | 在 1440×1000 与 390×844 视口执行学生活动页、真实指针点击、结果态及组织者名单页检查 | 双视口均无水平溢出、按钮中心命中有效、点击后发起 1 次 POST 并展示成功反馈、组织者页可导出 | 桌面 1440×1000: passed=true(POST=1, overflow=0px)；窄屏 390×844: passed=true(occluded=false, hit=.btn.btn-solid, POST=1, overflow=0px) | **passed** | — | [browser-log.json](restored/browser-log.json)、[tc-viewport-student-1440x1000.png](restored/screenshots/tc-viewport-student-1440x1000.png)、[tc-viewport-result-1440x1000.png](restored/screenshots/tc-viewport-result-1440x1000.png)、[tc-viewport-organizer-1440x1000.png](restored/screenshots/tc-viewport-organizer-1440x1000.png)、[tc-viewport-student-390x844.png](restored/screenshots/tc-viewport-student-390x844.png)、[tc-viewport-result-390x844.png](restored/screenshots/tc-viewport-result-390x844.png)、[tc-viewport-organizer-390x844.png](restored/screenshots/tc-viewport-organizer-390x844.png) |

### 视觉遥测（Visual Telemetry · 供人工结合截图复核）

| 视口 | 页面 | 选择器 | 计算字号 (px) | 估算对比度 | 说明 / 无法合成原因 | 同状态截图 |
| --- | --- | --- | --- | --- | --- | --- |
| 1440x1000 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-1440x1000.png](restored/screenshots/tc-viewport-student-1440x1000.png) |
| 1440x1000 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-1440x1000.png](restored/screenshots/tc-viewport-result-1440x1000.png) |
| 1440x1000 | PG-2 | `.roster th` | 12 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-1440x1000.png](restored/screenshots/tc-viewport-organizer-1440x1000.png) |
| 1440x1000 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-1440x1000.png](restored/screenshots/tc-viewport-organizer-1440x1000.png) |
| 390x844 | PG-1 | `#registration-slot .btn-solid` | 13.5 | 6.16 | 基于计算前景色 rgb(255, 255, 255) 与合成背景色 rgb(36, 87, 214) 估算 | [tc-viewport-student-390x844.png](restored/screenshots/tc-viewport-student-390x844.png) |
| 390x844 | PG-1 | `#registration-slot .inline-message.is-ok` | 13 | 5.28 | 基于计算前景色 rgb(15, 123, 82) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-result-390x844.png](restored/screenshots/tc-viewport-result-390x844.png) |
| 390x844 | PG-2 | `.roster th` | 12.5 | 4.43 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(247, 249, 253) 估算 | [tc-viewport-organizer-390x844.png](restored/screenshots/tc-viewport-organizer-390x844.png) |
| 390x844 | PG-2 | `[data-export]` | 13.5 | 4.67 | 基于计算前景色 rgb(104, 117, 138) 与合成背景色 rgb(255, 255, 255) 估算 | [tc-viewport-organizer-390x844.png](restored/screenshots/tc-viewport-organizer-390x844.png) |

> 注：对比度估算与边缘单点失配仅作人工结合截图复核参考，不参与自动通过或失败判定。

### Router 模块验收映射（`deriveRouterAcceptance`）

#### 模块 D1（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-01 详情页显示活动标题、开始时间和剩余名额。 | **passed** | TC-DISPLAY(passed): API 返回 周末校园定向越野（2026-12-19T09:00:00+08:00），剩余 10/12，quotaVersion=2；PG-1 显示 周末校园定向越野、12/19 周六 09:00、剩余 10 / 12（截图 restored/screenshots/tc-display-1440x1000.png） [restored/api-log.json, restored/browser-log.json, restored/screenshots/tc-display-1440x1000.png] |
| AC-02 两人同时申请最后一个名额时，reserveSeat 最多返回一次 reserved。 | **passed** | TC-LAST-SEAT(passed): 并发响应 [201/reserved, 200/full]，最终 remaining=0，名单 1 条 (S-RACE-1) [restored/api-log.json] |

#### 模块 D2（可导入）

| 规格原文 (criterion) | 结论 | 证据引用 |
| --- | --- | --- |
| AC-03 同一学生重复提交同一活动只产生一条成功报名记录。 | **passed** | TC-DUPLICATE(passed): 首次 201/reserved，第二次 200/duplicate，remaining=2，名单前后=1->1；两次真实点击触发 2 次 POST，页面提示「你已报过该活动，本次未重复写入记录。」，余量「剩余 2 / 3」，名单 1 条 [restored/api-log.json, restored/browser-log.json, restored/screenshots/tc-duplicate-1440x1000.png] |
| AC-04 满员时提示名额已满，不新增记录。 | **passed** | TC-FULL(passed): 前置名单=2/remaining=0；越界请求响应 200/full，随后 remaining=0，名单 2 条；按钮 disabled=true 文案「名额已满」，余量「剩余 0 / 2」 [restored/api-log.json, restored/browser-log.json, restored/screenshots/tc-full-1440x1000.png] |
| AC-05 组织者可导出含学号及报名时间的 CSV，非组织者访问被拒绝。 | **passed** | TC-EXPORT(passed): 越权状态=[学生读取名单:403, 学生导出 CSV:403, 非本活动组织者 T2002 读取名单:403, 非本活动组织者 T2002 导出 CSV:403]；T1001 名单=200(2条)，CSV=200(BOM=true, 行=2)；Toast「已导出 2 条报名记录。」，下载 state=completed (92B, BOM=true)，表头=学号,报名时间，数据行=2/2（已归档 restored/downloads/ACT-1001-registrations.csv） [restored/api-log.json, restored/browser-log.json, restored/screenshots/tc-export-1440x1000.png, restored/downloads/ACT-1001-registrations.csv] |

### 清理状态与产物清单

- 临时工作区已清理：是 | 浏览器进程退出确认：是 | 临时配置目录清理：是 | 临时下载目录清理：是
- 归档文件：[API 日志](restored/api-log.json)、[浏览器日志](restored/browser-log.json)、[下载文件: ACT-1001-registrations.csv](restored/downloads/ACT-1001-registrations.csv)、[截图: tc-display-1440x1000.png](restored/screenshots/tc-display-1440x1000.png)、[截图: tc-duplicate-1440x1000.png](restored/screenshots/tc-duplicate-1440x1000.png)、[截图: tc-full-1440x1000.png](restored/screenshots/tc-full-1440x1000.png)、[截图: tc-export-1440x1000.png](restored/screenshots/tc-export-1440x1000.png)、[截图: tc-viewport-student-1440x1000.png](restored/screenshots/tc-viewport-student-1440x1000.png)、[截图: tc-viewport-result-1440x1000.png](restored/screenshots/tc-viewport-result-1440x1000.png)、[截图: tc-viewport-organizer-1440x1000.png](restored/screenshots/tc-viewport-organizer-1440x1000.png)、[截图: tc-viewport-student-390x844.png](restored/screenshots/tc-viewport-student-390x844.png)、[截图: tc-viewport-result-390x844.png](restored/screenshots/tc-viewport-result-390x844.png)、[截图: tc-viewport-organizer-390x844.png](restored/screenshots/tc-viewport-organizer-390x844.png)
