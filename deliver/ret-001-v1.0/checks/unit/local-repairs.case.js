const test=require('node:test');
const assert=require('node:assert/strict');
const {evaluate}=require('../../src/return_eligibility_evaluator.js');
const mock=require('../../src/ui/mockApi.js');
const snap={buyerId:'B',orderLineId:'O',returnable:true,signedAt:'2026-01-01T00:00:00.000Z'};
const time=ms=>new Date(Date.parse(snap.signedAt)+ms).toISOString();
test('T3 零时、168 小时、前后偏移 1 毫秒',()=>{
  for(const delta of [0,604800000])assert.equal(evaluate(snap,time(delta)).eligible,true);
  for(const delta of [-1,604800001])assert.equal(evaluate(snap,time(delta)).reasonCode,'OUT_OF_WINDOW');
});
test('T3 时间戳必须为有效 UTC 毫秒，未签收或不可退有明确原因',()=>{
  for(const bad of ['2026-02-31T00:00:00.000Z','2026-01-02T00:00:00.1Z','2026-01-02T00:00:00.000+08:00'])assert.throws(()=>evaluate(snap,bad));
  assert.equal(evaluate({...snap,returnable:false},time(0)).reasonCode,'PRODUCT_NOT_RETURNABLE');
  assert.equal(evaluate({...snap,signedAt:null},time(0)).reasonCode,'NOT_SIGNED');
});
const buyer={id:'A',role:'BUYER'}, warehouse={id:'W',role:'WAREHOUSE'},cs={id:'C',role:'CUSTOMER_SERVICE'};
const apply=(line,key,user=buyer)=>mock.createReturn(user,{orderLineId:line,reasonCode:'QUALITY_ISSUE'},key);
test('T6 模拟申请接口按买家和请求键重放，订单行独立去重',async()=>{
  const a=await Promise.all(Array.from({length:20},()=>apply('L1','K1')));
  assert.equal(new Set(a.map(x=>x.returnId)).size,1);
  await assert.rejects(apply('L2','K1'),{http:409,code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(apply('L1','K2'),{http:409,code:'DUPLICATE_APPLICATION'});
  assert.notEqual((await apply('L2','K1',{...buyer,id:'B'})).returnId,a[0].returnId);
});
test('T6 待验货队列、事件去重、客服交接与过期处理',async()=>{
  const {items}=await mock.listInspections(warehouse);
  assert.ok(items.length && items.every(x=>x.status==='WAIT_INSPECTION'));
  const {returnId:id,version}=items[0];
  const payload={eventId:'E1',version,result:'FAIL'};
  const a=await mock.writeInspection(warehouse,id,payload);
  assert.deepEqual(a,{version:version+1,status:'REVIEW'});
  assert.deepEqual(await mock.writeInspection(warehouse,id,payload),a);
  await assert.rejects(mock.writeInspection(warehouse,id,{...payload,result:'PASS'}),{http:409});
  await assert.rejects(mock.writeInspection(warehouse,id,{...payload,eventId:'E2'}),{http:409,code:'VERSION_CONFLICT'});
  assert.ok(!(await mock.listInspections(warehouse)).items.some(i=>i.returnId===id));
  assert.ok((await mock.listExceptions(cs)).items.some(i=>i.returnId===id));
  const decision={version:a.version,eventId:'D1',decision:'APPROVE',reason:'已核对'};
  await assert.rejects(mock.postDecision(warehouse,id,decision),{http:403});
  const b=await mock.postDecision(cs,id,decision);
  assert.deepEqual(b,{version:version+2,status:'APPROVED'});
  assert.deepEqual(await mock.postDecision(cs,id,decision),b);
  assert.ok(!(await mock.listExceptions(cs)).items.some(i=>i.returnId===id));
});
