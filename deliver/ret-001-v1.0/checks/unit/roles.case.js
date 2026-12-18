const test=require('node:test'), assert=require('node:assert/strict'),api=require('../../src/ui/mockApi');
test('T18 对账员按单可查待对账金额，不能查其他单、列表或提交决定',async()=>{
 const user={id:'R',role:'RECONCILER'};
 const view=await api.getReturn(user,'RET-1002');
 assert.equal(view.status,'RECONCILE');assert.equal(view.amountFen,5600);
 assert.equal(view.inspectionNote,undefined);
 await assert.rejects(api.getReturn(user,'RET-1001'),{http:404});
 await assert.rejects(api.listExceptions(user),{http:403});
 await assert.rejects(api.postDecision(user,'RET-1001',{}),{http:403});
});

test('T1 五个基础字段缺少确认信号时，已退款状态仍不能显示成功',()=>{
 const C=require('../../src/contracts/returnDomainContract');
 const fmt=require('../../src/ui/format');
 const view={status:'REFUNDED',version:5,amountFen:12900,updatedAt:'2026-01-01T00:00:00.000Z',nextAction:'DONE'};
 assert.equal(fmt.refundDisplayStatus(view,C.mayShowRefundSuccess).confirmed,false);
 assert.equal(fmt.refundDisplayStatus({...view,refundConfirmed:true},C.mayShowRefundSuccess).confirmed,true);
});
