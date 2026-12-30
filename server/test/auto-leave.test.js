import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDetectedLeave, parseLeaveLines, analyzeMessages, matchPerson, scheduledLeaveSlot, validateLeaveSettings, readLeaveMessages, defaults } from '../src/daily-work/auto-leave.js';
const date = '2026-12-30';
const now = new Date(date+'T08:50:00+05:30');
const ts = String(Date.parse(date+'T08:45:00+05:30')/1000);
const k = 'Hey Team! just a quick reminder that Kanchan Jaingaria 56 is on leave for the\u00a0 today ( 30-12-2026 )';
const n = 'Hey Team! just a quick reminder that Neha Kashyap 121 is on leave for the\u00a0 today ( 30-12-2026 )';
const bot = 'B012345678';
const people = [{_id:'k',name:'Kanchan',email:'kanchan.j@gatpsolutions.com'},{_id:'n',name:'Neha Kashyap',email:'neha.kashyap@gatpsolutions.com'}];
const message = text => ({bot_id:bot,ts,text});
test('parses exact user-supplied notices and multiple lines',()=> {
  assert.deepEqual(parseLeaveLines(k+'\n'+n,date),[{name:'Kanchan Jaingaria',employeeNumber:'56'},{name:'Neha Kashyap',employeeNumber:'121'}]);
});
test('rejects stale dates, cancellations, comments and ambiguous names',()=>{
  assert.deepEqual(parseLeaveLines(k,'2026-12-31'),[]);
  assert.deepEqual(parseLeaveLines(k.replace('is on leave','is not on leave'),date),[]);
  assert.deepEqual(parseLeaveLines('Re: '+k,date),[]);
  assert.equal(matchPerson('Neha',people),null);
  assert.equal(matchPerson('Neha Kashyap',[...people,{_id:'duplicate',name:'Neha Kashyap'}]),null);
});
test('maps trusted sender, verified alias, full name, deduplicates and surfaces unknown names',()=>{
  const result=analyzeMessages([message(k),message(k),message(n),message(n.replace('Neha Kashyap','Unknown Person')),{...message(n),bot_id:'B999999999'}],date,people,bot);
  assert.deepEqual(result.matched.map(p=>p.id),['k','n']);
  assert.deepEqual(result.unmatched,['Unknown Person']);
  assert.equal(result.sources.length,2);
});
test('ignores human copies, unselected source, incorrect Slack posting date',()=>{
  assert.deepEqual(analyzeMessages([{ts,text:k},{...message(n),ts:String(Number(ts)-86400)}],date,people,bot).matched,[]);
  assert.deepEqual(analyzeMessages([message(k)],date,people,'').matched,[]);
});
test('default disabled; first scan then retry before morning report',()=>{
  assert.equal(scheduledLeaveSlot(defaults,'08:50'),null);
  const settings={...defaults,enabled:true,sourceId:bot};
  assert.equal(scheduledLeaveSlot(settings,'08:45'),null);
  assert.equal(scheduledLeaveSlot(settings,'08:50'),'first');
  assert.equal(scheduledLeaveSlot(settings,'09:00'),'retry');
  assert.equal(scheduledLeaveSlot(settings,'10:00'),null);
  assert.throws(()=>validateLeaveSettings({...settings,sourceId:''}));
  assert.throws(()=>validateLeaveSettings({...settings,time:'09:55'}));
});
test('history is a bounded authenticated read only, with pagination and no Slack post',async()=>{
  const old=process.env.DAILY_WORK_SLACK_TOKEN; process.env.DAILY_WORK_SLACK_TOKEN='mock';
  const urls=[];
  try {
    const rows=await readLeaveMessages(defaults.channelId,date,now,async(url,options)=>{
      urls.push(url);
      assert.equal(options.method,undefined);
      assert.equal(options.headers.authorization,'Bearer mock');
      assert.match(url,/conversations\.history/);
      return {ok:true,json:async()=>({ok:true,messages:[message(urls.length===1?k:n)],...(urls.length===1?{response_metadata:{next_cursor:'next'}}:{})})};
    });
    assert.equal(rows.length,2); assert.match(urls[1],/cursor=next/);
    await assert.rejects(readLeaveMessages(defaults.channelId,date,now,async()=>({ok:true,json:async()=>({ok:false,error:'missing_scope'})})),/channels:history/);
  } finally {if(old===undefined) delete process.env.DAILY_WORK_SLACK_TOKEN; else process.env.DAILY_WORK_SLACK_TOKEN=old;}
});

test('day-only upsert preserves manual leave and respects manual activation on repeat scans', async()=> {
  const writes=[], session={};
  const Leave={
    exists: filter=>({session: async s=>{assert.equal(s,session);return filter.memberId==='manual';}}),
    updateOne: async (...args)=>writes.push(args),
  };
  const prior=[{id:'cleared',name:'HR marked active'}];
  const detected=[{id:'new',name:'New leave'},{id:'manual',name:'Manual leave'},...prior,{id:'new',name:'New leave'}];
  const ledger=await applyDetectedLeave(Leave,date,detected,prior,session);
  assert.equal(writes.length,1);
  assert.deepEqual(writes[0],[{_id:'new:'+date},{$setOnInsert:{memberId:'new',date,period:false,source:'slack-zoho'}},{upsert:true,session}]);
  assert.equal(ledger.length,3);
  await applyDetectedLeave(Leave,date,detected,ledger,session);
  assert.equal(writes.length,1);
});
