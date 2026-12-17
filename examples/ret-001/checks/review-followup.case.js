const test=require('node:test'), assert=require('node:assert/strict');
const {InMemoryInspectionStore}=require('../src/infrastructure/inMemoryInspectionStore');
const {recordInspection}=require('../src/application/inspectionDecisionService');
const {statusLabel}=require('../src/ui/format');
const api=require('../src/ui/mockApi');
test('T16 同事件不同操作人分别保留冲突证据，同人重复不增加记录',async()=>{
  const store=new InMemoryInspectionStore();
  store.returnsById.set('R',{returnId:'R',version:4,status:'REVIEW'});
  for (const userId of ['W1','W1','W2']) await assert.rejects(recordInspection({
    identity:{userId,roles:['WAREHOUSE']},store,returnId:'R',body:{eventId:'X',version:3,result:'PASS'}
  }),{http:409});
  assert.deepEqual([...store.conflicts.values()].map(v=>v.operatorId),['W1','W2']);
  assert.deepEqual(await store.listAuditEventIds('R'),[]);
});
test('T18 仓库不能调用客服列表，客服不能调用仓库列表',async()=>{
  const wh={id:'W',role:'WAREHOUSE'},cs={id:'CS',role:'CUSTOMER_SERVICE'};
  await assert.rejects(api.listExceptions(wh),{http:403});
  await assert.rejects(api.listInspections(cs),{http:403});
  const {items}=await api.listExceptions(cs);
  assert.ok(items.length && items.every(x=>x.evidenceRef && !('buyerId' in x)));
});
test('T18 状态行只在明确确认时显示退款已完成',()=>{
  for(const flag of [undefined,false,0,null,1,'true'])assert.equal(statusLabel('REFUNDED',flag),'等待渠道确认');
  assert.equal(statusLabel('REFUNDED',true),'退款已完成');
});
