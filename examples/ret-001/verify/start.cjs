'use strict';
// T24 使用 T22 的受限 Node 测试运行器。旧环境不降级为无隔离执行。
const major=Number(process.versions.node.split('.')[0]);
if(major<24||!process.allowedNodeEnvironmentFlags.has('--permission')){
 console.error('当前 Node '+process.versions.node+'。完整验收需要 Node.js 24 或更高版本，已验证 Node.js 26.13.0。');
 process.exit(1);
}
require('./run.cjs');
