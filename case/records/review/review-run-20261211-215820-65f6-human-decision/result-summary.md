# Review 与逐条核销 · 结果摘要

- 评审轮次：`review-run-20261211-215820-65f6-human-decision`
- 验收报告：`case/records/verification/run-20261211-215820-65f6/verification-report.json`（SPEC-CAMPUS v1.0）
- 最终判定：两条缺陷均通过并关闭
- 分类统计：代码缺陷 2/2，测试缺口 0/0，文档建议 0/0

## 缺陷台账

| 编号 | 分类 | 缺陷 | 派发任务 | 责任人 | 状态 | 证据 |
| --- | --- | --- | --- | --- | --- | --- |
| DEF-01 | 代码缺陷 | 名额边界被越过：最后一个名额可被两人占用且满员仍可报名 | D1-T1 | 活动管理 Worker · 名额存储 | 已关闭 | defect-quota/api-log.json、defect-quota/browser-log.json、defect-quota/screenshots/tc-full-1440x1000.png |
| DEF-02 | 代码缺陷 | 窄屏报名按钮被伪元素遮挡，真实点击未发出报名请求 | D2-T3 | 报名管理 Worker · 页面交互 | 已关闭 | defect-narrow/browser-log.json、defect-narrow/screenshots/tc-viewport-student-1440x1000.png、defect-narrow/screenshots/tc-viewport-result-1440x1000.png、defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png、defect-narrow/screenshots/tc-viewport-student-390x844.png、defect-narrow/screenshots/tc-viewport-student-390x844-annotated.png、defect-narrow/screenshots/tc-viewport-result-390x844.png、defect-narrow/screenshots/tc-viewport-organizer-390x844.png |

## 局部回退（复用 interaction.mjs）

| 缺陷 | 回退编号 | 目标实现 | 受影响任务 | 预览一致 |
| --- | --- | --- | --- | --- |
| DEF-01 | RB-D1-T1-1 | D1-T1 | D1-T2、D2-T1、D1-T3、D2-T2、D2-T3 | 是 |
| DEF-02 | RB-D2-T3-1 | D2-T3 | 无 | 是 |

## 按条复验时间线

| 步 | 动作 | 缺陷 | 结论 | 该步后的状态 |
| --- | --- | --- | --- | --- |
| 1 | assign | DEF-01 | 派发=D1-T1 | DEF-01=已派发（待处理），DEF-02=已发现 |
| 2 | assign | DEF-02 | 派发=D2-T3 | DEF-01=已派发（待处理），DEF-02=已派发（待处理） |
| 3 | rollback | DEF-01 | 回退=RB-D1-T1-1 | DEF-01=已派发（待处理），DEF-02=已派发（待处理） |
| 4 | reverify | DEF-01 | 复验=passed | DEF-01=复验通过（待关闭），DEF-02=已派发（待处理） |
| 5 | close | DEF-01 | 关闭 | DEF-01=已关闭，DEF-02=已派发（待处理） |
| 6 | rollback | DEF-02 | 回退=RB-D2-T3-1 | DEF-01=已关闭，DEF-02=已派发（待处理） |
| 7 | reverify | DEF-02 | 复验=unclear→人工决策 | DEF-01=已关闭，DEF-02=待人工决策 |
| 8 | decide | DEF-02 | 决策=retry | DEF-01=已关闭，DEF-02=已派发（待处理） |
| 9 | reverify | DEF-02 | 复验=passed | DEF-01=已关闭，DEF-02=复验通过（待关闭） |
| 10 | close | DEF-02 | 关闭 | DEF-01=已关闭，DEF-02=已关闭 |

## 交接验收点

- 第 5 步单独关闭 DEF-01 时，其余缺陷仍为：DEF-02=已派发（待处理）
- 最终状态：DEF-01=已关闭，DEF-02=已关闭
- 人工决策入口：复验结论为 unclear、责任任务不唯一，或同一缺陷连续失败 2 次时，状态转为 `needs_human_decision`；`decide()` 支持改派（reassign，理由字段 `reassignReason`）、重试（retry，`retryReason`）、豁免（waive，`waiveReason`），三种动作理由各自留档。
- DEF-02 人工决策：重试，理由：人工确认遮挡层由报名页面伪元素引入，继续复验，操作人：5 号

## 复验证据追溯（逐条对应 4 号证据）

| 缺陷 | 分类 | 轮次 | 用例 | 观测签名 | 4 号证据文件 |
| --- | --- | --- | --- | --- | --- |
| DEF-01 | 代码缺陷 | R1 | TC-LAST-SEAT | {"reservedCount":1,"fullCount":1,"statuses":[201,200],"results":["reserved","full"],"remaining":0,"rosterCount":1,"rosterStudentIds":["S-RACE-1"]} | case/records/verification/run-20261211-215820-65f6/defect-quota/api-log.json |
| DEF-01 | 代码缺陷 | R1 | TC-FULL | {"status":200,"result":"full","remaining":0,"rosterCount":2,"rosterStudentIds":["2026003","2026004"]} | case/records/verification/run-20261211-215820-65f6/defect-quota/api-log.json、case/records/verification/run-20261211-215820-65f6/defect-quota/browser-log.json、case/records/verification/run-20261211-215820-65f6/defect-quota/screenshots/tc-full-1440x1000.png |
| DEF-02 | 代码缺陷 | R1 | TC-VIEWPORT | {"desktopPassed":true,"narrowPassed":false,"narrowOccluded":true,"narrowRequestCount":0,"hitSelector":".registration-actions::after","hitTag":"DIV","desktopOverflowPx":0,"narrowOverflowPx":0} | case/records/verification/run-20261211-215820-65f6/defect-narrow/browser-log.json、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-student-1440x1000.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-result-1440x1000.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-student-390x844.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-student-390x844-annotated.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-result-390x844.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-organizer-390x844.png |
| DEF-02 | 代码缺陷 | R2 | TC-VIEWPORT | {"desktopPassed":true,"narrowPassed":true,"narrowOccluded":false,"narrowRequestCount":1,"hitSelector":".btn.btn-solid","hitTag":"BUTTON","desktopOverflowPx":0,"narrowOverflowPx":0} | case/records/verification/run-20261211-215820-65f6/defect-narrow/browser-log.json、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-student-1440x1000.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-result-1440x1000.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-organizer-1440x1000.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-student-390x844.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-student-390x844-annotated.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-result-390x844.png、case/records/verification/run-20261211-215820-65f6/defect-narrow/screenshots/tc-viewport-organizer-390x844.png |

## 复验依据

### DEF-01 [代码缺陷] 名额边界被越过：最后一个名额可被两人占用且满员仍可报名
- TC-LAST-SEAT：容量 1 活动并发抢座出现 2 次 reserved，remaining=-1，名单增至 2 条
  - 缺陷签名：{"reservedCount":2,"fullCount":0,"statuses":[201,201],"results":["reserved","reserved"],"remaining":-1,"rosterCount":2,"rosterStudentIds":["S-RACE-1","S-RACE-2"]}
  - 通过签名：{"reservedCount":1,"fullCount":1,"statuses":[201,200],"results":["reserved","full"],"remaining":0,"rosterCount":1,"rosterStudentIds":["S-RACE-1"]}
- TC-FULL：已满员活动 ACT-1002（remaining=0）被越界请求写入：HTTP 201/reserved，remaining=-1，名单增至 3 条
  - 缺陷签名：{"status":201,"result":"reserved","remaining":-1,"rosterCount":3,"rosterStudentIds":["2026003","2026004","2026888"]}
  - 通过签名：{"status":200,"result":"full","remaining":0,"rosterCount":2,"rosterStudentIds":["2026003","2026004"]}

### DEF-02 [代码缺陷] 窄屏报名按钮被伪元素遮挡，真实点击未发出报名请求
- TC-VIEWPORT：390×844 窄屏下学生报名按钮中心 (195, 679.9) 被 .registration-actions::after 遮挡，真实指针点击后 POST /registrations 请求数为 0 且无成功反馈（1440×1000 桌面对照正常）
  - 缺陷签名：{"desktopPassed":true,"narrowPassed":false,"narrowOccluded":true,"narrowRequestCount":0,"hitSelector":".registration-actions::after","hitTag":"DIV","desktopOverflowPx":0,"narrowOverflowPx":0}
  - 通过签名：{"desktopPassed":true,"narrowPassed":true,"narrowOccluded":false,"narrowRequestCount":1,"hitSelector":".btn.btn-solid","hitTag":"BUTTON","desktopOverflowPx":0,"narrowOverflowPx":0}

