# TC5 验证
在项目根目录使用 npm ci，然后运行 node verify/views.mjs 与 node --test checks/unit/roles.case.js。
已有工程辅助模块 仓库根目录的 case/verify/browser.mjs 提供本地 Chromium 调试连接，verify/session.cjs 产生链路示例，verify/page.jsx 在独立页面挂载 T6，加载 react、react-dom 和 esbuild。页面模拟买家首次提交超时和客服过期。任一断言失败退出非零，报告和双视口图在 evidence 目录。
检查基线沿用 T1 ReturnQueryViewSchema。保留规格列出的 status、version、amountFen、updatedAt、nextAction，布尔 refundConfirmed 是 T1 为 AC-10 定义的显式确认信号。缺省时按未确认处理，禁止据状态推测到账。verify/page.jsx 中 failRefresh 模拟 listExceptions 抛错，views.mjs 在刷新失败时检查禁用，再成功刷新。
