import {build} from 'esbuild';
import {createServer} from 'node:http';
import {fileURLToPath} from 'node:url';

const port = Number(process.env.RET_PORT || 8799);
const js = (await build({
  entryPoints: [fileURLToPath(new URL('start-page.jsx', import.meta.url))],
  bundle: true, write: false, minify: true,
})).outputFiles[0].text;
const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:15px/1.5 system-ui;color:#15314c;background:#f4f7fb}header{max-width:1100px;margin:0 auto;padding:12px 16px;display:flex;gap:8px;flex-wrap:wrap}button{font:inherit;min-height:44px;border:1px solid #b9ceda;border-radius:7px;background:#185f85;color:white;cursor:pointer}#root{max-width:1100px;margin:auto;background:white}</style><header><button onclick="show('buyer','RET-1003')">买家进度 RET-1003</button><button onclick="show('cs')">客服工作台</button><button onclick="show('wh')">仓库验货</button></header><div id="root"></div><script src="/page.js"></script></html>`;
const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/page.js') return res.writeHead(200, {'Content-Type': 'application/javascript; charset=utf-8'}).end(js);
  if (req.url === '/') return res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'}).end(html);
  res.writeHead(404).end('Not found');
});
server.listen(port, '127.0.0.1', () => console.log('RET-001 演示页: http://127.0.0.1:' + port + '/'));
