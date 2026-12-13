# 5 号交给 6 号 · Review 与逐条核销

本交付面向 6 号（部署、总验收与组间对比）：工程根目录运行一条命令，即可离线重放同一轮评审，看到两条缺陷分别派发、复用局部回退、按条复验，并留下「第一条单独关闭时第二条仍待处理」以及「最终两条均通过」的记录。全程不修改 4 号及以前组员的被测应用与验证探针。

## 一键重放

```bat
:: Windows
Start-Review.cmd
```

```sh
:: 任意平台
node case/review/cli.mjs
node case/review/cli.mjs --escalate=DEF-02   :: 演练人工决策入口
node --test                                 :: 含本轮 9 项新测试，共 94 项
```

默认读取 4 号交付的 `case/records/verification/run-20261211-215820-65f6/verification-report.json`，默认输出到 `case/records/review/review-run-20261211-215820-65f6/`。可用 `--source`、`--out`、`--run-id` 改输入、输出和轮次编号。

| 退出码 | 含义 |
| --- | --- |
| `0` | 两条缺陷均已复验通过并关闭 |
| `1` | 仍有缺陷处于待处理或待人工决策 |
| `2` | 报告格式、参数或内部状态错误 |

## 输入与约定

- **规格基线**：`case/spec/campus.confirmed.json`（`SPEC-CAMPUS` `v1.0`），只读取报告里记录的编号与版本，不改写规格。
- **任务基线**：`case/dev/tasks.mjs` 的 `D1-T1`–`D2-T3`；跨模块交接 `D2-T1` 消费 `D1` 的名额存储，在 `case/review/arrangement.mjs` 中显式保留为依赖。
- **缺陷来源**：4 号报告中两个缺陷版的 `traceability[].fault`、`signature`、`evidencePaths`，以及 baseline 同 TC 的通过签名。
- **回退接口**：直接调用 `interaction.mjs` 的 `rollbackTask()` 与 `rollbackScope()`，回退编号沿用 `RB-<任务>-<序号>` 规则；事件经 `observability.mjs` 的 `ROLLBACK_EXECUTED` 留档，去掉随机事件号与时间戳后写入记录。
- **状态字段**：`detected / assigned / failed / passed / closed / needs_human_decision / waived`，逐条写入 `timeline[].statusAfter`。

## 两条缺陷与派发

| 编号 | 缺陷 | 派发任务 | 失败用例 | 回退范围 | 责任文件 |
| --- | --- | --- | --- | --- | --- |
| `DEF-01` | 最后一个名额被两人占用、满员仍可报名 | `D1-T1`（名额存储与原子占用） | `TC-LAST-SEAT`、`TC-FULL` | `D1-T2`、`D2-T1`、`D1-T3`、`D2-T2`、`D2-T3` | `modules/activity/quota-store.mjs` |
| `DEF-02` | 窄屏报名按钮被伪元素遮挡，真实点击未发出请求 | `D2-T3`（报名与名单页面） | `TC-VIEWPORT` | 无下游，仅目标实现失效 | `public/registration.css` |

`DEF-01` 的回退覆盖跨模块下游 `D2-T1`，与 3 号 CR1 的 `affectedModuleIds: ['D1','D2']` 一致；`DEF-02` 是叶子任务，回退只影响自己。两条回退的 `previewMatched` 均为 `true`，即预览范围与实际执行范围一致。

## 按条复验与结果摘要

复验以 4 号报告中 baseline 的真实签名为通过依据，逐用例比较：

- `DEF-01`：`TC-LAST-SEAT` 期望 `reservedCount=1, remaining=0, rosterCount=1`；`TC-FULL` 期望 `status=200, result=full, remaining=0, rosterCount=2`。
- `DEF-02`：`TC-VIEWPORT` 期望 `narrowOccluded=false, narrowRequestCount=1, narrowPassed=true`，桌面与 390×844 均可点击。

`result-summary.md` 含缺陷台账、局部回退表、逐条复验时间线、交接验收点和原始签名。默认轮次中：

1. 第 5 步单独关闭 `DEF-01`，此时 `DEF-02=assigned`（待处理）；
2. `DEF-02` 首轮复验仍失败、保持待处理，第二轮按基线签名复验通过；
3. 最终 `DEF-01=closed`、`DEF-02=closed`，`finalVerdict=passed`。

> 这里的「复验」是对 4 号实测证据的可重放判定：比较同一轮记录的失败签名与基线通过签名，不重新浏览器跑一遍。需要重新采集截图与日志时仍用 4 号的 `Start-Verify.cmd`。

## 人工决策入口

以下三种情况会把缺陷置为 `needs_human_decision`，不会自动关闭：

1. 同一缺陷连续 2 次复验失败（阈值 `MAX_FAILURES_BEFORE_HUMAN`）；
2. 复验结论为 `unclear`；
3. 4 号证据指向多个或缺失责任任务（`ownership=unclear`）。

人工通过台账 `decide(defectId, { decision, targetTask, reason, actor })` 做 `reassign`（改派）、`retry`（维持责任后重试）或 `waive`（带理由豁免）；决策必须写明理由，改派目标必须在任务基线内。命令行用 `--escalate=DEF-02` 可完整演练「转人工 → retry → 复验通过 → 关闭」。

## 产物清单

| 路径 | 说明 |
| --- | --- |
| `case/review/arrangement.mjs` | 由 3 号任务交接构建回退编排（依赖 + 批次） |
| `case/review/defects.mjs` | 读取 4 号报告，提取两条缺陷、责任任务与签名 |
| `case/review/ledger.mjs` | 台账状态机、派发、复用回退、按条复验、人工决策 |
| `case/review/replay.mjs` | 可重放同一轮评审的固定流程 |
| `case/review/report.mjs` | Markdown 结果摘要与控制台摘要 |
| `case/review/cli.mjs` | 命令行入口与产物落盘 |
| `test/review.test.mjs` | 9 项单测：提取、派发、回退复用、签名、人工决策、重放确定性 |
| `Start-Review.cmd` | Windows 双击入口 |
| `case/records/review/review-run-20261211-215820-65f6/` | 默认重放记录：`defect-ledger.json`、`result-summary.md`、`review-events.json` |
| `case/records/review/review-run-20261211-215820-65f6-human-decision/` | 人工决策演练记录 |

## 边界与交接检查

- 不修改 `case/app/`、`case/verify/`、`interaction.mjs`、`workflow.mjs`、`observability.mjs` 等既有模块；只用其公开函数与报告数据。
- 记录中的 `source.reportPath` 为相对路径，`result-summary.md` 零外链，整目录拷贝到离线机器可直接阅读。
- 交接自检：双击 `Start-Review.cmd` 返回 0；打开 `result-summary.md` 能找到「第 5 步单独关闭 DEF-01，其余 DEF-02=已派发（待处理）」与「最终 DEF-01=已关闭，DEF-02=已关闭」两行；`npm test` 全绿。
