import { createHash } from 'node:crypto';
import { Router } from 'express';
import { Types } from 'mongoose';
import { Client, ClientProject, ProjectWorkItem, User, masterAssigneeIds } from '../models/index.js';
import { ah, HttpError, requireRole } from '../middleware/auth.js';
import { canEditProjectWork, canSeeProject, isSuper, taskPortfolio, audit } from '../services/access.js';
import { dailyModels, withBudgetTransaction } from './models.js';
import { clock, dateValue, shiftDate } from './dates.js';
import { listClientWork, syncClientProjects } from './workflow-links.js';
import { catalogAvailability, isReview, withClientBudgets } from './budgets.js';
import { listSlackChannels, postSlack, slackPerson } from './slack.js';
import { leaveDates } from './leave.js';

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
async function projectFor(user, value) {
  const project = await ClientProject.findOne({ _id: id(value), deletedAt: null }).lean();
  if (!project || !await Client.exists({ _id: project.client, status: { $ne: 'inactive' } })) throw new HttpError(404, 'Project not found');
  if (!await canEditProjectWork(user, project)) throw new HttpError(403, 'Project access denied');
  return project;
}
const eligible = (task, person) => {
  const assignees = masterAssigneeIds(task).map(String);
  return !assignees.length || assignees.includes(String(person._id)) || !!person.directAssignmentsPaused;
};
const escape = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function assignmentText(rows, slackIds = new Map()) {
  const lines = [':clipboard: *Work assigned*', `Project: *${escape(rows[0].projectName)}*`, `Assigned by: ${escape(rows[0].assignedByName)}`];
  for (const row of rows) lines.push(`• ${slackPerson(row.memberName, slackIds.get(row.memberId))} — ${escape(row.title)}${row.hours == null ? '' : ` (${row.hours}h)`} · ${row.date}`);
  lines.push('Open Workflow → Daily Work to log and submit your tasks.');
  return lines.join('\n');
}
export async function deliverPlans(models, ids, channelId, deliver = postSlack) {
  if (!ids.length) return;
  const sending = [];
  for (const _id of ids) {
    const row = await models.PlannedWork.findOneAndUpdate({ _id, channelId, delivery: { $in: ['pending', 'failed'] } },
      { $set: { delivery: 'sending', deliveryAt: new Date() } }, { returnDocument: 'after' }).lean();
    if (row) sending.push(row);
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

export async function plansForDay(models, memberId, date, projectIds, session) {
  return models.PlannedWork.find({ memberId, date, projectId: { $in: projectIds } }).sort('createdAt').session(session || null).lean();
}

// Only server-verified plan metadata is copied to Daily Work, never a client-supplied manager name.
export function attachPlan(row, input, existing, plans) {
  const matching = plans.find(plan => plan.projectId === row.projectId && plan.workItemId === row.workItemId);
  if (input.planId && input.planId !== (matching?._id || existing?.planId)) bad('This assignment is unavailable for the selected task and date');
  if (existing?.planId && (existing.projectId !== row.projectId || existing.workItemId !== row.workItemId)) bad('Assigned tasks cannot be changed to a different task');
  if (matching && matching.hours != null && row.hours > matching.hours && (!existing || row.hours > existing.hours)) bad(`Assigned hours cannot exceed ${matching.hours} h`);
  if (matching) { row.planId = matching._id; row.assignedByName = matching.assignedByName; }
  else if (existing?.planId) { row.planId = existing.planId; row.assignedByName = existing.assignedByName; }
  return row;
}

const r = Router();
r.get('/mine', ah(async (req, res) => {
  if (isSuper(req.user)) return res.json({ assignments: [] });
  const date = dateValue(req.query.date || clock().date);
  const models = await dailyModels();
  const plans = await models.PlannedWork.find({ memberId: String(req.user._id), date }).lean();
  const activeTaskIds = new Set((await ProjectWorkItem.distinct('_id', { _id: { $in: plans.map(p => p.workItemId) }, active: { $ne: false } })).map(String));
  const projects = await ClientProject.find({ _id: { $in: plans.map(p => p.workflowProjectId) }, deletedAt: null }).lean();
  const visible = new Set((await Promise.all(projects.map(async p => await canSeeProject(req.user, p) ? String(p._id) : null))).filter(Boolean));
  res.json({ assignments: plans.filter(p => visible.has(p.workflowProjectId) && activeTaskIds.has(p.workItemId)).map(({ channelId, channelName, delivery, slackTs, ...p }) => p) });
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
r.get('/channels', ah(async (req, res) => res.json(await listSlackChannels({ includePrivate: isSuper(req.user) }))));
r.get('/projects/:projectId', ah(async (req, res) => {
  const project = await projectFor(req.user, req.params.projectId);
  const models = await dailyModels();
  const [tasks, users] = await Promise.all([
    ProjectWorkItem.find({ project: project._id, active: { $ne: false } }).sort('title').lean(),
    User.find({ active: true, deletedAt: null, role: { $ne: 'super_admin' } }).select('name email directAssignmentsPaused role').sort('name').lean(),
  ]);
  const people = (await Promise.all(users.map(async p => await canSeeProject(p, project) ? p : null))).filter(Boolean);
  const from = dateValue(req.query.from || clock().date);
  const to = shiftDate(from, 6);
  await models.PlannedWork.updateMany({ workflowProjectId: String(project._id), delivery: 'sending', deliveryAt: { $lt: new Date(Date.now() - 120000) } }, { $set: { delivery: 'uncertain' } });
  const assignments = await models.PlannedWork.find({ workflowProjectId: String(project._id), date: { $gte: from, $lte: to } }).sort('date memberName title').lean();
  res.json({ tasks: tasks.filter(t => !isReview(t.title)).map(t => ({ _id: t._id, title: t.title, description: t.notes, frequency: t.frequency, executionDay: t.executionDay,
    hours: t.weeklyHours, eligible: people.filter(p => eligible(t, p)).map(p => String(p._id)) })),
  people: people.map(({ _id, name, email }) => ({ _id, name, email })), assignments });
}));
r.post('/projects/:projectId/confirm', ah(async (req, res) => {
  const project = await projectFor(req.user, req.params.projectId);
  const { rows, channelId } = req.body || {};
  if (!Array.isArray(rows) || !rows.length || rows.length > 40 || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) bad('Select 1–40 assignments');
  // The channel must actually be available to the bot and caller. Never silently fall back to Team Meet.
  const { channels } = await listSlackChannels({ includePrivate: isSuper(req.user) });
  const channel = channels.find(c => c.id === channelId);
  if (!channel) bad('Select a Slack channel joined by Workflow');
  const models = await dailyModels();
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
  for (const input of rows) {
    const date = planDate(input.date);
    const person = users.find(p => String(p._id) === input.memberId);
    const task = masters.find(t => String(t._id) === input.workItemId);
    if (!person || !task || isReview(task.title)) bad('Choose an active employee and an existing project task');
    if (!await canSeeProject(person, project) || !eligible(task, person)) bad(`${person.name} does not have access to ${task.title}`);
    const hours = planHours(input.hours);
    const priority = input.priority || 'normal';
    if (!['low', 'normal', 'high'].includes(priority)) bad('Invalid priority');
    const _id = planKey(input.memberId, date, input.workItemId);
    if (seen.has(_id)) bad('The same employee, task and date appears more than once');
    seen.add(_id);
    const work = await listClientWork([daily], person, undefined);
    const budgets = withClientBudgets(catalog, work);
    const budget = budgets.find(b => String(b._id) === input.workItemId) || budgets.find(b => b.title.trim().toLowerCase() === task.title.trim().toLowerCase());
    if (budget) budgetById.set(_id, budget);
    prepared.push({ _id, memberId: input.memberId, memberName: person.name, date, projectId: String(daily._id), workflowProjectId: String(project._id), clientId: String(project.client), projectName: project.name,
      workItemId: input.workItemId, title: task.title, description: task.notes, hours, priority, assignedBy: String(req.user._id), assignedByName: req.user.name,
      channelId: channel.id, channelName: channel.name });
  }
  const leave = await leaveDates(models.Leave, prepared.map(p => p.date).sort()[0], prepared.map(p => p.date).sort().at(-1));
  const created = await withBudgetTransaction(models, async session => {
    const added = [];
    for (const row of prepared) {
      const existing = await models.PlannedWork.findById(row._id).session(session).lean();
      if (existing) {
        if (existing.hours !== row.hours || existing.priority !== row.priority || existing.channelId !== row.channelId) bad(`${row.title} is already assigned for this date with different settings`);
        continue;
      }
      if (leave.has(`${row.memberId}:${row.date}`)) bad(`${row.memberName} is on leave on ${row.date}`);
      const existingDay = await models.Submission.findById(`${row.memberId}:${row.date}`).session(session).lean();
      if (existingDay?.entries.some(e => e.projectId === row.projectId && (e.workItemId === row.workItemId || (!e.workItemId && e.title === row.title)))) bad(`${row.title} is already logged by ${row.memberName} on ${row.date}`);
      const otherPlans = await models.PlannedWork.find({ memberId: row.memberId, date: row.date }).session(session).lean();
      if (otherPlans.filter(p => !existingDay?.entries.some(e => e.planId === p._id)).length + (existingDay?.entries.length || 0) >= 40) bad(`${row.memberName} has reached the daily task limit`);
      const budget = budgetById.get(row._id);
      if (budget && row.hours != null) {
        const [balance] = await catalogAvailability(models, null, row.date, [budget], session);
        if (row.hours > balance.remainingHours) bad(`${row.title}: ${balance.remainingHours} h remains in the ${balance.period} budget`);
        // Scheduling does not consume logged hours. Only outstanding planned allocations count here, and old unfinished work stays available.
        const pending = await models.PlannedWork.find({ projectId: row.projectId, workItemId: row.workItemId,
          date: { $gte: balance.periodStart > clock().date ? balance.periodStart : clock().date, $lte: balance.periodEnd } }).session(session).lean();
        const submitted = pending.length ? await models.Submission.find({ 'entries.planId': { $in: pending.map(p => p._id) } }).select('entries.planId').session(session).lean() : [];
        const loggedIds = new Set(submitted.flatMap(s => s.entries.map(e => e.planId)));
        const reserved = pending.filter(p => !loggedIds.has(p._id)).reduce((sum,p) => sum + Math.round((p.hours || 0) * 100),0);
        if (reserved + Math.round(row.hours * 100) > Math.round(balance.remainingHours * 100)) bad(`${row.title}: other planned work already uses part of the ${balance.period} allocation`);
      }
      await models.PlannedWork.create([row], { session }); added.push(row._id);
    }
    return added;
  });
  if (created.length) {
    await audit(req.user, 'work.distribute', { entity: 'ClientProject', entityId: project._id, client: project.client, project: project._id, summary: `Assigned ${created.length} dated work items for ${project.name}` });
    await deliverPlans(models, created, channel.id);
  }
  const assignments = await models.PlannedWork.find({ _id: { $in: prepared.map(p => p._id) } }).lean();
  res.json({ assignments, created: created.length, skipped: prepared.length - created.length });
}));
r.post('/assignments/:id/retry', ah(async (req, res) => {
  const models = await dailyModels();
  const plan = await models.PlannedWork.findById(req.params.id).lean();
  if (!plan) throw new HttpError(404, 'Assignment not found');
  await projectFor(req.user, plan.workflowProjectId);
  if (!['pending', 'failed'].includes(plan.delivery)) throw new HttpError(409, 'Delivery is already confirmed or uncertain; check Slack before retrying');
  const { channels } = await listSlackChannels({ includePrivate: isSuper(req.user) });
  if (!channels.some(c => c.id === plan.channelId)) bad('Workflow cannot access this channel');
  await deliverPlans(models, [plan._id], plan.channelId);
  res.json(await models.PlannedWork.findById(plan._id).lean());
}));
export default r;
