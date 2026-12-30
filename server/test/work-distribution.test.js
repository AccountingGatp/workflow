import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import app, { handleErrors } from '../src/app.js';
import { JWT_SECRET } from '../src/middleware/auth.js';
import { Client, ClientAssignment, ClientProject, ClientPermission, ProjectWorkItem, User } from '../src/models/index.js';
import { dailyModels } from '../src/daily-work/models.js';
import { clock, shiftDate } from '../src/daily-work/dates.js';
import { holidayCalendar, removeHoliday } from '../src/daily-work/holidays.js';
import { attachPlan, assignmentText, planDate, planHours, planKey, nextDue, scheduleSpec, plansForDay, deliverPlans } from '../src/daily-work/planning.js';
import { groupDistributionEntries, deliverSubmission, dailySubmissionText, suppressProjectChannel } from '../src/daily-work/slack.js';
import { shortfallDefaults, parseShortfallSettings, shortfallNotice, loadShortfallNotice } from '../src/daily-work/settings.js';
import { reviewPastedRows } from '../../client/src/work-distribution-import.js';

test('plan helpers validate dates, blank hours, immutable attribution and safe Slack mentions', () => {
  assert.equal(planDate('2026-12-28', '2026-12-28'), '2026-12-28');
  assert.throws(() => planDate('2027-01-03', '2026-12-28'), /Monday through Saturday/);
  assert.throws(() => planDate('2026-12-27', '2026-12-28'), /Choose today/);
  assert.equal(planHours(''), null);
  assert.equal(planHours('1.25'), 1.25);
  assert.throws(() => planHours(0)); assert.throws(() => planHours(25));
  const plan = { _id: planKey('member', '2026-12-28', 'master'), projectId: 'p', workItemId: 'master', hours: 1, assignedByName: 'Anjali' };
  assert.equal(attachPlan({ projectId: 'p', workItemId: 'master', hours: 1 }, { assignedByName: 'Forged' }, null, [plan]).assignedByName, 'Anjali');
  assert.throws(() => attachPlan({ projectId: 'p', workItemId: 'master', hours: 2 }, {}, null, [plan]), /cannot exceed/);
  assert.throws(() => attachPlan({ projectId: 'p', workItemId: 'master', hours: 1 }, { planId: 'forged' }, null, [plan]));
  const msg = assignmentText([{ ...plan, title: 'Task <!channel>', memberName: 'Employee', memberId: 'member', projectName: 'Project', date: '2026-12-28' }], new Map([['member','U123']]));
  assert.match(msg, /<@U123>/); assert.match(msg, /&lt;!channel&gt;/);
});

test('recurring calendar handles every workday, Monday, monthly and weekend rollover',()=>{
  assert.equal(nextDue(scheduleSpec({recurrence:'weekly',weekday:1},'2026-12-29'),'2026-12-29'),'2027-01-04');
  assert.equal(nextDue(scheduleSpec({recurrence:'daily'},'2027-01-03'),'2027-01-03'),'2027-01-04');
  assert.equal(nextDue(scheduleSpec({recurrence:'monthly',monthDay:10},'2027-01-01'),'2027-01-01'),'2027-01-11');
  assert.equal(nextDue(scheduleSpec({recurrence:'monthly',monthDay:3,skipWeekend:true},'2027-04-01'),'2027-04-01'),'2027-04-05');
  assert.equal(nextDue(scheduleSpec({recurrence:'monthly',monthDay:31},'2027-02-02'),'2027-02-02'),'2027-03-01');
  assert.throws(()=>scheduleSpec({recurrence:'weekly',weekday:0},'2027-01-01'));
});

test('Excel review resolves exact descriptions across renamed tasks and never guesses employees or monthly dates', () => {
  const tasks = [{ _id: 'a', title: 'Payment - reports', description: 'Download report\nAutomation per master list: NA', eligible: ['employee'] },{ _id: 'b', title: 'Payment', description: 'Process payment', eligible: ['employee'] }];
  const people = [{ _id: 'employee', name: 'Ridhi', email: 'ridhi@example.test' }];
  const rows = reviewPastedRows('Task\tDescription\tFrequency\tTime\tAssigned To\tDay\nPayment\tDownload report\tWeekly\t0.5\tridhi@example.test\tMonday\nPayment\tProcess payment\tMonthly\t\tRidhdhi\t5th of month',tasks,people,'2026-12-28');
  assert.deepEqual(rows.map(p => [p.workItemId,p.memberId,p.date,p.hours]), [['a','employee','2026-12-28','0.5'],['b','','2026-12-28','']]);
  const unlabeled = reviewPastedRows('Task\tDescription\tTime\tAssigned To\tTarget Date\t\nPayment\tProcess payment\t0.5\tRidhi\t\tFriday',tasks,people,'2026-12-28');
  assert.equal(unlabeled[0].date,'2027-01-01');
});

test('future preview calculates upcoming recurring occurrences without writing',async()=>{
  const today=clock().date,tomorrow=shiftDate(today,1);
  const date=new Date(tomorrow).getUTCDay()===0?shiftDate(tomorrow,1):tomorrow;
  const yesterday=shiftDate(today,-1);
  const base={memberId:'m',projectId:'p',workItemId:'t',date:yesterday,assignedByName:'Manager',hours:1};
  const active={...base,_id:'active'};
  const completed={...base,_id:'root',workItemId:'recurring',completedDate:today,recurrence:'weekly',weekday:new Date(date).getUTCDay()};
  const later={...base,_id:'later',date,workItemId:'future'};
  const query=rows=>({sort(){return this},select(){return this},session(){return this},async lean(){return rows}});
  const models={PlannedWork:{find:()=>query([active,completed,later]),findById:()=>query(null),findOneAndUpdate(){throw new Error('Future preview must not write');}},Submission:{find:()=>query([])}};
  const rows=await plansForDay(models,'m',date,['p'],null,{holidays:new Set()});
  assert.ok(rows.some(p=>p._id==='active'&&p.carriedForward));
  assert.ok(rows.some(p=>p._id==='later'));
  assert.ok(rows.some(p=>p.seriesId==='root'&&p.date===date&&p.preview));
  assert.ok(!rows.some(p=>p._id==='root'));
});
test('project Slack routing is assignment-specific and never leaks custom or other channel tasks',()=>{
  const entry=(id,projectId='p',workItemId='t')=>({planId:id,projectId,workItemId,title:id||'self-selected'});
  const plan=(id,channelId)=>({_id:id,projectId:'p',workItemId:'t',channelId});
  const rows=[entry('a'),entry('b'),entry('c'),entry('d'),entry('wrong','other'),entry('cancel'),entry(''),entry('main')];
  const plans=[plan('a','C987654321'),plan('b','C987654321'),plan('c','C111111111'),plan('d',''),plan('wrong','C987654321'),{...plan('cancel','C987654321'),supersededAt:new Date()},plan('main','C123456789')];
  assert.deepEqual(groupDistributionEntries(rows,plans,'C123456789').map(g=>[g.channelId,g.entries.map(e=>e.title)]),[['C987654321',['a','b']],['C111111111',['c']]]);
});

test('Super Admin assignments stay in Team Meet, including legacy and recurring rows; Manager and TL project routing is unchanged',()=>{
  const main='C123456789', channel='C987654321', superIds=new Set(['owner']);
  const plans=[
    {_id:'owner-now',assignedBy:'former-owner',assignedByRole:'super_admin'},
    {_id:'owner-legacy',assignedBy:'owner'},
    {_id:'owner-recurring',assignedBy:'owner',assignedByRole:'super_admin',seriesId:'root'},
    {_id:'manager',assignedBy:'manager',assignedByRole:'manager'},
    {_id:'tl',assignedBy:'tl',assignedByRole:'admin'},
    {_id:'legacy-manager',assignedBy:'manager'},
  ].map(p=>({...p,channelId:channel,projectId:'p',workItemId:p._id}));
  const rows=plans.map(p=>({planId:p._id,projectId:p.projectId,workItemId:p.workItemId,title:p._id,projectName:'Project',hours:1,priority:'normal'}));
  rows.push({title:'Self-selected',projectId:'p',projectName:'Project',hours:1,priority:'normal'});
  const groups=groupDistributionEntries(rows,plans,main,superIds);
  assert.deepEqual(groups.map(g=>[g.channelId,g.entries.map(e=>e.title)]),[[channel,['manager','tl','legacy-manager']]]);
  const teamMeet=dailySubmissionText({memberName:'Staff',date:'2026-12-30',entries:rows});
  for(const row of rows) assert.ok(teamMeet.includes(row.title));
  assert.match(teamMeet,/7 hours total/);
  assert.equal(suppressProjectChannel(plans[0],channel,main,superIds),true);
  assert.equal(suppressProjectChannel(plans[0],main,main,superIds),false);
  assert.equal(suppressProjectChannel(plans[3],channel,main,superIds),false);
});
test('immediate assignment notification skips Super Admin rows but sends permitted manager rows',async t=>{
  const main='C123456789',channel='C987654321',oldMain=process.env.DAILY_WORK_SLACK_CHANNEL;
  process.env.DAILY_WORK_SLACK_CHANNEL=main;
  t.mock.method(User,'distinct',async()=>['owner']);
  t.mock.method(User,'find',()=>({select(){return this},async lean(){return []}}));
  const row = (_id,assignedBy,assignedByRole)=>({_id,assignedBy,assignedByRole,memberId:'m',memberName:'Staff',projectName:'Project',date:'2026-12-30',title:_id,hours:1});
  const plans=[row('owner-task','owner',undefined),row('manager-task','manager','manager')];
  const writes=[],messages=[];
  const models={PlannedWork:{findOneAndUpdate:filter=>({lean:async()=>plans.find(p=>p._id===filter._id)}),updateOne:async(...args)=>writes.push(args),updateMany:async()=>{}}};
  try {
    await deliverPlans(models,plans.map(p=>p._id),channel,async(text,opts)=>{messages.push({text,...opts});return{ts:'1.1'}});
    assert.equal(writes[0][1].$set.delivery,'suppressed');
    assert.equal(messages.length,1);assert.match(messages[0].text,/manager-task/);assert.doesNotMatch(messages[0].text,/owner-task/);
    await deliverPlans(models,['owner-task'],main,async(text,opts)=>{messages.push({text,...opts});return{ts:'1.2'}});
    assert.match(messages[1].text,/owner-task/);
  } finally {if(oldMain===undefined)delete process.env.DAILY_WORK_SLACK_CHANNEL;else process.env.DAILY_WORK_SLACK_CHANNEL=oldMain;}
});

test('shortfall threshold, exclusions, and valid People mentions', () => {
  const member = { role: 'employee' }, recipient = { slackUserId: 'U987654321' };
  const notice = (hours, settings = shortfallDefaults, person = member, target = recipient, leave = false) =>
    shortfallNotice({ entries: hours.map(hours => ({ hours })) }, settings, person, target, leave);
  assert.match(notice([4, 3]), /shortfall: 1.5h.*\n<@U987654321>.*7h \/ 8.5h/);
  assert.equal(notice([4.2, 4.3]), '');
  assert.equal(notice([9]), '');
  assert.equal(notice([8.49]).includes('0.01h'), true);
  assert.equal(notice([7], { ...shortfallDefaults, enabled: false }), '');
  assert.equal(notice([7], shortfallDefaults, { role: 'manager' }), '');
  assert.equal(notice([7], shortfallDefaults, { role: 'super_admin' }), '');
  assert.ok(notice([7], shortfallDefaults, { role: 'admin' }));
  assert.ok(notice([7], shortfallDefaults, { role: 'hr' }));
  assert.equal(notice([7], shortfallDefaults, member, recipient, true), '');
  assert.ok(notice([7], { ...shortfallDefaults, excludeLeave: false }, member, recipient, true));
  assert.equal(notice([7], shortfallDefaults, member, { slackUserId: '<!channel>' }), '');
  assert.equal(notice([]), '');
  for (const minimumHours of [0, 25, 8.555, '8.5', NaN]) assert.throws(() => parseShortfallSettings({...shortfallDefaults, minimumHours}));
  assert.equal(parseShortfallSettings({...shortfallDefaults, minimumHours: 8.51}).minimumHours, 8.51);
});

test('existing submission delivery adds the live People mention with no extra Slack request', async t => {
  const messages = [];
  const originalToken = process.env.DAILY_WORK_SLACK_TOKEN, originalChannel = process.env.DAILY_WORK_SLACK_CHANNEL;
  process.env.DAILY_WORK_SLACK_TOKEN = 'mock-only';
  process.env.DAILY_WORK_SLACK_CHANNEL = 'C123456789';
  t.after(() => {
    if (originalToken === undefined) delete process.env.DAILY_WORK_SLACK_TOKEN; else process.env.DAILY_WORK_SLACK_TOKEN = originalToken;
    if (originalChannel === undefined) delete process.env.DAILY_WORK_SLACK_CHANNEL; else process.env.DAILY_WORK_SLACK_CHANNEL = originalChannel;
  });
  const member = { role:'employee', slackUserId:'U123456789' };
  let recipient = { slackUserId:'U987654321' }, settings = shortfallDefaults, onLeave = false;
  const query = value => ({ select(){ return this; }, async lean(){ return value; } });
  t.mock.method(User,'findById',()=>query(member));
  t.mock.method(User,'findOne',filter=>{assert.equal(filter.email,'hitesh.g@gatpsolutions.com');return query(recipient);});
  t.mock.method(globalThis,'fetch',async (url,opts) => {
    assert.equal(url,'https://slack.com/api/chat.postMessage');
    messages.push(JSON.parse(opts.body));
    return Response.json({ok:true,ts:'123.456',channel:'C123456789'});
  });
  let sending;
  const models = {
    Submission: {
      async findOneAndUpdate(filter,update) { return filter.delivery?.$in ? sending : {...sending,...update.$set}; },
    },
    ShortfallSetting:{findById:()=>query(settings)},
    Leave:{exists:async()=>onLeave},
  };
  const send = async (hours,thread) => {
    sending = {_id:'submission',__v:1,memberId:'member',memberName:'Staff',date:'2026-12-30',slackTs:thread,
      entries:hours.map((hours,i)=>({projectId:'p'+i,projectName:'Project '+i,title:'Work',hours,priority:'normal'}))};
    const result=await deliverSubmission(models,'submission');
    assert.equal(result.delivery,'sent');
    return messages.at(-1);
  };
  assert.match((await send([3,4])).text,/<@U987654321>/);
  assert.equal(messages.length,1);
  recipient={slackUserId:'U987654322'};
  const reply=await send([7],'123.456');
  assert.equal(reply.thread_ts,'123.456');assert.match(reply.text,/<@U987654322>/);
  assert.doesNotMatch((await send([4,4.5])).text,/<@U98765432[12]>/);
  onLeave=true;assert.doesNotMatch((await send([7])).text,/shortfall/);
  onLeave=false;settings={...shortfallDefaults,enabled:false};assert.doesNotMatch((await send([7])).text,/shortfall/);
  settings=shortfallDefaults;recipient=null;assert.doesNotMatch((await send([7])).text,/shortfall/);
  assert.equal(messages.length,6);
});

test('dated assignments remain separate until employee submits, honour access and budgets, and notify only once', async () => {
  const db = await MongoMemoryReplSet.create({ replSet: { count: 1, args: ['--nounixsocket', '--setParameter','diagnosticDataCollectionEnabled=false'] } });
  const realFetch = globalThis.fetch;
  let server;
  const messages = [];
  let reject = false;
  try {
    await mongoose.connect(db.getUri('workflow_planning_test'));
    process.env.DAILY_WORK_DB_NAME = 'daily_planning_test';
    process.env.DAILY_WORK_SLACK_TOKEN = 'test-only'; process.env.DAILY_WORK_SLACK_CHANNEL = 'C123456789';
    globalThis.fetch = (url, options) => {
      if (String(url).startsWith('https://slack.com/api/users.conversations?')) return Promise.resolve(Response.json({ok:true, channels:[{id:'C987654321',name:'client-project'}]}));
      if (String(url) === 'https://slack.com/api/chat.postMessage') {
        messages.push(JSON.parse(options.body));
        return Promise.resolve(Response.json(reject ? {ok:false,error:'not_in_channel'} : {ok:true, ts:`${messages.length}.000001`, channel:JSON.parse(options.body).channel}));
      }
      return realFetch(url, options);
    };
    handleErrors(app); server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api`;
    async function request(user,path,method='GET',body,status=200) {
      const response = await fetch(base+path,{method,headers:{'content-type':'application/json',authorization:`Bearer ${jwt.sign({sub:String(user._id)},JWT_SECRET)}`},body:body && JSON.stringify(body)});
      const data=await response.json(); assert.equal(response.status,status,JSON.stringify(data)); return data;
    }
    const person = (name,role) => User.create({name,role,email:`${name.toLowerCase()}@example.test`,slackUserId:'U123456789'});
    const [manager,employee,other,hr,superadmin] = await Promise.all([person('Anjali','manager'),person('Staff','employee'),person('Other','employee'),person('HR','hr'),person('Owner','super_admin')]);
    const hitesh = await User.create({name:'Hitesh',email:'hitesh.g@gatpsolutions.com',role:'manager',slackUserId:'U987654321'});
    const endpoint = '/daily-work/settings/shortfall';
    await request(employee,endpoint,'GET',undefined,403);
    await request(manager,endpoint,'PUT',shortfallDefaults,403);
    const initial = await request(superadmin,endpoint);
    assert.equal(initial.settings.minimumHours,8.5);
    assert.equal(initial.settings.recipientId,String(hitesh._id));
    assert.equal(initial.recipientReady,true);
    await request(superadmin,endpoint,'PUT',{...initial.settings,minimumHours:25},400);
    const savedSettings = await request(superadmin,endpoint,'PUT',initial.settings);
    assert.equal(savedSettings.settings.recipientId,String(hitesh._id));
    assert.equal(messages.length,0);
    const client = await Client.create({name:'Test client'});
    const project = await ClientProject.create({client:client._id,name:'Test project'});
    const general = await ClientProject.create({client:client._id,name:'Other project'});
    await ClientAssignment.create({client:client._id,admin:manager._id});
    await ClientPermission.create({client:client._id,user:employee._id,grantedBy:manager._id});
    const master=await ProjectWorkItem.create({client:client._id,project:project._id,title:'Weekly review task',weeklyHours:'2',frequency:'Weekly',notes:'Existing SOP', responsibleUsers:[employee._id]});
    const second=await ProjectWorkItem.create({client:client._id,project:project._id,title:'Other task',frequency:'As needed'});
    let date=clock().date; if (new Date(date).getUTCDay()===0) date=shiftDate(date,1);
    const models=await dailyModels();
    // These legacy fixtures are date-relative and independent of the holiday calendar.
    for (const h of await holidayCalendar(models)) await removeHoliday(models,h.date);
    const root=`/work-distribution/projects/${project._id}`;
    await request(employee,root,'GET',undefined,403); await request(hr,root,'GET',undefined,403);
    const options=await request(manager,root+`?from=${date}`); assert.equal(options.tasks.length,2); assert.ok(options.people.some(p=>p._id===String(employee._id)));
    const row={workItemId:String(master._id),memberId:String(employee._id),date,hours:1,priority:'high'};
    await request(manager,root+'/confirm','POST',{rows:[row],channelId:'C000000000'},400);
    await request(manager,root+'/confirm','POST',{rows:[{...row,memberId:String(other._id)}],channelId:'C987654321'},400);
    await request(manager,root+'/confirm','POST',{rows:[{...row,memberId:String(superadmin._id)}],channelId:'C987654321'},400);
    const result=await request(manager,root+'/confirm','POST',{rows:[row],channelId:'C987654321'});
    assert.equal(result.created,1); assert.equal(result.assignments[0].delivery,'sent'); assert.equal(messages.length,1); assert.equal(messages[0].channel,'C987654321'); assert.match(messages[0].text,/Anjali/);
    assert.equal(await models.Submission.countDocuments(),0);
    const repeat=await request(manager,root+'/confirm','POST',{rows:[row],channelId:'C987654321'}); assert.equal(repeat.created,0); assert.equal(messages.length,1);
    await request(manager,root+'/confirm','POST',{rows:[{...row,hours:2}],channelId:'C987654321'},400);
    const own=await request(employee,`/work-distribution/mine?date=${date}`); assert.equal(own.assignments.length,1);
    assert.equal((await request(other,`/work-distribution/mine?date=${date}`)).assignments.length,0);
    reject=true;
    const otherRow={...row,workItemId:String(second._id),hours:''};
    const failure=await request(manager,root+'/confirm','POST',{rows:[otherRow],channelId:'C987654321'});
    assert.equal(failure.assignments[0].delivery,'failed'); assert.equal(failure.assignments[0].hours,null);
    reject=false; const retried=await request(manager,`/work-distribution/assignments/${failure.assignments[0]._id}/retry`,'POST'); assert.equal(retried.delivery,'sent');
    await request(manager,`/work-distribution/assignments/${failure.assignments[0]._id}/retry`,'POST',{},409);
    if(date===clock().date) {
      const day=await request(employee,`/daily-work/day/${date}`); assert.equal(day.plans.length,2);
      const first=day.plans.find(p=>p.workItemId===String(master._id));
      const secondPlan=day.plans.find(p=>p.workItemId===String(second._id));
      const generalProject=day.projects.find(p=>p.workflowProjectId===String(general._id));
      const entry={projectId:first.projectId,workItemId:first.workItemId,planId:first._id,title:first.title,hours:1,priority:'high',status:'incomplete'};
      await request(employee,`/daily-work/day/${date}`,'PUT',{entries:[{...entry,hours:2}]},400);
      const draft=await request(employee,`/daily-work/day/${date}`,'PUT',{entries:[{...entry,assignedByName:'Forged'}]}); assert.equal(draft.entries[0].assignedByName,'Anjali');
      await request(employee,`/daily-work/day/${date}/slack`,'POST',{version:draft.version},400);
      const saved=await request(employee,`/daily-work/day/${date}`,'PUT',{version:draft.version,entries:[...draft.entries,{projectId:secondPlan.projectId,workItemId:secondPlan.workItemId,planId:secondPlan._id,title:secondPlan.title,hours:0.5,priority:'high',status:'incomplete'},{projectId:generalProject._id,title:'Self-selected work',hours:3,priority:'normal',status:'incomplete'}]});
      await request(employee,`/daily-work/day/${date}/slack`,'POST',{version:saved.version});
      const main=messages.find(m=>m.channel==='C123456789'); assert.match(main.text,/Assigned by: Anjali/); assert.match(main.text,/Self-selected work/); assert.match(main.text,/4.5 hours total/); assert.match(main.text, /<@U987654321>.*4.5h \/ 8.5h/);
      const group=messages.at(-1); assert.equal(group.channel,'C987654321'); assert.match(group.text,/1.5 hours total/); assert.doesNotMatch(group.text,/Self-selected work/); assert.match(group.text, /<@U987654321>.*4.5h \/ 8.5h/);
      const submission = { memberId:String(employee._id), date, entries:[{hours:7}] };
      await User.updateOne({_id:hitesh._id},{$set:{slackUserId:'U987654322'}});
      assert.match(await loadShortfallNotice(models,submission,employee),/<@U987654322>/);
      await models.Leave.create({_id:'shortfall-leave-test',memberId:String(employee._id),date});
      assert.equal(await loadShortfallNotice(models,submission,employee),'');
      await models.Leave.deleteOne({_id:'shortfall-leave-test'});
      await request(superadmin,endpoint,'PUT',{...initial.settings,enabled:false});
      assert.equal(await loadShortfallNotice(models,submission,employee),'');
    }
    if(date===clock().date) {
      const existingPlan = (await models.PlannedWork.find({memberId:String(employee._id)}).lean())[0];
      const recurringMaster = await ProjectWorkItem.create({client:client._id,project:project._id,title:'Carry forward',frequency:'As needed'});
      const prior=shiftDate(date,-2);
      const { _id,createdAt,updatedAt,__v,...details }=existingPlan;
      const planId=planKey(String(employee._id),prior,String(recurringMaster._id));
      await models.PlannedWork.create({...details,_id:planId,workItemId:String(recurringMaster._id),title:'Carry forward',date:prior,hours:1,recurrence:'daily'});
      const carried=await plansForDay(models,String(employee._id),date,[existingPlan.projectId]);
      assert.ok(carried.some(p=>p._id===planId&&p.carriedForward));
      await request(manager,`/work-distribution/assignments/${planId}/status`,'PATCH',{status:'complete'});
      const done=await plansForDay(models,String(employee._id),date,[existingPlan.projectId]);assert.ok(!done.some(p=>p._id===planId));
      const previous=shiftDate(date,-1);
      await models.PlannedWork.updateOne({_id:planId},{$set:{completedDate:previous}});
      const next=await plansForDay(models,String(employee._id),date,[existingPlan.projectId]);
      assert.ok(next.some(p=>p.seriesId===planId));
      const duplicate=await plansForDay(models,String(employee._id),date,[existingPlan.projectId]);
      assert.equal(duplicate.filter(p=>p.seriesId===planId).length,1);
    }
    const manual=await request(manager,root+'/master-task','POST',{title:'New project task',description:'Saved from distribution',frequency:'As needed',hours:1});
    const manualAgain=await request(manager,root+'/master-task','POST',{title:'New project task',description:'Saved from distribution',frequency:'As needed',hours:1});
    assert.equal(manual._id,manualAgain._id);
    const unscheduled={workItemId:manual._id,memberId:String(employee._id),date,hours:1,recurrence:'unscheduled',priority:'normal'};
    const beforeMessages=messages.length;
    const pending=await request(manager,root+'/confirm','POST',{rows:[unscheduled],notify:false});
    assert.equal(pending.created,1);assert.equal(pending.assignments[0].delivery,'unconfigured');assert.equal(messages.length,beforeMessages);
    assert.ok(!(await request(employee,`/work-distribution/mine?date=${date}`)).assignments.some(p=>p.workItemId===manual._id));
    const scheduled=await request(manager,root+'/confirm','POST',{rows:[{...unscheduled,recurrence:'weekly',weekday:new Date(date).getUTCDay()}],notify:false});
    assert.equal(scheduled.created,1);assert.ok((await models.PlannedWork.findById(pending.assignments[0]._id)).supersededAt);
    const future=shiftDate(date,1+(new Date(shiftDate(date,1)).getUTCDay()===0?1:0));
    const editRow={...unscheduled,workItemId:manual._id,date:future,recurrence:'once',hours:0.5,channelId:'C987654321'};
    await request(employee,`/work-distribution/assignments/${scheduled.assignments[0]._id}`,'PATCH',editRow,403);
    const edited=await request(manager,`/work-distribution/assignments/${scheduled.assignments[0]._id}`,'PATCH',editRow);
    assert.equal(edited.assignments[0].date,future);
    assert.equal((await request(employee,`/work-distribution/mine?date=${future}`)).assignments.find(p=>p.workItemId===manual._id).hours,0.5);
    const weekStart=shiftDate(future,-((new Date(future).getUTCDay()+6)%7));
    const beforeWeek={plans:await models.PlannedWork.countDocuments(),submissions:await models.Submission.countDocuments(),messages:messages.length};
    const week=await request(employee,`/work-distribution/mine/week?from=${weekStart}`);
    assert.equal(week.days.length,6);
    const scheduledDay=week.days.find(d=>d.date===future);
    const calendarTask=scheduledDay.assignments.find(p=>p._id===edited.assignments[0]._id);
    assert.equal(calendarTask.hours,0.5);assert.equal(calendarTask.assignedByName,'Anjali');
    assert.equal(calendarTask.channelId,undefined);assert.equal(calendarTask.memberId,undefined);
    assert.ok(!week.days.filter(d=>d.date<future).some(d=>d.assignments.some(p=>p._id===calendarTask._id)));
    const otherWeek=await request(other,`/work-distribution/mine/week?from=${weekStart}&memberId=${employee._id}`);
    assert.ok(otherWeek.days.every(d=>d.assignments.length===0));
    const hrWeek=await request(hr,`/work-distribution/mine/week?from=${weekStart}`);
    assert.ok(hrWeek.days.every(d=>d.assignments.length===0));
    await request(employee,`/work-distribution/mine/week?from=${shiftDate(weekStart,1)}`,'GET',undefined,400);
    assert.deepEqual({plans:await models.PlannedWork.countDocuments(),submissions:await models.Submission.countDocuments(),messages:messages.length},beforeWeek);
    const dayPreview=await request(employee,`/daily-work/day/${future}`);
    assert.ok(dayPreview.plans.some(p=>p._id===calendarTask._id&&p.hours===calendarTask.hours));
    await request(manager,`/work-distribution/assignments/${edited.assignments[0]._id}`,'PATCH',{channelOnly:true,channelId:''});
    assert.equal((await models.PlannedWork.findById(edited.assignments[0]._id)).channelId,'');
    await request(manager,`/work-distribution/assignments/${edited.assignments[0]._id}`,'DELETE');
    assert.ok(!(await request(employee,`/work-distribution/mine?date=${future}`)).assignments.some(p=>p.workItemId===manual._id));
    const self=await request(manager,root+'/confirm','POST',{rows:[{...unscheduled,memberId:String(manager._id),recurrence:'unscheduled'}],notify:false});
    assert.equal(self.created,1);
    const untouched=await ProjectWorkItem.findById(master._id).lean(); assert.equal(untouched.weeklyHours,'2'); assert.equal(untouched.notes,'Existing SOP');
  } finally { globalThis.fetch=realFetch; if(server) await new Promise(resolve=>server.close(resolve)); await mongoose.disconnect(); await db.stop(); }
});
