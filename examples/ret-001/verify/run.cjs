'use strict';
// 本地离线验收。浏览器和模拟渠道均在本机，不读取模型配置。
const fs=require('node:fs'),{spawnSync}=require('node:child_process'),path=require('node:path');
process.chdir(path.join(__dirname,'..'));
fs.mkdirSync('evidence',{recursive:true});
function run(args,report){
 const options=report?{encoding:'utf8',env:{SystemRoot:process.env.SystemRoot},maxBuffer:8*1024*1024}:{stdio:'inherit'};
 const result=spawnSync(process.execPath,args,{windowsHide:true,...options});
 if(result.error)throw result.error;
 if(report){
   const tap=result.stdout+result.stderr;
   fs.writeFileSync('evidence/'+report,tap);
   console.log(tap.slice(-175));
   if(!/^# fail 0$/m.test(tap)||!/^# skipped 0$/m.test(tap)||!/^# cancelled 0$/m.test(tap)||!/^# todo 0$/m.test(tap))throw Error('检查 evidence/'+report);
 }
 if(result.status!==0)throw Error('步骤执行失败 '+args.join(' '));
}
const flags=['--permission','--allow-fs-read=./','--test-isolation=none','--test','--test-reporter=tap'];
const status=x=>fs.writeFileSync('evidence/summary.json',JSON.stringify(x,null,2));
const full=process.argv.includes('--full') ||
 !['load.json','load-samples.json'].every(f=>fs.existsSync(path.join('evidence',f)));
if(full)console.log('将运行本机 20 用户、10 分钟申请接口压测。');
status({verdict:'不发布',stage:'待完成'});
try{
 run([...flags,'checks/*.case.js','checks/unit/*.case.js','checks/integration/*.case.mjs'],'results.tap');
 if(full)run(['verify/load.cjs']);
 run(['verify/views.mjs']);
 run(['verify/rollback.cjs']);
 run(['verify/verify.cjs','RET-001']);
 run([...flags,'checks/release/*.case.js'],'release.tap');
 const gate=JSON.parse(fs.readFileSync('evidence/release.json','utf8'));
 const counts=['results.tap','release.tap'].map(file=>Number(fs.readFileSync('evidence/'+file,'utf8').match(/^# pass (\d+)$/m)[1]));
 const result={verdict:gate.verdict,passed:counts.reduce((a,b)=>a+b,0),counts,ac:gate.cases.filter(x=>x.pass).length,p95Ms:gate.p95Ms,loadMode:full?'新运行':'复核已保存的完整样本',finished:new Date().toISOString()};
 if(result.verdict!=='可发布'||result.ac!==12)throw Error('未满足发布要求');
 status(result);console.log(result);
}catch(err){status({verdict:'不发布',error:err.message});throw err}
