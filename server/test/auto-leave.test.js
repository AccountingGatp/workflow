import test from 'node:test';
import assert from 'node:assert/strict';
import { clock, leaveAvailabilityDate } from '../src/daily-work/dates.js';
import { leaveDates, expireOpenLeaves, setCurrentLeave } from '../src/daily-work/leave.js';
import { applyDetectedLeave, parseLeaveLines, analyzeMessages, matchPerson, buildNameMappings, validateNameMappings, scheduledLeaveSlot, validateLeaveSettings, readLeaveMessages, defaults } from '../src/daily-work/auto-leave.js';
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
test('automatic Slack reads are scheduled at exactly three fixed IST times, with no extra or late slot',()=>{
  assert.equal(scheduledLeaveSlot(defaults,'08:50'),null);
  const settings={...defaults,enabled:true,sourceId:bot};
  const actual=[];
  for(let i=0;i<1440;i++) {
    const time=String(Math.floor(i/60)).padStart(2,'0')+':'+String(i%60).padStart(2,'0');
    const slot=scheduledLeaveSlot(settings,time);
    if(slot) actual.push([time,slot]);
  }
  assert.deepEqual(actual,[['08:50','first'],['09:20','retry'],['09:55','final']]);
  assert.equal(scheduledLeaveSlot({...settings,time:'09:35'},'08:50'),'first');
  assert.throws(()=>validateLeaveSettings({...settings,sourceId:''}));
  assert.equal(validateLeaveSettings({...settings,time:'09:35'}).time,'08:50');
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

test('all supplied shortened names resolve against current Workflow account names and emails',()=>{
  const names = [
    ['Anjali','anjali','Anjali Saluja'],['Jaini','jaini.s','Jaini Soni'],
    ['Kanchan','kanchan.j','Kanchan Jaingaria'],['Krupali','krupali.s','Krupali Shah'],
    ['Lakshi','lakshi.w','Lakshi Wadhwa'],['Mansi','mansi.j','Mansi Jain'],
    ['Neha','neha.kashyap','Neha Kashyap'],['Pargat','pargat.s','Pargat Singh'],
    ['Pooja','pooja','Pooja Kasera'],['Priyanshi','priyanshi.m','Priyanshi Mandliya'],
    ['Ridhi','ridhi.j','Ridhi Jain'],['Sahil','sahil.sanjay','Sahil Sanjay Shingote'],
    ['Sunil P','sunil.p','Sunil Poojari'],['Simran','simran.k','Simran Kaur'],
    ['Ankush Sorot','ankush','Ankush Sorot'],['Avtar Singh','avtar.s','Avtar Singh'],
    ['Ayush Bhardwaj','ayush.b','Ayush Bhardwaj'],['Hitesh Garg','hitesh.g','Hitesh Garg'],
    ['Muskan Dureja','muskan.d','Muskan Dureja'],['Palak Soni','palak','Palak Soni'],
    ['Pradyumn Mishra','pradyumn.mishra','Pradyumn Mishra'],['Ridhdhi Bhatt','ridhdhi.b','Ridhdhi Bhatt'],
    ['Sathya Priya','sathya.p','Sathya Priya'],['Vijay Shelke','vijay.s','Vijay Shelke'],
  ];
  const roster=names.map(([name,email],i)=>({_id:'person-'+i,name,email:email+'@gatpsolutions.com'}));
  for(const [i,[,,name]] of names.entries()) assert.equal(matchPerson(name,roster)?._id,'person-'+i,name);
  assert.equal(buildNameMappings(roster).length,24);
  assert.equal(matchPerson('Ridhi Jain',roster)?.name,'Ridhi');
  assert.equal(matchPerson('Ridhdhi Bhatt',roster)?.name,'Ridhdhi Bhatt');
  assert.equal(matchPerson('Ridhi Bhatt',roster),null);
});
test('Neha short account and known employee IDs match, mismatch or collision is rejected',()=>{
  const roster=[{_id:'k',name:'Kanchan',email:'kanchan.j@gatpsolutions.com'},{_id:'n',name:'Neha',email:'neha.kashyap@gatpsolutions.com'}];
  assert.deepEqual(analyzeMessages([message(k),message(n)],date,roster,bot).matched.map(p=>p.id),['k','n']);
  assert.equal(matchPerson('Neha Kashyap',roster,[],'56'),null);
  assert.equal(matchPerson('Kanchan Jaingaria',roster,[],'121'),null);
  assert.equal(matchPerson('Neha Kashyap',roster,[],'121')?._id,'n');
});
test('editable mappings are exact, validated and leave unrelated stored entries untouched',()=>{
  const roster=[...people,{_id:'s',name:'Simran',email:'simran.k@gatpsolutions.com'}];
  assert.equal(buildNameMappings(roster).find(p=>p.id==='s').zohoName,'Simran Kaur');
  assert.equal(matchPerson('Simran Unknown',roster),null);
  const previous=[{id:'inactive',zohoName:'Previous employee',employeeNumber:'777'}];
  const overrides=validateNameMappings([{id:'s',zohoName:'Example Verified Name',employeeNumber:'200'}],roster,previous);
  assert.equal(overrides.length,2);
  assert.equal(matchPerson('Example Verified Name',roster,overrides,'200')?._id,'s');
  assert.equal(matchPerson('Example Verified Name',roster,overrides,'201'),null);
  assert.throws(()=>validateNameMappings([{id:'s',zohoName:'Neha Kashyap',employeeNumber:''}],roster),/Duplicate employee name/);
  assert.throws(()=>validateNameMappings([{id:'s',zohoName:'Another Name',employeeNumber:'121'}],roster),/Duplicate Zoho employee ID/);
  assert.throws(()=>validateNameMappings([{id:'unknown',zohoName:'Unknown',employeeNumber:''}],roster),/valid Zoho/);
});

test('Zoho export IDs cover all 24 matching staff, preserve leading zeros, and never auto-add unmatched people',()=>{
  const expected = {
    'avtar.s':'131','ridhdhi.b':'130','muskan.d':'128','priyanshi.m':'123','neha.kashyap':'121','vijay.s':'118',
    'sahil.sanjay':'109','sathya.p':'93','ayush.b':'83','pargat.s':'80','lakshi.w':'58','kanchan.j':'56',
    'jaini.s':'49','ankush':'32','pooja':'31','hitesh.g':'07','palak':'06','sunil.p':'19','simran.k':'13','mansi.j':'04',
    'krupali.s':'18','anjali':'11','ridhi.j':'08','pradyumn.mishra':'15',
  };
  const roster=Object.keys(expected).map(email=>({_id:email,name:email,email:email+'@gatpsolutions.com'}));
  const rows=buildNameMappings(roster);
  assert.equal(rows.length,24);
  for (const row of rows) {
    assert.equal(row.employeeNumber,expected[row.id]);
    assert.equal(matchPerson(row.zohoName,roster,[],String(Number(row.employeeNumber)))?._id,row.id);
    assert.equal(matchPerson(row.zohoName,roster,[],'999'),null);
  }
  assert.equal(matchPerson('Divya Kumari',roster,[],'55'),null);
  assert.equal(matchPerson('Pushpendra Singh',roster,[],'90'),null);
  assert.equal(matchPerson('Palak Soni',roster,[],'6')?._id,'palak');
  assert.throws(()=>validateNameMappings([{id:'ridhi.j',zohoName:'Ridhi Jain',employeeNumber:'6'}],roster),/Duplicate Zoho employee ID/);
  assert.equal(buildNameMappings(roster,[{id:'palak',zohoName:'Palak Soni',employeeNumber:'600'}]).find(p=>p.id==='palak').employeeNumber,'600');
});

test('parses both notice formats, matches late applications and uses the leave period', () => {
  const today = '2027-02-03';
  const first = 'Hey Team! just a quick reminder that Example Person 201 is on leave for the  today (03-02-2027)';
  const late = 'Hey Team! just a quick reminder that Sample Person 202 submitted her leave application on 03-02-2027 for the period 03-02-2027';
  const other = 'Hey Team! just a quick reminder that Test Person 203 submitted his leave application on 03-02-2027 for the period 03-02-2027';
  const roster = [{_id:'a',name:'Example Person',email:'a@example.test'},{_id:'b',name:'Sample Person',email:'b@example.test'},{_id:'c',name:'Test Person',email:'c@example.test'}];
  const maps = roster.map((p,i)=>({id:p._id,zohoName:p.name,employeeNumber:String(201+i)}));
  const messages = [first, late, other].map((text,i) => ({bot_id:bot,text,ts:String(Date.parse(today+'T'+['08:45','08:52','09:07'][i]+':00+05:30')/1000)}));
  assert.deepEqual(analyzeMessages(messages,today,roster,bot,maps).matched.map(p=>p.id),['a','b','c']);
  assert.deepEqual(analyzeMessages(messages,'2027-02-04',roster,bot,maps).matched,[]);
  assert.deepEqual(parseLeaveLines(late.replace('for the period 03-02-2027','for the period 04-02-2027'),today),[]);
  assert.deepEqual(parseLeaveLines(late.replace('on 03-02-2027','on 02-02-2027'),today),[{name:'Sample Person',employeeNumber:'202'}]);
  assert.deepEqual(parseLeaveLines(other+' to 05-02-2027','2027-02-04'),[{name:'Test Person',employeeNumber:'203'}]);
  assert.deepEqual(parseLeaveLines(other+' to 32-02-2027',today),[]);
  assert.deepEqual(parseLeaveLines(other.replace('submitted','cancelled'),today),[]);
  assert.deepEqual(analyzeMessages([{...messages[2],bot_id:'B999999999'}],today,roster,bot,maps).matched,[]);
});
test('automatic day leave expires at the 12:30 AM IST availability rollover without deleting history', async () => {
  const records = [
    {memberId:'automatic',date:'2026-12-31',period:false,source:'slack-zoho'},
    {memberId:'manual',date:'2026-12-30',period:true,through:null},
    {memberId:'ended',date:'2026-12-30',period:true,through:'2026-12-31'},
  ];
  const Leave = {find: filter => ({select: () => ({lean: async () => {
    const [single, period] = filter.$or;
    return records.filter(r => r.period !== true
      ? r.date >= single.date.$gte && r.date <= single.date.$lte
      : r.date <= period.date.$lte && (r.through == null || r.through >= period.$or[1].through.$gte));
  }})})};
  const before = leaveAvailabilityDate(new Date('2027-01-01T00:29:59+05:30'));
  const after = leaveAvailabilityDate(new Date('2027-01-01T00:30:00+05:30'));
  assert.deepEqual([...await leaveDates(Leave,before)].sort(), ['automatic:2026-12-31','ended:2026-12-31','manual:2026-12-31']);
  assert.deepEqual([...await leaveDates(Leave,after)], ['manual:2027-01-01']);
  assert.deepEqual([...await leaveDates(Leave,after,after,{currentAvailability:true})], []);
  assert.equal(records.length,3);
  assert.ok((await leaveDates(Leave,before,after)).has('automatic:2026-12-31'));
});


test('12:30 AM rollover closes only previous open manual leave, preserving its past dates and current records', async () => {
  const writes=[];
  const Leave={updateMany:async (...args)=>writes.push(args), updateOne:async (...args)=>writes.push(args)};
  await expireOpenLeaves(Leave,'2027-01-01');
  assert.deepEqual(writes[0],[{period:true,through:null,date:{$lt:'2027-01-01'}},{$set:{through:'2026-12-31'}}]);
  await setCurrentLeave(Leave,'person','2027-01-01',true);
  assert.deepEqual(writes[1],[{_id:'person:2027-01-01'},{$setOnInsert:{memberId:'person',date:'2027-01-01',period:false,source:'manual'}},{upsert:true}]);
});

test('availability does not change at midnight, only at 12:30 AM IST', () => {
  assert.equal(leaveAvailabilityDate(new Date('2027-01-01T00:00:00+05:30')), '2026-12-31');
  assert.equal(leaveAvailabilityDate(new Date('2027-01-01T00:29:59+05:30')), '2026-12-31');
  assert.equal(leaveAvailabilityDate(new Date('2027-01-01T00:30:00+05:30')), '2027-01-01');
  assert.equal(clock(new Date('2027-01-01T00:00:00+05:30')).date, '2027-01-01'); // reporting date unchanged
});
