import test from 'node:test';
import assert from 'node:assert/strict';
import { masterSnapshot, authorizedMasterRequest, excludedMasterTitle } from '../src/services/kaarbon-master.js';
test('only active eligible master definitions are exported', () => {
  const clients = [{_id:'c',name:'Eldersburg'},{_id:'i',name:'GATP Solutions'}];
  const projects = [{_id:'p',client:'c',name:'Eldersburg'},{_id:'i',client:'i',name:'Internal'},{_id:'s',client:'c',name:'Solislabs'},{_id:'d',client:'c',name:'Deleted',deletedAt:new Date()}];
  const items = ['Payment','Other Task','Other Tasks - adhoc','Client-specific task','Client Specific Tasks: one-off'].map((title,i)=>({_id:i,project:'p',title}));
  items.push({_id:'inactive',project:'p',title:'Payroll',active:false},{_id:'internal',project:'i',title:'Payroll'},{_id:'solis',project:'s',title:'Payroll'},{_id:'cat',project:'p',title:'Generic',category:'Client Specific Task'});
  assert.deepEqual(masterSnapshot(projects,clients,items).projects.map(p=>p.tasks.map(t=>t.title)),[['Payment']]);
  assert.equal(excludedMasterTitle('Other income reconciliation'),false);
});
test('token required and invalid token rejected',()=>{
 const secret='x'.repeat(32);
 assert.equal(authorizedMasterRequest('Bearer '+secret,secret),true);
 assert.equal(authorizedMasterRequest('Bearer '+secret,'short'),false);
 assert.equal(authorizedMasterRequest('Bearer '+'y'.repeat(32),secret),false);
});
