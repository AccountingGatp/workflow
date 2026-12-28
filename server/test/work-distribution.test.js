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
import { attachPlan, assignmentText, planDate, planHours, planKey } from '../src/daily-work/planning.js';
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

test('Excel review resolves exact descriptions across renamed tasks and never guesses employees or monthly dates', () => {
  const tasks = [{ _id: 'a', title: 'Payment - reports', description: 'Download report\nAutomation per master list: NA', eligible: ['employee'] },{ _id: 'b', title: 'Payment', description: 'Process payment', eligible: ['employee'] }];
  const people = [{ _id: 'employee', name: 'Ridhi', email: 'ridhi@example.test' }];
  const rows = reviewPastedRows('Task\tDescription\tFrequency\tTime\tAssigned To\tDay\nPayment\tDownload report\tWeekly\t0.5\tridhi@example.test\tMonday\nPayment\tProcess payment\tMonthly\t\tRidhdhi\t5th of month',tasks,people,'2026-12-28');
  assert.deepEqual(rows.map(p => [p.workItemId,p.memberId,p.date,p.hours]), [['a','employee','2026-12-28','0.5'],['b','','','']]);
  const unlabeled = reviewPastedRows('Task\tDescription\tTime\tAssigned To\tTarget Date\t\nPayment\tProcess payment\t0.5\tRidhi\t\tFriday',tasks,people,'2026-12-28');
  assert.equal(unlabeled[0].date,'2027-01-01');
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
    const client = await Client.create({name:'Test client'});
    const project = await ClientProject.create({client:client._id,name:'Test project'});
    const general = await ClientProject.create({client:client._id,name:'Other project'});
    await ClientAssignment.create({client:client._id,admin:manager._id});
    await ClientPermission.create({client:client._id,user:employee._id,grantedBy:manager._id});
    const master=await ProjectWorkItem.create({client:client._id,project:project._id,title:'Weekly review task',weeklyHours:'2',frequency:'Weekly',notes:'Existing SOP', responsibleUsers:[employee._id]});
    const second=await ProjectWorkItem.create({client:client._id,project:project._id,title:'Other task',frequency:'As needed'});
    let date=clock().date; if (new Date(date).getUTCDay()===0) date=shiftDate(date,1);
    const models=await dailyModels();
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
      const saved=await request(employee,`/daily-work/day/${date}`,'PUT',{version:draft.version,entries:[...draft.entries,{projectId:secondPlan.projectId,workItemId:secondPlan.workItemId,planId:secondPlan._id,title:secondPlan.title,hours:0.5,priority:'normal',status:'incomplete'},{projectId:generalProject._id,title:'Self-selected work',hours:3,priority:'normal',status:'incomplete'}]});
      await request(employee,`/daily-work/day/${date}/slack`,'POST',{version:saved.version});
      assert.equal(messages.at(-1).channel,'C123456789'); assert.match(messages.at(-1).text,/Assigned by: Anjali/); assert.match(messages.at(-1).text,/Self-selected work/); assert.match(messages.at(-1).text,/4.5 hours total/);
    }
    const untouched=await ProjectWorkItem.findById(master._id).lean(); assert.equal(untouched.weeklyHours,'2'); assert.equal(untouched.notes,'Existing SOP');
  } finally { globalThis.fetch=realFetch; if(server) await new Promise(resolve=>server.close(resolve)); await mongoose.disconnect(); await db.stop(); }
});
