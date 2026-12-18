# RET-001 三号交付 v1.0

- 轮次运行：c01655ec-ab17-4962-afb1-10cd06ed5b9b
- 生成模式：本机确定性执行器（未调用 DeepSeek；5 号仍须独立验收）
- 文件来源：PROVENANCE.json（generated / reused-example / manual / handoff）
- 改动记录：M4 首轮注入缺陷后仅返修 `src/application/refundOrchestrator.js`，其余文件保持原字节。

## 启动当前演示页

需要 Node.js 24+。在仓库保留完整目录的前提下：

```powershell
cd deliver/ret-001-v1.0
npm ci
npm start
```

浏览器打开 http://127.0.0.1:8799/。这是 3 号交付的 mock 数据预览入口；4 号在此基础上接入本地服务、模拟支付和角色联调。

## 5 号独立验收入口

```powershell
cd deliver/ret-001-v1.0
npm test
```

当前目录已包含 checks/、verify/ 与 review/：verify/ 是 M6 本轮交付；checks/ 与 review/ 未在本轮改写，来源记为 reused-example。首次完整验收会运行 10 分钟压测，或按 5 号脚本复用已有原始样本。

## 3 号生成阶段自检

```powershell
node --test-isolation=none --test checks/refundOrchestrator.AC07.case.js checks/refundOrchestrator.AC08.case.js
```

记录位于仓库 `docs/ret001-3号/`：handoff/ 为生成、检验、返修三端的脱敏输入输出；evidence/ 为 TAP 原始输出；role3-run.json 为总记录。
