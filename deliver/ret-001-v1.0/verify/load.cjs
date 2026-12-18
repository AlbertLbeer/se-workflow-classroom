'use strict';
const http=require('node:http'), fs=require('node:fs'), {setTimeout:wait}=require('node:timers/promises');
const {makeCreateReturnHandler}=require('../src/api/httpReturnApplicationHandler');
const {InMemoryReturnStore}=require('../src/infrastructure/inMemoryReturnStore');
const users=20, seconds=600;
const seedOrderLines=Array.from({length:users*seconds},(_,i)=>({orderLineId:'L'+i,buyerId:'B'+(i%users),amountFen:12900,returnable:true,signedAt:'2026-01-01T00:00:00.000Z'}));
const store=new InMemoryReturnStore({seedOrderLines});
const create=makeCreateReturnHandler({store,clock:()=>new Date('2026-01-02T00:00:00Z')});
const server=http.createServer(async(req,res)=>{
  if(req.url!='/v1/returns'||req.method!=='POST'){res.writeHead(404).end();return}
  let raw='';for await(const chunk of req)raw+=chunk;
  const result=await create({headers:req.headers,body:JSON.parse(raw),identity:{userId:req.headers['x-test-session'],roles:['BUYER']}});
  res.writeHead(result.status,result.headers);res.end(result.body);
});
server.listen(0,'127.0.0.1',async()=>{
  const url='http://127.0.0.1:'+server.address().port+'/v1/returns';
  const started=new Date().toISOString(), t0=performance.now(), samples=[];
  try{
    for(let i=0;i<seconds;i++){
      await Promise.all(Array.from({length:users},async(_,u)=>{
        const n=i*users+u, t=performance.now();
        const r=await fetch(url,{method:'POST',headers:{'x-test-session':'B'+u,'Idempotency-Key':'K'+n,'Content-Type':'application/json'},body:JSON.stringify({orderLineId:'L'+n,reasonCode:'QUALITY_ISSUE'}), signal:AbortSignal.timeout(5000)});
        const b=await r.json();samples.push({second:i,user:u,status:r.status,id:b.returnId,ms:+(performance.now()-t).toFixed(3)});
        if(r.status!==201||!b.returnId)throw Error(JSON.stringify(b));
      }));
      if(i%30===0)fs.writeFileSync('evidence/load-progress.json',JSON.stringify({started,second:i,count:samples.length}));
      await wait(Math.max(0,t0+(i+1)*1000-performance.now()));
    }
    const elapsedMs=performance.now()-t0, sorted=samples.map(x=>x.ms).sort((a,b)=>a-b);
    const result={started,ended:new Date().toISOString(),elapsedMs,users,seconds,method:'POST /v1/returns',intervalMs:1000,count:samples.length,unique:new Set(samples.map(x=>x.id)).size,events:store.events.length,p95Ms:sorted[Math.ceil(sorted.length*.95)-1],maxMs:sorted.at(-1)};
    result.pass=result.elapsedMs>=599999&&result.count===12000&&result.unique===result.count&&result.events===result.count&&result.p95Ms<=500;
    fs.writeFileSync('evidence/load-samples.json',JSON.stringify(samples));
    fs.writeFileSync('evidence/load.json',JSON.stringify(result,null,2));console.log(result);
  } finally { server.close() }
});
