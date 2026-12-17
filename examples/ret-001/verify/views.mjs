import {findBrowserExecutable,launchHeadlessBrowser} from '../../../case/verify/browser.mjs';
import {build} from 'esbuild';
import {session} from './session.cjs';
import {writeFile,mkdtemp,mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
await mkdir('evidence',{recursive:true});
const {report,view}=await session();
const save=(file,obj)=>writeFile('evidence/'+file,JSON.stringify(obj,null,2));
await save('chain.json',report);
const js=(await build({entryPoints:['verify/page.jsx'],bundle:true,write:false,minify:true})).outputFiles[0].text;
const html='<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:15px/1.5 system-ui;color:#15314c;background:#f4f7fb}#root{max-width:980px;margin:auto;background:white}button,input,textarea,select{font:inherit;border:1px solid #b9ceda;border-radius:7px}button{color:white;background:#185f85;cursor:pointer}button:disabled{background:#73879a}section{background:#f8fbfd}li p,section p{margin:8px 0}</style><div id="root"></div><script>window.order='+JSON.stringify(report.id)+'</script><script src="/page.js"></script></html>';
const server=createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 if(req.url==='/page.js')return res.writeHead(200,{'Content-Type':'application/javascript'}).end(js);
 if(req.url==='/v1/returns/'+report.id) return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify((await view()).body));
 if(req.url!=='/')return res.writeHead(404).end();
 res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'}).end(html);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser;
try {
browser=await launchHeadlessBrowser({executable:findBrowserExecutable().executable,profileDir:await mkdtemp(join(tmpdir(),'ret-qa-'))});
const views=[];
for(const width of [390,1440])await browser.withPage({url:'http://127.0.0.1:'+server.address().port+'/',waitForSelector:'#root'},async page=>{
 const {evaluate:e,waitFor:w,sessionId,browserConn}=page;
 const send=(m,p)=>browserConn.send(m,p,sessionId);
 await send('Emulation.setDeviceMetricsOverride',{width,height:width===390?844:1000,deviceScaleFactor:1,mobile:false});
 const shot=async kind=>{await e('scrollTo(0,0)');const data=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height:await e('document.documentElement.scrollHeight'),scale:1}});await writeFile('evidence/'+kind+width+'.png',Buffer.from(data.data,'base64'))};
 await e(`window.btn=t=>Array.from(document.querySelectorAll("button")).find(b=>b.innerText.includes(t));
 window.fill=(s,v)=>{const el=document.querySelector(s);Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}))};
 window.measure=()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,buttons:Array.from(document.querySelectorAll('button:not(:disabled)'),b=>{b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {name:b.innerText,height:r.height,hit:b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}})});true`);
 const check=async()=>{const m=await e('measure()');assert.equal(m.width,width);assert.equal(m.scrollWidth,width);assert.ok(m.buttons.length&&m.buttons.every(b=>b.hit&&b.height>=44),JSON.stringify(m));return m};
 try{
 await w("document.body.innerText.includes('129.00')");const amount=await e("document.querySelector('section').innerText");
 assert.match(amount,/退款已完成，渠道已确认/);const buyer=await check();await shot('buyer');
 await e("show('buyer','RET-1001')");await w("document.querySelector('section') && document.body.innerText.includes('尚未收到')");
 assert.doesNotMatch(await e('document.body.innerText'),/已到账|到账成功|退款已完成/);
 await e("fill('input','L-NEW')");await w("document.querySelector('input').value==='L-NEW'");
 await e("let a=btn('提交申请');a.click();a.click()");await w("document.querySelector('button').disabled");
 await w("btn('重试提交')");await e("btn('重试提交').click()");await w("document.body.innerText.includes('申请已提交')");
 const keys=await e('stats.keys');assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
 await e("show('cs')");await w("btn('查看详情')");await e("btn('验货争议').click()");await w("document.querySelectorAll('li button').length===1 && document.body.innerText.includes('RET-1001')");
 await e("btn('查看详情').click()");await w("document.querySelector('textarea')");await e("fill('textarea','核对验货凭证后同意退货')");await w("!btn('批准').disabled");
 assert.doesNotMatch(await e("document.body.innerText"),/标记支付成功/);
 const cs=await check();await shot('service');
 await e("stale();let c=btn('批准');c.click();c.click()");await w("btn('刷新当前申请')");assert.equal(await e("btn('批准').disabled && stats.decisions===1"),true);
 await e("window.failRefresh();btn('刷新当前申请').click()");await w("document.body.innerText.includes('刷新失败') && !btn('刷新当前申请').disabled");
 assert.equal(await e("btn('批准').disabled"),true);
 await e("btn('刷新当前申请').click()");await w("!btn('批准').disabled && document.body.innerText.includes('已刷新到版本')");
 await e("btn('批准').click()");await w("document.body.innerText.includes('已提交')");assert.equal(await e('stats.decisions'),2);
 await e("show('wh')");await w("document.body.innerText.includes('RET-1004')");await e("btn('查看详情').click()");await w("document.querySelector('section select')");
 const wh=await check();assert.doesNotMatch(await e('document.body.innerText'),/证据引用|退款金额|标记支付成功/);
 await e("document.querySelector('section button').click()");await w("document.body.innerText.includes('暂无待验货')");
 const occluded=await e(`const shield=document.createElement('div');shield.style='position:fixed;inset:0;z-index:999;background:transparent';document.body.append(shield);const blocked=measure().buttons.some(b=>!b.hit);shield.remove();blocked`);
 assert.equal(occluded,true);assert.deepEqual(page.getTelemetry().pageErrors,[]);
 views.push({width,buyer,cs,wh,amount,occluded,staleBlocked:true,beforeHidden:true,rolesChecked:true,duplicateClicks:2,requestsBeforeRefresh:1,retrySameKey:keys[0]===keys[1]});console.log(width,'PASS');
 } catch(err){console.error(await e('document.body.innerText.slice(0,550)'),page.getTelemetry().pageErrors);throw err}
});
await save('views.json',views);
}finally{if(browser)await browser.close();server.close()}
