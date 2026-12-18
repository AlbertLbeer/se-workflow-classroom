import React from 'react';
import {createRoot} from 'react-dom/client';
import Buyer from './src/ui/BuyerProgressPage';
import Agent from './src/ui/AgentWorkbench';

const buyer = {id: 'BUYER-1', role: 'BUYER'};
const cs = {id: 'C', role: 'CUSTOMER_SERVICE'};
const wh = {id: 'W', role: 'WAREHOUSE'};
const root = createRoot(document.querySelector('#root'));
window.show = (kind, id = 'RET-1003') => {
  root.render(kind === 'buyer'
    ? <Buyer key={id} user={buyer} returnId={id}/>
    : <Agent key={kind} user={kind === 'cs' ? cs : wh}/>);
};
window.show('buyer');
