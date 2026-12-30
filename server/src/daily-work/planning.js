import { createHash } from 'node:crypto';
import { Router } from 'express';
import { Types } from 'mongoose';
import { Client, ClientProject, ProjectWorkItem, User } from '../models/index.js';
import { ah, HttpError, requireRole } from '../middleware/auth.js';
import { canEditProjectWork, canSeeProject, isSuper, taskPortfolio, audit } from '../services/access.js';
import { dailyModels, withBudgetTransaction } from './models.js';
import { clock, dateValue, shiftDate } from './dates.js';
import { listClientWork, syncClientProjects } from './workflow-links.js';
import { catalogAvailability, isReview, withClientBudgets } from './budgets.js';
import { listSlackChannels, postSlack, slackPerson, slackChannelIdPattern, assignmentSuperIds, suppressProjectChannel } from './slack.js';
import { leaveDates } from './leave.js';
import { holidayCalendar, holidayDates, nextWorkingDate } from './holidays.js';

const roles = ['super_admin', 'manager', 'admin'];
const bad = (message) => { throw new HttpError(400, message); };
const id = (value) => { if (typeof value !== 'string' || !Types.ObjectId.isValid(value)) bad('Select a valid record'); return value; };
export const planKey = (memberId, date, workItemId) => createHash('sha256').update(`${memberId}:${date}:${workItemId}`).digest('hex');
export const planHours = (value) => {
  if (value == null || value === '') return null;
  if (!['number', 'string'].includes(typeof value) || !String(value).trim()) bad('Enter valid hours');
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 24 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-7) bad('Enter hours between 0.01 and 24');
  return Math.round(n * 100) / 100;
};
export function planDate(value, now = clock().date) {
  const date = dateValue(value);
  if (date < now || date > shiftDate(now, 90)) bad('Choose today or a date within the next 90 days');
  if (new Date(date).getUTCDay() === 0) bad('Select Monday through Saturday');
  return date;
}
export function scheduleSpec(input, start) {
  const recurrence = input.recurrence || 'once';
  if (!['once', 'daily', 'weekly', 'monthly','unscheduled'].includes(recurrence)) bad('Choose a valid repeat schedule');
  const weekday = Number(input.weekday ?? new Date(start).getUTCDay());
  const monthDay = Number(input.monthDay ?? start.slice(-2));
  if (recurrence === 'weekly' && (!Number.isInteger(weekday) || weekday < 1 || weekday > 6)) bad('Choose Monday through Saturday');
  if (recurrence === 'monthly' && (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31)) bad('Choose a day from 1 to 31');
  return { recurrence, ...(recurrence === 'weekly' && { weekday }), ...(recurrence === 'monthly' && { monthDay, skipWeekend: !!input.skipWeekend }) };
}
export function nextDue(spec, start) {
  if (['once','unscheduled'].includes(spec.recurrence) || !spec.recurrence) return start;
  if (spec.recurrence === 'monthly') {
    const first = new Date(start.slice(0,7) + '-01');
    // Include prior month in case a weekend at its end rolls into this month.
    first.setUTCMonth(first.getUTCMonth() - 1);
    for (let i = 0; i < 4; i++) {
      const y = first.getUTCFullYear(), m = first.getUTCMonth();
      const last = new Date(Date.UTC(y,m+1,0)).getUTCDate();
      let d = new Date(Date.UTC(y,m,Math.min(spec.monthDay,last))).toISOString().slice(0,10);
      while (new Date(d).getUTCDay() === 0 || (spec.skipWeekend && new Date(d).getUTCDay() === 6)) d = shiftDate(d,1);
      if (d >= start) return d;
      first.setUTCMonth(first.getUTCMonth()+1);
    }
  }
  for (let n = 0; n < 8; n++) {
    const d = shiftDate(start,n), weekday = new Date(d).getUTCDay();
    if (spec.recurrence === 'daily' ? weekday !== 0 : weekday === spec.weekday) return d;
  }
  bad('Invalid recurring schedule');
}
export const scheduleLabel = p => p.recurrence === 'unscheduled' ? 'Not scheduled' : p.recurrence === 'daily' ? 'Every workday' : p.recurrence === 'weekly' ? 'Every ' + ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][p.weekday] : p.recurrence === 'monthly' ? 'Monthly on day ' + p.monthDay : p.date;
async function projectFor(user, value) {
  const project = await ClientProject.findOne({ _id: id(value), deletedAt: null }).lean();
  if (!project || !await Client.exists({ _id: project.client, status: { $ne: 'inactive' } })) throw new HttpError(404, 'Project not found');
  if (!await canEditProjectWork(user, project)) throw new HttpError(403, 'Project access denied');
  return project;
}
const escape = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function assignmentText(rows, slackIds = new Map()) {
  const lines = [':clipboard: *Work assigned*', `Project: *${escape(rows[0].projectName)}*`, `Assigned by: ${escape(rows[0].assignedByName)}`];
  for (const row of rows) lines.push(`• ${slackPerson(row.memberName, slackIds.get(row.memberId))} — ${escape(row.title)}${row.hours == null ? '' : ` (${row.hours}h)`} · ${scheduleLabel(row)}`);
  lines.push('Open Workflow → Daily Work to log and submit your tasks.');
  return lines.join('\n');
}
export async function deliverPlans(models, ids, channelId, deliver = postSlack) {
  if (!ids.length) return;
  const sending = [];
  const superIds = await assignmentSuperIds();
  for (const _id of ids) {
    const row = await models.PlannedWork.findOneAndUpdate({ _id, channelId, supersededAt:{$exists:false}, delivery: { $in: ['pending', 'failed'] } },
      { $set: { delivery: 'sending', deliveryAt: new Date() } }, { returnDocument: 'after' }).lean();
    if (row && suppressProjectChannel(row,channelId,process.env.DAILY_WORK_SLACK_CHANNEL,superIds)) {
      await models.PlannedWork.updateOne({_id,delivery:'sending'},{$set:{delivery:'suppressed'}});
    } else if (row) sending.push(row);
  }
  if (!sending.length) return;
  const filter = { _id: { $in: sending.map(row => row._id) }, delivery: 'sending' };
  try {
    const people = await User.find({ _id: { $in: sending.map(row => row.memberId) } }).select('+slackUserId').lean();
    const result = await deliver(assignmentText(sending, new Map(people.map(p => [String(p._id), p.slackUserId]))), { channel: channelId });
    await models.PlannedWork.updateMany(filter, { $set: { delivery: 'sent', slackTs: result.ts } });
  } catch (error) {
    await models.PlannedWork.updateMany(filter, { $set: { delivery: error.definite ? 'failed' : 'uncertain' } });
  }
}

// A recurring series has only one open occurrence. Unfinished occurrences carry forward
// unchanged; after completion, the next due date is calculated from that completion date.
async function planSources(models, memberId, date, projectIds, session) {
  const filter = { memberId, projectId: { $in: projectIds }, date: { $lte: date }, recurrence:{$ne:'unscheduled'}, supersededAt:{$exists:false} };
  const rows = await models.PlannedWork.find(filter).sort('date createdAt').session(session || null).lean();
  const ids = rows.map(p => p._id);
  const submissions = ids.length ? await models.Submission.find({ memberId, date: { $lte: date }, 'entries.planId': { $in: ids } }).select('date entries.planId entries.status').sort('date').session(session || null).lean() : [];
  return { rows, submissions };
}
export async function plansForDay(models, memberId, date, projectIds, session, options = {}) {
  const today = clock().date;
  const future = date > today;
  const source = options.source || await planSources(models, memberId, date, projectIds, session);
  const rows = source.rows.filter(p=>p.date<=date);
  const holidays = options.holidays || await holidayDates(models);
  const nonWorkingDay = holidays.has(date) || new Date(date).getUTCDay() === 0;
  const submissions = source.submissions.filter(s=>s.date<=date);
  const completion = new Map();
  for (const doc of submissions) for (const e of doc.entries) if (e.planId && e.status === 'complete') completion.set(e.planId, doc.date);
  const completed = p => p.completedDate && p.completedDate <= date ? p.completedDate : completion.get(p._id);
  const roots = rows.filter(p => !p.seriesId && p.recurrence && p.recurrence !== 'once');
  for (const root of roots) {
    const latest = rows.filter(p => p._id === root._id || p.seriesId === root._id).at(-1);
    const done = completed(latest);
    if (!done || done >= date) continue;
    const due = nextDue(root, shiftDate(done,1));
    if (due > date || nonWorkingDay || (!future && date !== today)) continue;
    let _id = planKey(root.memberId,due,root.workItemId);
    const existing = await models.PlannedWork.findById(_id).session(session || null).lean();
    if(existing?.supersededAt) _id = createHash('sha256').update(root._id+':'+due+':'+root.updatedAt).digest('hex');
    const { createdAt, updatedAt, __v, completedDate, completedBy, deliveryAt, slackTs, ...copy } = root;
    const occurrence = { ...copy, _id, date: due, seriesId: root._id, recurrence: 'once', delivery: 'scheduled' };
    const p = future || options.readOnly ? { ...occurrence, preview: true } : await models.PlannedWork.findOneAndUpdate({ _id }, { $setOnInsert: occurrence }, { upsert: true, returnDocument: 'after', session: session || null }).lean();
    if (!rows.some(r => r._id === p._id)) rows.push(p);
  }
  // On a historical date show its saved entries and open obligations as of that date.
  const loggedToday = new Set(submissions.filter(d => d.date === date).flatMap(d => d.entries.map(e => e.planId)));
  return rows.filter(p => loggedToday.has(p._id) || (options.includeCompleted && completed(p)===date) || (!nonWorkingDay && (!completed(p) || (options.includeCompleted && (p.date===date || completed(p)===date)))))
    .map(p => ({ ...p, completed: !!completed(p), carriedForward: p.date < date }))
    .sort((a,b) => a.date.localeCompare(b.date));
}

// Only server-verified plan metadata is copied to Daily Work, never a client-supplied manager name.
export function attachPlan(row, input, existing, plans) {
  const matching = plans.find(plan => plan.projectId === row.projectId && plan.workItemId === row.workItemId && (!input.planId || plan._id === input.planId));
  if (input.planId && input.planId !== (matching?._id || existing?.planId)) bad('This assignment is unavailable for the selected task and date');
  if (existing?.planId && (existing.projectId !== row.projectId || existing.workItemId !== row.workItemId)) bad('Assigned tasks cannot be changed to a different task');
  if (matching && matching.hours != null && row.hours !== matching.hours && !(existing?.planId === matching._id && existing.hours === row.hours)) bad(`Assigned hours cannot exceed or change ${matching.hours} h`);
  if (matching && matching.priority && row.priority !== matching.priority && !(existing?.planId === matching._id && existing.priority === row.priority)) bad('Assigned priority cannot be changed');
  if (existing?.planId && (!matching || matching.hours == null) && (row.hours !== existing.hours || row.priority !== existing.priority)) bad('Assigned task hours and priority cannot be changed');
  if (matching) { row.planId = matching._id; row.assignedByName = matching.assignedByName; }
  else if (existing?.planId) { row.planId = existing.planId; row.assignedByName = existing.assignedByName; }
  return row;
}

const r = Router();
async function visiblePlanIds(user, plans) {
  const activeTaskIds = new Set((await ProjectWorkItem.distinct('_id', { _id: { $in: plans.map(p => p.workItemId) }, active: { $ne: false } })).map(String));
  const projects = await ClientProject.find({ _id: { $in: plans.map(p => p.workflowProjectId) }, deletedAt: null }).lean();
  const activeClients = new Set((await Client.distinct('_id',{_id:{$in:projects.map(p=>p.client)},status:{$ne:'inactive'}})).map(String));
  const visible = new Set((await Promise.all(projects.map(async p => activeClients.has(String(p.client)) && await canSeeProject(user, p) ? String(p._id) : null))).filter(Boolean));
  return p => visible.has(p.workflowProjectId) && activeTaskIds.has(p.workItemId);
}
const personalPlan = p => ({
  _id:p._id, projectId:p.projectId, workItemId:p.workItemId, projectName:p.projectName, title:p.title, description:p.description,
  assignedByName:p.assignedByName, date:p.date, hours:p.hours, priority:p.priority, completed:p.completed, carriedForward:p.carriedForward,
  recurrence:p.recurrence, preview:p.preview,
});
r.get('/mine', ah(async (req, res) => {
  if (isSuper(req.user)) return res.json({ assignments: [] });
  const date = dateValue(req.query.date || clock().date);
  if(date>shiftDate(clock().date,90)) bad('Choose a date within the next 90 days');
  const models = await dailyModels();
  const projectIds = await models.Project.distinct('_id', { archived: false });
  const plans = await plansForDay(models, String(req.user._id), date, projectIds.map(String));
  const visible = await visiblePlanIds(req.user,plans);
  res.json({ assignments: plans.filter(visible).map(({ channelId, channelName, delivery, slackTs, ...p }) => p) });
}));
// One read-only, self-scoped weekly response; no future occurrences or notifications are created.
r.get('/mine/week', ah(async(req,res)=>{
  const from=dateValue(req.query.from || clock().date);
  const max=shiftDate(clock().date,90);
  if(new Date(from).getUTCDay()!==1 || from>max) bad('Choose a Monday within the next 90 days');
  const dates=Array.from({length:6},(_,i)=>shiftDate(from,i)).filter(d=>d<=max);
  if(isSuper(req.user)) return res.json({days:dates.map(date=>({date,assignments:[]}))});
  const models=await dailyModels();
  const memberId=String(req.user._id);
  const projectIds=(await models.Project.distinct('_id',{archived:false})).map(String);
  const source=await planSources(models,memberId,dates.at(-1),projectIds);
  const visible=await visiblePlanIds(req.user,source.rows);
  const scoped={...source,rows:source.rows.filter(visible)};
  const calendar = await holidayCalendar(models);
  const holidays = new Set(calendar.map(h=>h.date));
  const days=await Promise.all(dates.map(async date=>({date,holiday:calendar.find(h=>h.date===date)||null,assignments:(await plansForDay(models,memberId,date,projectIds,null,{source:scoped,readOnly:true,includeCompleted:true,holidays})).map(personalPlan)})));
  res.json({days});
}));
r.use(requireRole(...roles));
r.get('/projects', ah(async (req, res) => {
  const scope = await taskPortfolio(req.user);
  const clients = await Client.distinct('_id', { status: { $ne: 'inactive' } });
  const projects = await ClientProject.find({ deletedAt: null, client: { $in: clients }, ...(scope.clients === null ? {} : {
    $or: [{ client: { $in: scope.clients } }, { _id: { $in: scope.projects } }],
  }) }).select('name client projectManager').sort('name').lean();
  res.json({ projects: projects.map(({ _id, name }) => ({ _id, name })) });
}));
async function availableChannels(user, models) {
  const registered = await models.DistributionChannel.find().lean();
  const result = await listSlackChannels({ includePrivate: isSuper(user) });
  const channels = new Map(result.channels.map(c => [c.id,c]));
  for (const c of registered) channels.set(c._id, { id:c._id, name:c.name, registered:true });
  return { ...result, channels:[...channels.values()].sort((a,b)=>a.name.localeCompare(b.name)) };
}
r.get('/channels', ah(async (req,res) => res.json(await availableChannels(req.user,await dailyModels()))));
r.post('/channels', ah(async (req,res) => {
  const { id: rawId, name } = req.body || {};
  const channelId=String(rawId||'').trim();
  if (!slackChannelIdPattern.test(channelId || '') || typeof name !== 'string' || !name.trim() || name.length > 100) bad('Enter a Slack channel name and channel ID');
  const models = await dailyModels();
  const joined = await listSlackChannels({ includePrivate:true });
  if (!joined.unavailable && !joined.channels.some(c => c.id === channelId)) bad('Invite Workflow into this Slack channel first, then try again');
  await models.DistributionChannel.updateOne({_id:channelId},{$set:{name:name.trim().replace(/^#/,'')},$setOnInsert:{createdBy:String(req.user._id)}},{upsert:true,runValidators:true});
  res.json(await availableChannels(req.user,models));
}));
r.post('/projects/:projectId/master-task', ah(async(req,res)=>{
  const project = await projectFor(req.user,req.params.projectId);
  const title = String(req.body?.title || '').trim(), notes = String(req.body?.description || '').trim();
  if (!title || title.length > 180 || notes.length > 3000 || isReview(title)) bad('Enter a valid task name and description');
  const hours = planHours(req.body.hours);
  const frequency = req.body.frequency || 'As needed';
  if (!['Daily','Weekly','Monthly','As needed'].includes(frequency)) bad('Choose a valid frequency');
  const sourceKey = 'distribution:' + createHash('sha256').update(title.toLowerCase() + ':' + notes.toLowerCase()).digest('hex');
  const existing = (await ProjectWorkItem.find({project:project._id, active:{$ne:false}}).lean()).find(t=>t.title.trim().toLowerCase()===title.toLowerCase() && String(t.notes||'').trim().toLowerCase()===notes.toLowerCase());
  if (existing) return res.json(existing);
  const doc = await ProjectWorkItem.findOneAndUpdate({project:project._id,sourceKey},{$setOnInsert:{client:project.client,project:project._id,title,notes,frequency,weeklyHours:hours==null?'':String(hours),sourceKey,active:true}},{upsert:true,returnDocument:'after',runValidators:true});
  await audit(req.user,'project.work.create',{entity:'ProjectWorkItem',entityId:doc._id,client:project.client,project:project._id,summary:'Added project work item '+title});
  res.json(doc);
}));

r.get('/projects/:projectId', ah(async (req, res) => {
  const project = await projectFor(req.user, req.params.projectId);
  const models = await dailyModels();
  const [tasks, users] = await Promise.all([
    ProjectWorkItem.find({ project: project._id, active: { $ne: false } }).sort('title').lean(),
    User.find({ active: true, deletedAt: null, role: { $ne: 'super_admin' } }).select('name email directAssignmentsPaused role').sort('name').lean(),
  ]);
  const people = (await Promise.all(users.map(async p => await canSeeProject(p, project) ? p : null))).filter(Boolean);
  const from = dateValue(req.query.from || clock().date);
  await models.PlannedWork.updateMany({ workflowProjectId: String(project._id), delivery: 'sending', deliveryAt: { $lt: new Date(Date.now() - 120000) } }, { $set: { delivery: 'uncertain' } });
  const linkedDaily = await models.Project.findOne({workflowProjectId:String(project._id),archived:false}).lean();
  if(linkedDaily && from<=clock().date) {
    const recurringMembers=await models.PlannedWork.distinct('memberId',{workflowProjectId:String(project._id),recurrence:{$in:['daily','weekly','monthly']},supersededAt:{$exists:false}});
    for(const memberId of recurringMembers) await plansForDay(models,memberId,clock().date,[String(linkedDaily._id)]);
  }
  const assignments = await models.PlannedWork.find({ workflowProjectId: String(project._id), supersededAt:{$exists:false} }).sort('date memberName title').lean();
  const superIds=assignments.length?await assignmentSuperIds():new Set();
  const ids=assignments.map(p=>p._id);
  const logged=ids.length ? await models.Submission.find({'entries.planId':{$in:ids}}).select('date memberId __v entries._id entries.planId entries.status').sort('date').lean() : [];
  const done=new Set(logged.flatMap(d=>d.entries.filter(e=>e.status==='complete').map(e=>e.planId)));
  const seenLogged=new Set(logged.flatMap(d=>d.entries.map(e=>e.planId)));
  for (const p of assignments) {
    p.completed=!!p.completedDate||done.has(p._id);p.logged=seenLogged.has(p._id);
    p.projectSlackSuppressed=suppressProjectChannel(p,p.channelId,process.env.DAILY_WORK_SLACK_CHANNEL,superIds);
    const last=logged.filter(d=>d.entries.some(e=>e.planId===p._id)).at(-1);
    if(last) p.latestEntry={date:last.date,memberId:last.memberId,entryId:String(last.entries.find(e=>e.planId===p._id)._id),version:last.__v};
  }
  // Show current-week plans plus older unfinished obligations.
  const relevant=assignments.filter(p=>p.date>=from||!p.completed||(!p.seriesId && ['daily','weekly','monthly'].includes(p.recurrence)));

  res.json({ tasks: tasks.filter(t => !isReview(t.title)).map(t => ({ _id: t._id, title: t.title, description: t.notes, frequency: t.frequency, executionDay: t.executionDay,
    hours: t.weeklyHours, eligible: people.map(p => String(p._id)) })),
  people: people.map(({ _id, name, email }) => ({ _id, name, email })), assignments: relevant });
}));
export async function confirmWorkDistribution(user, projectId, { rows, channelId, notify = true } = {}, replaceRoot = null) {
  if (!roles.includes(user.role)) throw new HttpError(403,'You do not have permission for this');
  const project = await projectFor(user, projectId);
  if (!Array.isArray(rows) || !rows.length || rows.length > 40 || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) bad('Select 1–40 assignments');
  // The channel must actually be available to the bot and caller. Never silently fall back to Team Meet.
  const models = await dailyModels();
  const { channels } = await availableChannels(user, models);
  const channel = channels.find(c => c.id === channelId);
  if (notify !== false && !channel) bad('Select a Slack channel joined by Workflow');
  if (channelId && !channel) bad('Select a saved Slack channel');
  await syncClientProjects(models, [], [String(project._id)]);
  const daily = await models.Project.findOne({ workflowProjectId: String(project._id), archived: false }).lean();
  if (!daily) bad('Project is not available in Daily Work');
  const prepared = [];
  const budgetById = new Map();
  const seen = new Set();
  const [masters, catalog] = await Promise.all([
    ProjectWorkItem.find({ _id: { $in: rows.map(row => id(row.workItemId)) }, project: project._id, active: { $ne: false } }).lean(),
    models.CatalogTask.find({ projectId: String(daily._id), archived: false }).lean(),
  ]);
  const users = await User.find({ _id: { $in: rows.map(row => id(row.memberId)) }, active: true, deletedAt: null, role: { $ne: 'super_admin' } }).lean();
  const holidays = await holidayDates(models);
  for (const input of rows) {
    const start = dateValue(input.date);
    if(start < clock().date || start > shiftDate(clock().date,90)) bad('Choose a start date within the next 90 days');
    const schedule = scheduleSpec(input,start);
    const due = nextDue(schedule,start);
    const date = schedule.recurrence==='unscheduled'?start:planDate(holidays.has(due) ? nextWorkingDate(due, holidays, schedule.skipWeekend) : due);
    const person = users.find(p => String(p._id) === input.memberId);
    const task = masters.find(t => String(t._id) === input.workItemId);
    if (!person || !task || isReview(task.title)) bad('Choose an active employee and an existing project task');
    if (!await canSeeProject(person, project)) bad(`${person.name} does not have access to ${task.title}`);
    const hours = planHours(input.hours);
    const priority = input.priority || 'normal';
    if (!['low', 'normal', 'high'].includes(priority)) bad('Invalid priority');
    const _id = planKey(input.memberId, schedule.recurrence==='unscheduled'?'unscheduled':date, input.workItemId);
    if (seen.has(_id)) bad('The same employee, task and date appears more than once');
    seen.add(_id);
    const work = await listClientWork([daily], person, undefined);
    const budgets = withClientBudgets(catalog, work);
    const budget = budgets.find(b => String(b._id) === input.workItemId) || budgets.find(b => b.title.trim().toLowerCase() === task.title.trim().toLowerCase());
    if (budget && schedule.recurrence !== 'unscheduled') {
      if (schedule.recurrence === 'daily' && budget.period !== 'daily' && hours != null && hours * (budget.period === 'weekly' ? 6 : 26) > budget.hours + 1e-6) bad(task.title + ': daily recurrence exceeds the existing period allocation; choose a smaller amount or confirm a revised master allocation');
      budgetById.set(_id, budget);
    }
    prepared.push({ _id, memberId: input.memberId, memberName: person.name, date, projectId: String(daily._id), workflowProjectId: String(project._id), clientId: String(project.client), projectName: project.name,
      workItemId: input.workItemId, title: task.title, description: task.notes, hours, priority, assignedBy: String(user._id), assignedByName: user.name, assignedByRole: user.role,
      channelId: channel?.id || '', channelName: channel?.name || '', delivery:suppressProjectChannel({assignedByRole:user.role},channel?.id,process.env.DAILY_WORK_SLACK_CHANNEL)?'suppressed':notify===false||schedule.recurrence==='unscheduled'?'unconfigured':'pending', ...schedule });
  }
  const leave = await leaveDates(models.Leave, prepared.map(p => p.date).sort()[0], prepared.map(p => p.date).sort().at(-1));
  const created = await withBudgetTransaction(models, async session => {
    const added = [];
    if (replaceRoot) {
      const active = await models.PlannedWork.findOne({_id:replaceRoot._id,supersededAt:{$exists:false},updatedAt:replaceRoot.updatedAt}).session(session).lean();
      if (!active) throw new HttpError(409,'Assignment changed. Refresh and try again.');
      const family = {_id: replaceRoot._id};
      const familyFilter = {$or:[family,{seriesId:replaceRoot._id}],supersededAt:{$exists:false}};
      if (await models.PlannedWork.exists({...familyFilter,delivery:'sending'}).session(session)) bad('Slack delivery is in progress. Try again.');
      await models.PlannedWork.updateMany(familyFilter,{$set:{supersededAt:new Date()}},{session});
    }
    for (const row of prepared) {
      const existing = await models.PlannedWork.findById(row._id).session(session).lean();
      if (existing && !existing.supersededAt) {
        if (replaceRoot) bad('The selected task is already assigned on that date');
        if (existing.hours !== row.hours || existing.priority !== row.priority || existing.channelId !== row.channelId || (existing.recurrence || 'once') !== row.recurrence || existing.weekday !== row.weekday || existing.monthDay !== row.monthDay) bad(`${row.title} is already assigned for this date with different settings`);
        continue;
      }
      if (existing?.supersededAt && (existing.completedDate || await models.Submission.exists({'entries.planId':existing._id}).session(session))) bad('This assignment has logged history. Choose a new start date.');
      if (['daily','weekly','monthly'].includes(row.recurrence) && await models.PlannedWork.exists({memberId:row.memberId, workItemId:row.workItemId, recurrence:{$in:['daily','weekly','monthly']},seriesId:{$exists:false},supersededAt:{$exists:false}}).session(session)) bad(row.title + ' already has a recurring assignment');
      const persist = async () => {
        if (existing?.supersededAt) await models.PlannedWork.replaceOne({_id:row._id,supersededAt:{$exists:true}},row,{session});
        else await models.PlannedWork.create([row],{session});
        added.push(row._id);
      };
      if(row.recurrence==='unscheduled'){await persist();continue;}
      if (row.recurrence === 'once' && leave.has(`${row.memberId}:${row.date}`)) bad(`${row.memberName} is on leave on ${row.date}`);
      const existingDay = await models.Submission.findById(`${row.memberId}:${row.date}`).session(session).lean();
      if (existingDay?.entries.some(e => e.projectId === row.projectId && (e.workItemId === row.workItemId || (!e.workItemId && e.title === row.title)))) bad(`${row.title} is already logged by ${row.memberName} on ${row.date}`);
      const otherPlans = await models.PlannedWork.find({ memberId: row.memberId, date: row.date, recurrence:{$ne:'unscheduled'}, supersededAt:{$exists:false} }).session(session).lean();
      if (otherPlans.filter(p => !existingDay?.entries.some(e => e.planId === p._id)).length + (existingDay?.entries.length || 0) >= 40) bad(`${row.memberName} has reached the daily task limit`);
      const budget = budgetById.get(row._id);
      if (budget && row.hours != null) {
        const [balance] = await catalogAvailability(models, null, row.date, [budget], session);
        if (row.hours > balance.remainingHours) bad(`${row.title}: ${balance.remainingHours} h remains in the ${balance.period} budget`);
        // Scheduling does not consume logged hours. Only outstanding planned allocations count here, and old unfinished work stays available.
        const pending = await models.PlannedWork.find({ projectId: row.projectId, workItemId: row.workItemId,
          date: { $gte: balance.periodStart > clock().date ? balance.periodStart : clock().date, $lte: balance.periodEnd }, recurrence:{$ne:'unscheduled'}, supersededAt:{$exists:false}, completedDate:{$exists:false} }).session(session).lean();
        const submitted = pending.length ? await models.Submission.find({ 'entries.planId': { $in: pending.map(p => p._id) } }).select('entries.planId').session(session).lean() : [];
        const loggedIds = new Set(submitted.flatMap(s => s.entries.map(e => e.planId)));
        const reserved = pending.filter(p => !loggedIds.has(p._id)).reduce((sum,p) => sum + Math.round((p.hours || 0) * 100),0);
        if (reserved + Math.round(row.hours * 100) > Math.round(balance.remainingHours * 100)) bad(`${row.title}: other planned work already uses part of the ${balance.period} allocation`);
      }
      await persist();
      await models.PlannedWork.updateOne({_id:planKey(row.memberId,'unscheduled',row.workItemId),recurrence:'unscheduled'},{$set:{supersededAt:new Date()}},{session});
    }
    return added;
  });
  if (created.length) {
    await audit(user, 'work.distribute', { entity: 'ClientProject', entityId: project._id, client: project.client, project: project._id, summary: `Assigned ${created.length} dated work items for ${project.name}` });
    if(notify !== false) await deliverPlans(models, created.filter(id=>prepared.some(p=>p._id===id&&p.recurrence!=='unscheduled'&&p.delivery!=='suppressed')), channel.id);
  }
  const assignments = await models.PlannedWork.find({ _id: { $in: prepared.map(p => p._id) } }).lean();
  return { assignments, created: created.length, skipped: prepared.length - created.length };
}
r.post('/projects/:projectId/confirm', ah(async (req,res) => res.json(await confirmWorkDistribution(req.user, req.params.projectId, req.body))));
// Edits/cancellations apply to a series, not its historical Daily Work entries.
async function managedPlan(req, models) {
  const occurrence = await models.PlannedWork.findById(req.params.id).lean();
  if (!occurrence || occurrence.supersededAt) throw new HttpError(404,'Assignment not found');
  const plan = occurrence.seriesId ? await models.PlannedWork.findById(occurrence.seriesId).lean() : occurrence;
  if (!plan || plan.supersededAt) throw new HttpError(404,'Assignment not found');
  await projectFor(req.user, plan.workflowProjectId);
  return plan;
}
r.patch('/assignments/:id', ah(async(req,res)=>{
  const models=await dailyModels(), plan=await managedPlan(req,models);
  const body=req.body||{};
  const family={$or:[{_id:plan._id},{seriesId:plan._id}],supersededAt:{$exists:false}};
  if(body.channelOnly===true){
    const {channels}=await availableChannels(req.user,models);
    const channel=channels.find(c=>c.id===body.channelId);
    const suppressed = suppressProjectChannel(plan,channel?.id,process.env.DAILY_WORK_SLACK_CHANNEL,await assignmentSuperIds());
    if(body.channelId&&!channel) bad('Select a saved Slack channel');
    await withBudgetTransaction(models,async session=>{
      if(await models.PlannedWork.exists({...family,delivery:'sending'}).session(session)) bad('Slack delivery is in progress');
      await models.PlannedWork.updateMany({...family,channelId:{$ne:channel?.id||''}},{$set:{channelId:channel?.id||'',channelName:channel?.name||'',delivery:suppressed?'suppressed':'unconfigured'},$unset:{slackTs:'',deliveryAt:''}},{session});
    });
    return res.json({updated:true});
  }
  // Replacing a schedule preserves previous submissions and prevents duplicate active series.
  const result=await confirmWorkDistribution(req.user,plan.workflowProjectId,{rows:[{
    workItemId:body.workItemId||plan.workItemId,memberId:body.memberId||plan.memberId,date:body.date,
    hours:body.hours,priority:body.priority,recurrence:body.recurrence,weekday:body.weekday,monthDay:body.monthDay,skipWeekend:body.skipWeekend
  }],channelId:body.channelId,notify:false},plan);
  res.json(result);
}));
r.delete('/assignments/:id',ah(async(req,res)=>{
  const models=await dailyModels(),plan=await managedPlan(req,models);
  await withBudgetTransaction(models,async session=>{
    const family={$or:[{_id:plan._id},{seriesId:plan._id}],supersededAt:{$exists:false}};
    if(await models.PlannedWork.exists({...family,delivery:'sending'}).session(session)) bad('Slack delivery is in progress');
    await models.PlannedWork.updateMany(family,{$set:{supersededAt:new Date()}},{session});
  });
  await audit(req.user,'work.distribution.cancel',{entity:'ClientProject',entityId:plan.workflowProjectId,client:plan.clientId,project:plan.workflowProjectId,summary:'Cancelled assignment '+plan.title});
  res.json({deleted:true});
}));
r.post('/assignments/:id/retry', ah(async (req, res) => {
  const models = await dailyModels();
  const plan = await models.PlannedWork.findById(req.params.id).lean();
  if (!plan || plan.supersededAt) throw new HttpError(404, 'Assignment not found');
  await projectFor(req.user, plan.workflowProjectId);
  if (!['pending', 'failed', 'unconfigured'].includes(plan.delivery)) throw new HttpError(409, 'Delivery is already confirmed or uncertain; check Slack before retrying');
  const { channels } = await availableChannels(req.user, models);
  const target=channels.find(c=>c.id===(req.body?.channelId || plan.channelId));
  if(!target) bad('Select a saved channel for this assignment');
  if(suppressProjectChannel(plan,target.id,process.env.DAILY_WORK_SLACK_CHANNEL,await assignmentSuperIds())) bad('Super Admin assignments are included in Team Meet only.');
  if(plan.delivery==='unconfigured') {
    await models.PlannedWork.updateOne({_id:plan._id,delivery:'unconfigured'},{$set:{channelId:target.id,channelName:target.name,delivery:'pending'}});
  } else if(target.id!==plan.channelId) bad('Retry on the original channel');
  await deliverPlans(models, [plan._id], target.id);
  res.json(await models.PlannedWork.findById(plan._id).lean());
}));
r.patch('/assignments/:id/status', ah(async(req,res)=>{
  const models=await dailyModels(), plan=await models.PlannedWork.findById(req.params.id).lean();
  if(!plan || plan.supersededAt) throw new HttpError(404,'Assignment not found');
  await projectFor(req.user,plan.workflowProjectId);
  if(plan.recurrence==='unscheduled') bad('Schedule this task first');
  if(plan.date>clock().date) bad('This assignment is not due yet');
  if(req.body?.status!=='complete') bad('Choose completed');
  await withBudgetTransaction(models,async session=>{
    if(await models.Submission.exists({'entries.planId':plan._id}).session(session)) bad('This task is already in Daily Work. Update its status from Task Status instead.');
    await models.PlannedWork.updateOne({_id:plan._id,completedDate:{$exists:false}},{$set:{completedDate:clock().date,completedBy:String(req.user._id)}},{session});
  });
  res.json({completed:true});
}));
export default r;
