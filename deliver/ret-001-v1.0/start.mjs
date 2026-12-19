import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRetServer } = require('./src/server/appServer.js');

const rawPort = process.env.RET_PORT;
let port = 8799;
if (rawPort !== undefined && rawPort !== '') {
  const trimmedPort = rawPort.trim();
  if (!/^\d+$/.test(trimmedPort)) {
    console.error(`无效的 RET_PORT: "${rawPort}"（需为 0..65535 的整数）`);
    process.exit(1);
  }
  port = Number(trimmedPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`无效的 RET_PORT: "${rawPort}"（需为 0..65535 的整数）`);
    process.exit(1);
  }
}
const host = process.env.RET_HOST || '127.0.0.1';
const demoControls = process.env.DEMO_CONTROLS !== '0';
const dataFile = process.env.RET_DATA_FILE || null;

const app = await createRetServer({
  port,
  host,
  demoControls,
  dataFile,
  logger: console,
});

console.log(`RET-001 联调服务: ${app.baseUrl}/`);
console.log(`  演示控制台: ${demoControls ? '已开启（仅 DEMO_ADMIN 可调）' : '已关闭（DEMO_CONTROLS=0）'}`);
if (dataFile) console.log(`  持久化快照: ${dataFile}`);
console.log(`  预置单号映射: ${JSON.stringify(app.aliases)}`);

const shutdown = async (signal) => {
  console.log(`\n收到 ${signal}，正在保存状态并关闭服务...`);
  try {
    await app.close();
  } catch (err) {
    console.error('关闭服务时出错:', err);
  }
  process.exit(0);
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
