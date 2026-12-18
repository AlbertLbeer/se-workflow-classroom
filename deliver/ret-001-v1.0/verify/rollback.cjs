'use strict';
const assert=require('node:assert/strict');
const {InMemoryRefundStore}=require('../src/infrastructure/inMemoryRefundStore');
const {SimulatedPaymentProvider}=require('../src/infrastructure/simulatedPaymentProvider');
const {RefundOrchestrator}=require('../src/application/refundOrchestrator');
class Dispatcher{
 constructor(orch){this.orch=orch;this.epoch=0;this.paused=false;this.pending=new Set()}
 submit(id){
   if(this.paused)throw Error('paused');
   const task=this.orch.handleApproved(id);
   this.pending.add(task);
   const remove=()=>this.pending.delete(task);task.then(remove,remove);
   return task;
 }
 pause(){this.epoch++;this.paused=true}
 async resume(){
   const epoch=this.epoch;
   if(!this.paused||this.pending.size)throw Error('先核对在途结果');
   for(const record of this.orch.store.listRefunds()){
     const {returnId,providerRef,amountFen,state}=record;
     if(state==='SUCCESS'){
       const channel=await this.orch.provider.lookup(returnId);
       const rec=await this.orch.store.getReturnById(returnId);
       if(channel?.state!=='SUCCESS'||channel.providerRef!==providerRef||channel.amountFen!==amountFen||
          rec.status!=='REFUNDED'||!rec.refundConfirmed||rec.providerRef!==providerRef)throw Error('流水未核实');
     }else if(state==='REQUESTED')throw Error('仍有未决指令');
   }
   if(this.epoch!==epoch||!this.paused||this.pending.size)throw Error("暂停状态发生变化，需重新核对");
   this.paused=false;
 }
}
async function drill(){
 const store=new InMemoryRefundStore();
 for(const id of ['A','B'])store.returnsById.set(id,{returnId:id,status:'APPROVED',version:3,amountFen:12900});
 const provider=new SimulatedPaymentProvider();
 let release,booked;
 const inFlight=new Promise(resolve=>booked=resolve),hold=new Promise(resolve=>release=resolve);
 const refund=provider.refund.bind(provider);
 provider.refund=async(...args)=>{const r=await refund(...args);booked();await hold;return r};
 const tasks=new Dispatcher(new RefundOrchestrator({store,provider}));
 const running=tasks.submit('A');await inFlight;
 const ledger=provider.submittedEntries('A'),snapshot=store.getRefund('A');
 tasks.pause();const paused=tasks.paused;
 assert.throws(()=>tasks.submit('B'),/paused/);assert.equal(store.getRefund('B'),null);
 await assert.rejects(tasks.resume(),/在途/);
 assert.deepEqual(store.getRefund('A'),snapshot);
 release();await running;
 const after=store.getRefund('A');
 assert.deepEqual(provider.submittedEntries('A'),ledger);
 assert.equal(after.providerRef,ledger[0].providerRef);assert.equal(after.state,'SUCCESS');
 const lookup=provider.lookup.bind(provider);provider.lookup=async()=>({state:'UNKNOWN'});
 await assert.rejects(tasks.resume(),/流水/);assert.ok(tasks.paused);
 provider.lookup=lookup;
 const verifying=tasks.resume();tasks.pause();
 await assert.rejects(verifying,/重新核对/);assert.ok(tasks.paused);
 await tasks.resume();
 assert.equal((await tasks.submit('A')).mayShowSuccess,true);
 assert.equal(provider.calls.refund,1);assert.ok(provider.calls.lookup>=1);
 return {paused,blocked:true,preserved:true,verifiedBeforeResume:true,resumed:!tasks.paused,before:snapshot.state,after:after.state,receipt:after.providerRef,refunds:provider.calls.refund,lookups:provider.calls.lookup};
}
module.exports={drill,Dispatcher};
if(require.main===module)drill().then(r=>require('node:fs').writeFileSync('evidence/rollback.json',JSON.stringify(r,null,2)));
