import React from 'react';
import {createRoot} from 'react-dom/client';
import Buyer from '../src/ui/BuyerProgressPage';
import Agent from '../src/ui/AgentWorkbench';
import api from '../src/ui/mockApi';
const user={id:'BUYER-1',role:'BUYER'},cs={id:'C',role:'CUSTOMER_SERVICE'};
const root=createRoot(document.querySelector('#root'));
const create=api.createReturn,post=api.postDecision, get=api.getReturn;
window.stats={keys:[],decisions:0};
api.createReturn=async(...args)=>{
  stats.keys.push(args[2]);
  const result=await create(...args);
  if(stats.keys.length===1)throw Error('timeout');
  return result;
};
api.postDecision=(...args)=>{stats.decisions++;return post(...args)};
api.getReturn=(u,id)=>id===window.order?fetch('/v1/returns/'+id).then(r=>r.json()):get(u,id);
window.stale=()=>{api._db.returns.get('RET-1001').version++};
window.show=(kind,id)=>root.render(kind==='buyer'?<Buyer key={id} user={user} returnId={id}/>:<Agent key={kind} user={kind==='cs'?cs:{id:'W',role:'WAREHOUSE'}}/>);
show('buyer',window.order);

window.failRefresh=()=>{const old=api.listExceptions;api.listExceptions=async()=>{api.listExceptions=old;throw Error('模拟断网')}};
