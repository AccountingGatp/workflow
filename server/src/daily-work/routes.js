import { createHash } from 'node:crypto';
import { Router } from 'express';
import mongoose from 'mongoose';
import { HttpError, ah } from '../middleware/auth.js';
import { ClientProject, Task, User } from '../models/index.js';
import { applyTaskTransition } from '../services/task-review.js';
import { isAssignedProjectManager } from '../services/project-managers.js';
import { canManageProject, canMonitorAllWork, isSuper, superAdminIds } from '../services/access.js';
import { dailyModels, withBudgetTransaction } from './models.js';
import { attachPlan, plansForDay } from './planning.js';
import { importDailyProjects } from './import-projects.js';
import { dailyScope, includes, roster, validateProjectLink, workflowProjects } from './access.js';
import { canLogReview, catalogAvailability, catalogCollation, ensureReviewCatalog, isReview, periodLimits, projectBudgetUsage, taskName, validateBudgets, withClientBudgets } from './budgets.js';
import { listClientWork, projectWorkflowStatuses, saveWorkflowEntry, syncClientProjects, validateCompletedEntries, validateLinkedCompletion } from './workflow-links.js';
import { clock, dateValue, isStatusUpdateGraceDay, shiftDate } from './dates.js';
import { missingSubmissionText, missingSubmissions } from './jobs.js';
import { holidayCalendar, saveHoliday, removeHoliday } from './holidays.js';
import { deliverSubmission, firstSlackDelivery, postSlack, submissionText, slackConfigured, slackConfirmed } from './slack.js';
import { loadEntryAutomation } from '../services/task-automation.js';
import { hubstaff, hubstaffConfigured } from './hubstaff.js';
import { defaultStatusReminder, parseStatusReminder, statusRemindersWithDelivery, statusScheduleRevision, shortfallSettingsView, saveShortfallSettings } from './settings.js';

import { leaveSettingsView, saveLeaveSettings, previewLeave, getLeaveSettings, syncLeave, validateLeaveSettings, saveLeaveNameMappings } from './auto-leave.js';

const r = Router();
const dailyEntryLimit = 40;
const canLogCustomOnAnyVisibleProject = (user) => user.role === 'admin';
const fail = (message) => { throw new HttpError(400, message); };
const idValue = (id) => {
  if (typeof id !== 'string' || !mongoose.isObjectIdOrHexString(id)) fail('Select a valid record');
  return id;
};
const textValue = (value, max, required = true) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > max || (required && !text)) fail(`Enter text up to ${max} characters`);
  return text;
};
const hoursValue = (value, limit = 24) => {
  if (value == null || !['number', 'string'].includes(typeof value) || !String(value).trim()) fail(`Enter hours between 0 and ${limit}`);
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0 || hours > limit) fail(`Enter hours between 0 and ${limit}`);
  return Math.round(hours * 100) / 100;
};
const enforce = (access) => { if (!access) throw new HttpError(403, 'You do not have permission for this'); };
const scoped = (ids) => ids === null ? {} : { clientId: { $in: ids } };
const visibleProjects = (scope) => scope.projects.length ? {
  $or: [scoped(scope.visible), { workflowProjectId: { $in: scope.projects } }],
} : scoped(scope.visible);
const visibleEntry = (scope, entry) => includes(scope.visible, entry.clientId) || scope.dailyProjectIds.has(entry.projectId);
const managedEntry = (scope, entry) => includes(scope.managed, entry.clientId) || scope.managedDailyProjectIds.has(String(entry.projectId));
async function dailyContext(user) {
  const [models, scope] = await Promise.all([dailyModels(), dailyScope(user)]);
  const ids = [...new Set([...scope.projects, ...scope.managerProjects])];
  const projects = ids.length ? await models.Project.find({ workflowProjectId: { $in: ids } }).select('workflowProjectId').lean() : [];
  const granted = new Set(scope.projects);
  const managed = new Set(scope.managerProjects);
  scope.dailyProjectIds = new Set(projects.filter((project) => granted.has(project.workflowProjectId)).map(({ _id }) => String(_id)));
  scope.managedDailyProjectIds = new Set(projects.filter((project) => managed.has(String(project.workflowProjectId))).map(({ _id }) => String(_id)));
  return { models, scope };
}

const route = (handler, superOnly = false, ownWork = false) => ah(async (req, res) => {
  if (superOnly) enforce(isSuper(req.user));
  if (req.user.role === 'hr' && !ownWork) enforce(['GET', 'HEAD', 'OPTIONS'].includes(req.method));
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) req.body ??= {};
  const { models, scope } = await dailyContext(req.user);
  await handler(req, res, models, scope);
});

r.get('/settings/automatic-leave', route(async (_req, res, models) => {
  res.json(await leaveSettingsView(models));
}, true));
r.put('/settings/automatic-leave', route(async (req, res, models) => {
  res.json(await saveLeaveSettings(models, req.body));
}, true));
r.put('/settings/automatic-leave/name-mappings', route(async (req, res, models) => {
  res.json(await saveLeaveNameMappings(models, req.body.mappings));
}, true));
r.post('/settings/automatic-leave/preview', route(async (req, res, models) => {
  res.json(await previewLeave(models, validateLeaveSettings({ ...req.body, enabled: false })));
}, true));
r.post('/settings/automatic-leave/sync', route(async (_req, res, models) => {
  res.json(await syncLeave(models, await getLeaveSettings(models)));
}, true));

r.get('/settings/holidays', route(async (_req, res, models) => {
  res.json({ holidays: await holidayCalendar(models) });
}, true));

r.put('/settings/holidays/:date', route(async (req, res, models) => {
  res.json({ holidays: await saveHoliday(models, req.params.date, req.body.name) });
}, true));

r.delete('/settings/holidays/:date', route(async (req, res, models) => {
  res.json({ holidays: await removeHoliday(models, req.params.date) });
}, true));

r.get('/settings/shortfall', route(async (_req, res, models) => {
  res.json(await shortfallSettingsView(models));
}, true));

r.put('/settings/shortfall', route(async (req, res, models) => {
  res.json(await saveShortfallSettings(models, req.body));
}, true));

async function reminderSettings(models) {
  return { reminders: await statusRemindersWithDelivery(models), slackConfigured: slackConfigured() };
}

r.get('/settings/reminders', route(async (_req, res, models) => {
  res.json(await reminderSettings(models));
}, true));

r.post('/settings/reminders', route(async (req, res, models) => {
  const reminder = parseStatusReminder(req.body);
  await models.StatusReminder.create({ _id: String(new mongoose.Types.ObjectId()), ...reminder });
  res.status(201).json(await reminderSettings(models));
}, true));

r.put('/settings/reminders/:id', route(async (req, res, models) => {
  const isDefault = req.params.id === defaultStatusReminder._id;
  const _id = isDefault ? defaultStatusReminder._id : idValue(req.params.id);
  const reminder = parseStatusReminder(req.body);
  if (isDefault) reminder.scheduleRevision = statusScheduleRevision;
  const result = await models.StatusReminder.updateOne({ _id, deletedAt: null }, { $set: reminder }, { upsert: isDefault, runValidators: true });
  if (!result.matchedCount && !result.upsertedCount) throw new HttpError(404, 'Reminder not found');
  res.json(await reminderSettings(models));
}, true));

r.delete('/settings/reminders/:id', route(async (req, res, models) => {
  const isDefault = req.params.id === defaultStatusReminder._id;
  const _id = isDefault ? defaultStatusReminder._id : idValue(req.params.id);
  // Keep a record for the built-in reminder so the fallback cannot recreate it.
  const update = { $set: { deletedAt: new Date() } };
  if (isDefault) update.$setOnInsert = defaultStatusReminder;
  const result = await models.StatusReminder.updateOne({ _id }, update, { upsert: isDefault, runValidators: true });
  if (!result.matchedCount && !result.upsertedCount) throw new HttpError(404, 'Reminder not found');
  res.json(await reminderSettings(models));
}, true));

async function projectInScope(models, scope, id, managing = false, session) {
  const project = await models.Project.findById(idValue(id)).session(session || null);
  if (!project) throw new HttpError(404, 'Daily Work project not found');
  enforce(managing ? includes(scope.managed, project.clientId) :
    includes(scope.visible, project.clientId) || scope.projects.includes(project.workflowProjectId));
  return project;
}

function canSendToNewSlackChannel(doc) {
  return slackConfigured() && doc.entries.length > 0 && Boolean(doc.slackTs && doc.slackChannel) &&
    doc.slackChannel !== process.env.DAILY_WORK_SLACK_CHANNEL && ['sent', 'skipped'].includes(doc.delivery);
}

async function projectSlackStatus(models,doc) {
  if(!doc || !models.DistributionSlack) return [];
  return models.DistributionSlack.find({submissionId:doc._id,state:{$ne:'skipped'}}).select('channelName state -_id').lean();
}
function publicSubmission(doc, entries = doc.entries) {
  return {
    id: doc._id, date: doc.date, memberId: doc.memberId, memberName: doc.memberName, entries,
    version: doc.__v, delivery: doc.delivery, slackPosted: Boolean(doc.slackTs),
    awaitingSlack: doc.entries.length > 0 && !slackConfirmed(doc),
    canSendToNewSlackChannel: canSendToNewSlackChannel(doc),
  };
}

r.get('/day/:date', route(async (req, res, models, scope) => {
  enforce(!isSuper(req.user));
  const date = dateValue(req.params.date);
  if(date > shiftDate(clock().date,90)) fail('Choose a date within the next 90 days');
  const memberId = scope.own;
  const names = await syncClientProjects(models, scope.visible, scope.projects);
  const [projects, submission, assignments, settings] = await Promise.all([
    models.Project.find({ ...visibleProjects(scope), archived: false }).sort('name').lean(),
    models.Submission.findById(`${memberId}:${date}`).lean(),
    req.user.directAssignmentsPaused ? [] : models.Assignment.find({ memberId }).lean(),
    models.Member.findById(memberId).lean(),
  ]);
  for (const project of projects) scope.dailyProjectIds.add(String(project._id));
  const [catalog, reviewAllowed, live] = await Promise.all([
    models.CatalogTask.find({ projectId: { $in: projects.map((project) => project._id) }, archived: false }).sort('title').lean(),
    canLogReview(req.user),
    projectWorkflowStatuses(submission ? [submission] : []),
  ]);
  const workItems = await listClientWork(projects, req.user, date, undefined, catalog);
  const budgetCatalog = withClientBudgets(catalog, workItems);
  const plans = (await plansForDay(models, memberId, date, projects.map(p => String(p._id))))
    .filter(p => workItems.some(item => item.id === p.workItemId));
  res.json({
    date, holiday: (await holidayCalendar(models, date))[0] || null, entryLimit: dailyEntryLimit,
    projects: projects.map((project) => ({
      ...project, clientName: names.get(project.clientId), canAddCustomTask: canLogCustomOnAnyVisibleProject(req.user),
    })),
    workItems,
    plans: plans.map(({ channelId, channelName, delivery, slackTs, ...plan }) => plan),
    catalog: await catalogAvailability(models, memberId, date, budgetCatalog.filter((task) => reviewAllowed || !isReview(task.title))),
    assignments: assignments.filter((entry) => scope.dailyProjectIds.has(entry.projectId)), memberName: req.user.name,
    reviewProjects: reviewAllowed ? projects.filter((project) => includes(scope.managed, project.clientId)).map((project) => String(project._id)) : [],
    submission: live[0] && {...publicSubmission(live[0], live[0].entries.filter((entry) => visibleEntry(scope, entry))),projectSlack:await projectSlackStatus(models,live[0])},
    slackEnabled: slackConfigured(),
    hubstaffAccess: !scope.monitorOnly && (isSuper(req.user) || !!settings?.hubstaffAccess),
  });
}));

r.put('/day/:date', route(async (req, res, models, scope) => {
  enforce(!isSuper(req.user));
  const date = dateValue(req.params.date);
  if (date > clock().date) fail('Daily work cannot be submitted for a future date');
  const { entries, version } = req.body;
  if (!Array.isArray(entries) || entries.length > dailyEntryLimit) fail(`Enter up to ${dailyEntryLimit} tasks for the day`);
  if (entries.some((entry) => !entry || typeof entry !== 'object')) fail('Enter a valid task');

  const key = `${scope.own}:${date}`;
  const reviewAllowed = await canLogReview(req.user);
  const submission = await withBudgetTransaction(models, (session) =>
    saveDay(req.user, models, scope, { date, key, entries, version, reviewAllowed, session }));
  const [live] = await projectWorkflowStatuses([submission.toObject()]);
  res.json({...publicSubmission(live, live.entries.filter((entry) => visibleEntry(scope, entry))),projectSlack:await projectSlackStatus(models,live)});
}, false, true));

r.post('/day/:date/slack', route(async (req, res, models, scope) => {
  enforce(!isSuper(req.user));
  const date = dateValue(req.params.date);
  const key = `${scope.own}:${date}`;
  if (!slackConfigured()) throw new HttpError(503, 'Slack is not configured');
  const submission = await models.Submission.findById(key);
  if (!submission || (!submission.entries.length && !submission.slackTs)) fail('Add a task draft before sending to Slack');
  enforce(submission.entries.every((entry) => visibleEntry(scope, entry)));
  if (submission.delivery === 'uncertain') throw new HttpError(409, 'The last Slack delivery could not be confirmed.');
  if (submission.__v !== req.body.version) throw new HttpError(409, 'This submission changed. Reload it before sending.');
  // Explicit assignments are drafts until the employee includes them in their normal submission.
  const planProjects = await models.Project.find({ ...visibleProjects(scope), archived: false }).lean();
  const plans = await plansForDay(models, scope.own, date, planProjects.map(p => String(p._id)));
  const work = plans.length ? await listClientWork(planProjects, req.user, date) : [];
  if (plans.some(p => !p.completed && work.some(item => item.id === p.workItemId) && !submission.entries.some(e => e.planId === p._id))) {
    fail('Include your assigned tasks in Daily Work before sending to Slack.');
  }
  const newChannel = canSendToNewSlackChannel(submission);
  const needsQueue = submission.delivery == null || submission.delivery === 'skipped' ||
    (submission.delivery === 'sent' && !slackConfirmed(submission));
  if (needsQueue || newChannel) {
    const firstSentAt = newChannel && firstSlackDelivery(submission);
    const queued = await models.Submission.updateOne({ _id: key, __v: submission.__v, delivery: submission.delivery ?? null }, {
      $set: {
        delivery: 'pending', deliveryAfter: new Date(),
        ...(newChannel && { slackChannel: process.env.DAILY_WORK_SLACK_CHANNEL }),
        ...(firstSentAt && { firstSlackSentAt: firstSentAt }),
      },
      ...(newChannel && { $unset: { slackTs: '' } }),
      $inc: { __v: 1 },
    });
    if (!queued.modifiedCount) throw new HttpError(409, 'This submission changed. Reload it before sending.');
  }
  const result = await deliverSubmission(models, key);
  const [live] = await projectWorkflowStatuses([result.toObject()]);
  res.json({...publicSubmission(live, live.entries.filter((entry) => visibleEntry(scope, entry))),projectSlack:await projectSlackStatus(models,live)});
}, false, true));

async function saveDay(user, models, scope, { date, key, entries, version, reviewAllowed, session }) {
  const previous = await models.Submission.findById(key).session(session);
  if ((previous && previous.__v !== version) || (!previous && version != null)) {
    throw new HttpError(409, 'This submission changed. Refresh before saving again.');
  }
  if (previous?.delivery === 'sending') {
    throw new HttpError(409, 'Slack delivery is in progress. Try again in a moment.');
  }
  if (!previous && !entries.length) fail('Add at least one task');
  const projectIds = [...new Set([...entries, ...(previous?.entries || [])].map((entry) => idValue(entry.projectId)))];
  const catalog = await models.CatalogTask.find({ projectId: { $in: projectIds } }).session(session).lean();
  const linkedProjects = await models.Project.find({ _id: { $in: projectIds }, ...visibleProjects(scope) }).session(session).lean();
  const removedProjects = new Set((await ClientProject.distinct('_id', {
    _id: { $in: linkedProjects.map((project) => project.workflowProjectId).filter(Boolean) }, deletedAt: { $ne: null },
  })).map(String));
  const workItems = await listClientWork(linkedProjects, user, undefined, session);
  const budgetCatalog = withClientBudgets(catalog, workItems);
  const [before] = previous ? await projectWorkflowStatuses([previous.toObject()], undefined, session) : [];
  const saved = [];
  const plans = await plansForDay(models, scope.own, date, projectIds, session);
  const completed = new Set();
  for (const input of entries) {
    const existing = input._id && previous?.entries.id(idValue(input._id));
    if (input._id && !existing) fail('A task has changed. Refresh before saving again.');
    if (existing && saved.some((row) => String(row._id) === input._id)) fail('Each task can only be included once');
    const sameProject = !!existing && existing.projectId === input.projectId;
    if (existing?.workflowTaskId && !sameProject) fail('Remove the entry and add another to change its project');
    const project = sameProject ? null : await projectInScope(models, scope, input.projectId, false, session);
    if (project?.archived || removedProjects.has(project?.workflowProjectId)) fail('Select an active project');
    const projectId = String(project?._id || existing.projectId);
    const clientId = project?.clientId || existing.clientId;
    if (!visibleEntry(scope, { clientId, projectId })) {
      if (existing && sameProject) { saved.push(existing.toObject()); continue; }
      enforce(false);
    }

    const enteredTitle = textValue(input.title, 230);
    const hours = hoursValue(input.hours);
    const { priority, status } = input;
    if (!['low', 'normal', 'high'].includes(priority) || !['incomplete', 'complete'].includes(status)) fail('Choose a valid status and priority');
    const projectCatalog = catalog.filter((item) => item.projectId === projectId);
    const namedTask = projectCatalog.find((item) => !item.archived && taskName(item.title) === taskName(enteredTitle));
    let catalogTask = namedTask;
    if (input.catalogId) {
      catalogTask = projectCatalog.find((item) => String(item._id) === idValue(input.catalogId));
      if (!catalogTask) fail('Select a task from this project');
      if (namedTask && namedTask !== catalogTask) fail('Select the saved task that matches this name');
    }
    const isExistingTask = sameProject && catalogTask &&
      (String(catalogTask._id) === existing.catalogId || taskName(catalogTask.title) === taskName(existing.title));
    if (catalogTask?.archived && !isExistingTask) fail('Select an active catalog task');
    const title = catalogTask?.title || enteredTitle;
    if (isReview(title) && !reviewAllowed) {
      if (!sameProject || !isReview(existing.title) || hours > existing.hours) {
        throw new HttpError(403, 'Only Simran, Krupali, Jaini and Riddhi can log Review hours');
      }
    }
    const projectWork = workItems.filter((item) => item.projectId === projectId);
    const master = projectWork.find((item) => item.id === (input.workItemId || existing?.workItemId)) ||
      projectWork.find((item) => taskName(item.title) === taskName(title));
    const customEdit = sameProject && !existing.catalogId && !existing.workItemId && !isReview(existing.title) &&
      !catalogTask && !master && !isReview(title);
    if (existing && hours > existing.hours && !customEdit) fail('Saved assigned task hours can only be reduced');
    if (!sameProject && !catalogTask && !master && !canLogCustomOnAnyVisibleProject(user) &&
      (projectWork.length || projectCatalog.some((item) => !item.archived && !isReview(item.title)))) {
      fail('Select a task from this project’s task list');
    }
    const description = master?.description || textValue(input.description ?? existing?.description, 3000, false);
    const row = {
      ...(existing && { _id: existing._id }),
      projectId, clientId, projectName: project?.name || existing.projectName,
      title, description, note: textValue(input.note ?? existing?.note, 500, false), hours, priority, status, catalogId: catalogTask && String(catalogTask._id),
    };
    const linkedProject = project || await projectInScope(models, scope, projectId, false, session);
    if (existing?.workflowTaskId && input.workflowTaskId && input.workflowTaskId !== existing.workflowTaskId) {
      fail('Remove the entry and add another to change its linked task');
    }
    // A distribution occurrence has its own lifecycle, independent of legacy recurring Task records.
    // Attach by exact master ID before deciding whether to link a legacy task.
    if (master) row.workItemId = master.id;
    attachPlan(row, input, existing, plans);
    if (row.planId && !existing?.workflowTaskId) {
      if (!master && !existing) fail('This assigned master task is no longer available');
      row.title = master?.title || existing.title;
      row.description = master?.description || existing?.description;
    } else {
      const completedId = await saveWorkflowEntry({ user, models, project: linkedProject, row, existing, input, date, session,
        managed: !scope.monitorOnly && includes(scope.managed, clientId), period: catalogTask?.period });
      if (completedId) completed.add(completedId);
    }
    if (row.planId && saved.some(item => item.planId === row.planId)) fail('An assigned task can only be included once');
    if (row.status === 'incomplete' && row.workflowStatus !== 'pending_review') row.incompleteReason = existing?.incompleteReason;
    saved.push(row);
  }
  // Keep mandatory assignments in saved work, even if a client removes the entry from its payload.
  for (const existing of previous?.entries || []) {
    if (existing.planId && !saved.some(row => String(row._id) === String(existing._id))) fail('Assigned tasks cannot be removed');
  }
  // A full-day save cannot remove entries for a client whose access was revoked.
  for (const existing of previous?.entries || []) {
    if (!visibleEntry(scope, existing) && !saved.some((row) => String(row._id) === String(existing._id))) {
      saved.push(existing.toObject());
    }
  }
  const submission = previous || new models.Submission({ _id: key, memberId: scope.own, date });
  const initial = !previous;
  if (!initial && !completed.size && JSON.stringify(saved.map(comparableEntry)) === JSON.stringify(previous.entries.map(comparableEntry))) {
    return submission;
  }
  const [after] = await projectWorkflowStatuses([{ entries: saved }], undefined, session);
  await validateBudgets(models, scope.own, date, budgetCatalog, after.entries, before?.entries || [], session);
  submission.memberName = user.name;
  submission.entries = saved;
  markUnsent(submission);
  await submission.save({ session });
  await validateLinkedCompletion(models, user, [...completed], session, submission._id);
  return submission;
}

function comparableEntry(entry) {
  return ['_id', 'projectId', 'catalogId', 'workflowTaskId', 'workflowStatus', 'workItemId', 'planId', 'assignedByName', 'title', 'description', 'note', 'incompleteReason', 'hours', 'priority', 'status'].map((field) => String(entry[field] ?? ''));
}

function markUnsent(submission) {
  if (submission.delivery !== 'uncertain') submission.delivery = 'skipped';
  submission.deliveryAfter = new Date();
  submission.deliveryAt = undefined;
}

function statusEntry(entry, own, scope, graceDay) {
  const { workflowAssignedToMember, workflowCompletedByActor, ...row } = entry;
  const manager = !scope.monitorOnly && managedEntry(scope, row);
  return { ...row, canUpdateStatus: workflowAssignedToMember !== false &&
    (manager || (own && (row.workflowStatus !== 'done' || workflowCompletedByActor || graceDay))) };
}

r.patch('/day/:date/members/:memberId/entries/:id/status', route(async (req, res, models, scope) => {
  const date = dateValue(req.params.date);
  const memberId = idValue(req.params.memberId);
  enforce(!(await User.exists({ _id: memberId, role: 'super_admin' })));
  const entryId = idValue(req.params.id);
  const own = scope.own === memberId;
  const graceDay = isStatusUpdateGraceDay(date);
  enforce(own || (!scope.monitorOnly && (['manager','admin'].includes(req.user.role) || includes(scope.members, memberId))));
  const { status, version } = req.body;
  if (!['incomplete', 'complete'].includes(status)) fail('Choose a valid status');
  const reason = status === 'incomplete' && req.body.reason !== undefined ? textValue(req.body.reason, 500) : undefined;

  const submission = await withBudgetTransaction(models, async (session) => {
    const doc = await models.Submission.findById(`${memberId}:${date}`).session(session);
    const entry = doc?.entries.id(entryId);
    if (!entry) throw new HttpError(404, 'Task entry not found');
    enforce(own ? visibleEntry(scope, entry) : managedEntry(scope, entry) || (req.user.role === 'admin' && !!entry.planId));
    if (doc.__v !== version) throw new HttpError(409, 'This task changed. Refresh before saving again.');
    if (doc.delivery === 'sending') throw new HttpError(409, 'Slack delivery is in progress. Try again in a moment.');

    let task;
    if (entry.workflowTaskId) {
      if (Task.db.getClient() !== models.Submission.db.getClient()) throw new HttpError(503, 'The linked Workflow task is unavailable');
      task = await Task.findOne({ _id: entry.workflowTaskId, client: entry.clientId, deletedAt: null }).session(session);
      if (task && !task.assignees.some((id) => String(id) === memberId)) {
        throw new HttpError(409, 'The linked Workflow task is no longer available');
      }
      // Keep the saved Daily Work entry editable when its linked occurrence was removed.
      if (!task) entry.workflowStatus = 'unavailable';
    }
    const wasComplete = task ? task.status === 'done' : entry.status === 'complete';
    if (status === 'incomplete' && reason === undefined && !wasComplete) fail('Enter an incomplete note');
    if (task) {
      applyTaskTransition(task, { status: status === 'complete' ? 'done' : 'in_progress' }, {
        manager: !scope.monitorOnly && managedEntry(scope, entry), isAssignee: own, actorId: req.user._id,
        allowAssigneeReopen: graceDay,
      });
      if (task.isModified()) await task.save({ session });
      entry.workflowStatus = task.status;
      entry.status = task.status === 'done' ? 'complete' : 'incomplete';
    } else {
      entry.status = status;
    }
    entry.incompleteReason = reason;
    if (doc.isModified()) {
      if (!graceDay) markUnsent(doc);
      await doc.save({ session });
      if (!wasComplete && entry.status === 'complete') {
        if (task) await validateLinkedCompletion(models, req.user, [String(task._id)], session);
        else await validateCompletedEntries(models, req.user, [doc.toObject()], (row) => String(row._id) === entryId, session);
      }
    }
    return doc;
  });
  const [live] = await projectWorkflowStatuses([submission.toObject()], req.user._id);
  const entry = live.entries.find((row) => String(row._id) === entryId);
  res.json({ entry: statusEntry(entry, own, scope, graceDay), version: submission.__v, awaitingSlack: !slackConfirmed(submission) });
}, false, true));

async function reportRows(req, models, scope) {
  const from = dateValue(req.query.from || clock().date);
  const to = dateValue(req.query.to || from);
  if (to < from || to > shiftDate(from, 30)) fail('Select a date range of up to 31 days');
  const adminIds = (await superAdminIds()).map(String);
  const filter = { date: { $gte: from, $lte: to }, memberId: { $nin: adminIds } };
  const projectId = req.query.projectId ? idValue(req.query.projectId) : null;
  if (projectId) filter['entries.projectId'] = projectId;
  const manager = req.user.role === 'manager';
  const entryScope = { $or: [
    { clientId: { $in: scope.managed || [] } },
    { projectId: { $in: [...scope.managedDailyProjectIds] } },
  ] };
  if (manager) filter.$or = [{ memberId: scope.own }, { entries: { $elemMatch: entryScope } }];
  if (req.query.memberId) {
    const memberId = idValue(req.query.memberId);
    if (!manager) enforce(includes(scope.members, memberId));
    if (adminIds.includes(memberId.toLowerCase())) return [];
    filter.memberId = memberId;
  } else if (!manager && scope.members !== null) filter.memberId.$in = scope.members;
  const documents = await projectWorkflowStatuses(await models.Submission.find(filter).sort({ date: -1, memberName: 1 }).lean(), req.user._id);
  return documents.flatMap((doc) => {
    const own = doc.memberId === scope.own;
    const graceDay = isStatusUpdateGraceDay(doc.date);
    const entries = doc.entries.filter((entry) => (own ? visibleEntry(scope, entry) : managedEntry(scope, entry)) &&
      (!projectId || entry.projectId === projectId) &&
      (!req.query.status || entry.status === req.query.status));
    return entries.length ? [publicSubmission(doc, entries.map((entry) => statusEntry(entry, own, scope, graceDay)))] : [];
  });
}

export async function listDailySubmissions(user, query) {
  const { models, scope } = await dailyContext(user);
  return reportRows({ user, query }, models, scope);
}

r.get('/reports', route(async (req, res, models, scope) => {
  const [submissions, members, projects] = await Promise.all([
    reportRows(req, models, scope), roster(scope, models, true),
    models.Project.find(visibleProjects(scope)).sort('name').lean(),
  ]);
  const reportMembers = new Map(members.filter((member) => !isSuper(member)).map(({ id, name }) => [id, { id, name }]));
  if (req.user.role === 'manager') {
    for (const { memberId, memberName } of submissions) {
      if (!reportMembers.has(memberId)) reportMembers.set(memberId, { id: memberId, name: memberName });
    }
    if (req.query.memberId) {
      const allMembers = await reportRows({ ...req, user: req.user, query: { ...req.query, memberId: '' } }, models, scope);
      for (const { memberId, memberName } of allMembers) {
        if (!reportMembers.has(memberId)) reportMembers.set(memberId, { id: memberId, name: memberName });
      }
    }
  }
  res.json({ submissions, members: [...reportMembers.values()].sort((a, b) => a.name.localeCompare(b.name)), projects, slackEnabled: !scope.monitorOnly && slackConfigured() });
}));

r.get('/project-insights/:id', route(async (req, res, models) => {
  const id = idValue(req.params.id);
  const project = await ClientProject.findOne({ _id: id, deletedAt: null }).select('client projectManager').lean();
  if (!project) throw new HttpError(404, 'Project not found');
  enforce(canMonitorAllWork(req.user) || isAssignedProjectManager(req.user, project) ||
    req.user.role === 'manager' && await canManageProject(req.user, project));
  const date = dateValue(req.query.date || clock().date);
  await syncClientProjects(models, [], [id]);
  const dailyProject = await models.Project.findOne({ workflowProjectId: id }).select('_id').lean();
  if (!dailyProject) return res.json({ projectId: null, budgets: [] });
  const catalog = await models.CatalogTask.find({ projectId: String(dailyProject._id), archived: false }).sort('title').lean();
  const work = await listClientWork([{ ...dailyProject, workflowProjectId: id }], req.user, undefined, undefined, catalog);
  const budgets = withClientBudgets(catalog, work).filter(({ title }) => !isReview(title));
  res.json({ projectId: String(dailyProject._id), budgets: await projectBudgetUsage(models, date, budgets) });
}));

r.post('/reports/slack', route(async (req, res, models, scope) => {
  const submissions = await reportRows(req, models, scope);
  if (!submissions.length) fail('No daily work matches these filters');
  if (!slackConfigured()) throw new HttpError(503, 'Slack is not configured');
  const automation = await loadEntryAutomation(submissions);
  await postSlack(['Project Summary by Member', ...submissions.map((submission) => submissionText(submission, undefined, automation))]
    .join('\n\n'), { userError: true });
  res.json({ ok: true });
}));

r.get('/missing/:date', route(async (req, res, models, scope) => {
  const date = dateValue(req.params.date);
  const { expected, missing, holiday } = await missingSubmissions(models, date, { scope });
  res.json({ expected, holiday, missing: missing.map(({ id, name, shift, shiftStart }) => ({ id, name, shift, shiftStart })) });
}));

async function missingSlackReport(models, inputDate) {
  const date = dateValue(inputDate);
  const now = clock();
  if (date > now.date) fail('Choose today or an earlier date');
  const report = await missingSubmissions(models, date, { at: date === now.date ? now.time : undefined, enrolledOnly: false });
  const message = `<!channel> ${missingSubmissionText(report, date)}`;
  const previewVersion = createHash('sha256').update(date + '\n' + message).digest('hex');
  return { ...report, message, previewVersion };
}

r.get('/missing/:date/slack', route(async (req, res, models) => {
  const { expected, missing, previewVersion, holiday } = await missingSlackReport(models, req.params.date);
  res.json({
    expected, missing: missing.map(({ id, name, shiftStart }) => ({ id, name, shiftStart })),
    previewVersion, holiday, slackEnabled: slackConfigured() && !holiday,
  });
}, true));

r.post('/missing/:date/slack', route(async (req, res, models) => {
  if (!slackConfigured()) throw new HttpError(503, 'Slack is not configured');
  const report = await missingSlackReport(models, req.params.date);
  if (report.holiday) fail('This date is a company holiday. No submission reminder is required.');
  if (req.body.previewVersion !== undefined && req.body.previewVersion !== report.previewVersion) {
    throw new HttpError(409, 'The missing list changed. Review the refreshed list before sending.');
  }
  await postSlack(report.message, { userError: true });
  res.json({ expected: report.expected, missing: report.missing.length });
}, true));

r.get('/manage', route(async (req, res, models, scope) => {
  const names = await syncClientProjects(models, scope.managed);
  const [workflow, projects, members, leave] = await Promise.all([
    workflowProjects(scope), models.Project.find(scoped(scope.managed)).sort('name').lean(), roster(scope, models),
    models.Leave.find({ period: { $ne: true }, date: { $gte: shiftDate(clock().date, -31) }, ...(scope.members !== null && { memberId: { $in: scope.members } }) }).sort('date').lean(),
  ]);
  const projectIds = projects.map((project) => project._id);
  const [catalog, assignments] = await Promise.all([
    models.CatalogTask.find({ projectId: { $in: projectIds } }).sort('title').lean(),
    models.Assignment.find({ projectId: { $in: projectIds }, ...(scope.members !== null && { memberId: { $in: scope.members } }) }).lean(),
  ]);
  res.json({ ...workflow, dailyProjects: projects.map((project) => ({ ...project, clientName: names.get(project.clientId) })),
    workItems: await listClientWork(projects, req.user), members, catalog, assignments, leave });
}, true));

r.post('/projects/import', route(async (req, res, models) => {
  res.json(await importDailyProjects(models, req.body.text));
}, true));

r.post('/projects', route(async (req, res, models, scope) => {
  const clientId = idValue(req.body.clientId);
  const workflowProjectId = req.body.workflowProjectId ? idValue(req.body.workflowProjectId) : undefined;
  await validateProjectLink(scope, clientId, workflowProjectId);
  const name = textValue(req.body.name, 120);
  const project = await models.Project.db.transaction(async (session) => {
    const [created] = await models.Project.create([{ clientId, workflowProjectId, name }], { session });
    await ensureReviewCatalog(models, [created], session);
    return created;
  });
  res.status(201).json(project);
}, true));

r.patch('/projects/:id', route(async (req, res, models, scope) => {
  const project = await projectInScope(models, scope, req.params.id, true);
  if (req.body.name !== undefined) project.name = textValue(req.body.name, 120);
  if (req.body.archived === false && project.workflowProjectId) {
    await validateProjectLink(scope, project.clientId, project.workflowProjectId);
  }
  if (typeof req.body.archived === 'boolean') project.archived = req.body.archived;
  res.json(await project.save());
}, true));

function catalogFields(input, fallbackPeriod = 'daily') {
  if (!input || typeof input !== 'object') fail('Enter task details');
  const title = textValue(input.title, 230);
  if (isReview(title)) fail('Review is added automatically with a one-hour daily limit');
  const period = input.period ?? fallbackPeriod;
  if (!Object.hasOwn(periodLimits, period)) fail('Choose a daily, weekly or monthly limit');
  return { title, period, description: textValue(input.description, 800, false), hours: hoursValue(input.hours, periodLimits[period]) };
}

r.post('/projects/:id/catalog', route(async (req, res, models, scope) => {
  const project = await projectInScope(models, scope, req.params.id, true);
  if (project.archived) fail('Restore this project before adding catalog tasks');
  const items = Array.isArray(req.body.items) ? req.body.items : [req.body];
  if (!items.length || items.length > 200) fail('Enter between 1 and 200 tasks');
  const valid = items.map((item) => catalogFields(item));
  const titles = new Set(valid.map(({ title }) => title.toLocaleLowerCase('en')));
  if (titles.size !== valid.length) fail('Each task name in the import must be unique');
  const projectId = String(project._id);
  await models.CatalogTask.bulkWrite(valid.map((item) => ({ updateOne: {
    filter: { projectId, title: item.title }, collation: catalogCollation,
    update: { $set: { ...item, archived: false }, $setOnInsert: { projectId } }, upsert: true,
  } })));
  res.status(201).json({ saved: valid.length });
}, true));

r.patch('/catalog/:id', route(async (req, res, models, scope) => {
  const item = await models.CatalogTask.findById(idValue(req.params.id));
  if (!item) throw new HttpError(404, 'Catalog task not found');
  await projectInScope(models, scope, item.projectId, true);
  if (isReview(item.title)) fail('Review has a fixed one-hour daily limit');
  if (['title', 'description', 'hours', 'period'].some((field) => req.body[field] !== undefined)) {
    item.set(catalogFields({ title: item.title, description: item.description, hours: item.hours, ...req.body }, item.period));
  }
  if (typeof req.body.archived === 'boolean') item.archived = req.body.archived;
  res.json(await item.save());
}, true));

r.put('/projects/:id/members/:memberId', route(async (req, res, models, scope) => {
  const project = await projectInScope(models, scope, req.params.id, true);
  const memberId = idValue(req.params.memberId);
  enforce(includes(scope.members, memberId));
  if (!(await User.exists({ _id: memberId, active: true }))) fail('Select an active employee');
  const projectId = String(project._id);
  const _id = `${projectId}:${memberId}`;
  if (req.body.remove === true) await models.Assignment.deleteOne({ _id });
  else await models.Assignment.updateOne({ _id }, { $set: { projectId, memberId, hours: hoursValue(req.body.hours) } }, { upsert: true });
  res.json({ ok: true });
}, true));

r.put('/members/:id', route(async (req, res, models, scope) => {
  const _id = idValue(req.params.id);
  enforce(includes(scope.members, _id));
  if (!(await User.exists({ _id, active: true }))) fail('Select an active employee');
  const { enrolled, shift, reportFrom, hubstaffAccess, hubstaffUserId } = req.body;
  if (!['morning', 'afternoon'].includes(shift) || typeof enrolled !== 'boolean') fail('Choose a reporting setting and shift');
  const settings = { enrolled, shift, reportFrom: reportFrom ? dateValue(reportFrom) : null };
  if (isSuper(req.user)) {
    if (hubstaffUserId && !/^\d{1,16}$/.test(hubstaffUserId)) fail('Enter a numeric Hubstaff user ID');
    settings.hubstaffAccess = hubstaffAccess === true;
    settings.hubstaffUserId = hubstaffUserId || null;
  }
  await models.Member.updateOne({ _id }, { $set: settings }, { upsert: true });
  res.json({ ok: true });
}, true));

r.put('/members/:id/leave/:date', route(async (req, res, models, scope) => {
  const memberId = idValue(req.params.id);
  enforce(includes(scope.members, memberId));
  if (!(await User.exists({ _id: memberId, active: true }))) fail('Select an active employee');
  const date = dateValue(req.params.date);
  const _id = `${memberId}:${date}`;
  if (req.body.remove === true) await models.Leave.deleteOne({ _id });
  else await models.Leave.updateOne({ _id }, { $set: { memberId, date } }, { upsert: true });
  res.json({ ok: true });
}, true));

r.get('/hubstaff/:date', route(async (req, res, models, scope) => {
  const settings = await models.Member.findById(scope.own).lean();
  enforce(!scope.monitorOnly && (isSuper(req.user) || settings?.hubstaffAccess));
  if (!hubstaffConfigured()) throw new HttpError(503, 'Hubstaff is not configured');
  const date = dateValue(req.params.date);
  const members = (await roster(scope, models)).filter((member) => member.hubstaffUserId);
  res.json({ rows: await hubstaff(date, members) });
}));

export default r;
