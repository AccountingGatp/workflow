import { Router } from 'express';
import mongoose from 'mongoose';
import { ClientProject, ProjectWorkItem, User, masterAssigneeIds } from '../models/index.js';
import { automationCode } from '../services/task-automation.js';
import { ah, HttpError } from '../middleware/auth.js';
import { canSeeProject, canManageProject, canManageClient, canEditProjectWork, clientAssignees, canMaintainTasks, ensureAssigneeAccess, audit } from '../services/access.js';

const r = Router();
async function authorized(req, manager = false) {
  const { clientId, projectId } = req.params;
  if (!mongoose.isValidObjectId(clientId) || !mongoose.isValidObjectId(projectId)) throw new HttpError(404, 'Project not found');
  const project = await ClientProject.findOne({ _id: projectId, client: clientId, deletedAt: null }).select('_id client projectManager');
  if (!project) throw new HttpError(404, 'Project not found');
  if (!(manager ? await canEditProjectWork(req.user, project) : req.user.role === 'admin' || await canSeeProject(req.user, project))) throw new HttpError(403, 'Project access denied');
  return project;
}
function safeLinks(links) {
  if (!Array.isArray(links)) throw new HttpError(400, 'Links must be a list');
  if (links.length > 40) throw new HttpError(400, 'Too many links');
  return links.map(l => {
    const label = String(l.label || '').trim().slice(0, 140);
    const url = String(l.url || '').trim();
    if (!label || !url || !/^https:\/\//i.test(url)) throw new HttpError(400, 'Each reference requires a label and an HTTPS link');
    try { const parsed = new URL(url); if (parsed.protocol !== 'https:') throw new Error('protocol'); }
    catch { throw new HttpError(400, 'Invalid reference URL'); }
    return { label, url };
  });
}
function payload(body) {
  const name = String(body?.title || '').trim();
  if (!name || name.length > 180) throw new HttpError(400, 'Task name must be 1–180 characters');
  const allowed = ['category','responsible','weeklyHours','frequency','executionDay','software','reminder','notes'];
  const result = { title: name };
  for (const k of allowed) if (body[k] !== undefined) result[k] = String(body[k] || '').trim().slice(0, 3000);
  if (body.automated !== undefined) result.automated = !!body.automated;
  if (body.automationStatus !== undefined) {
    if (body.automationStatus !== null && typeof body.automationStatus !== 'boolean') {
      throw new HttpError(400, 'Choose Automated or Not automated');
    }
    result.automationStatus = body.automationStatus;
  }
  if (body.links !== undefined) result.links = safeLinks(body.links);
  Object.assign(result, assignmentPayload(body));
  return result;
}
function assignmentPayload({ responsibleUser, responsibleUsers }) {
  if (responsibleUsers === undefined && responsibleUser === undefined) return {};
  const ids = responsibleUsers === undefined ? (responsibleUser ? [responsibleUser] : []) : responsibleUsers;
  if (!Array.isArray(ids) || ids.length > 25 || ids.some((id) => typeof id !== 'string' || !mongoose.isValidObjectId(id))) {
    throw new HttpError(400, 'Select up to 25 valid employees');
  }
  const selected = [...new Set(ids.map((id) => id.toLowerCase()))];
  return { responsibleUsers: selected, responsibleUser: selected[0] || null };
}

async function resolveAssignedEmployee(actor, project, data, existing) {
  if (data.responsibleUsers === undefined) return data;
  const selected = data.responsibleUsers;
  const previous = new Set(masterAssigneeIds(existing).map(String));
  const people = await User.find({ _id: { $in: selected }, active: true, deletedAt: null, role: { $ne: 'super_admin' } }).select('name role');
  if (people.length !== selected.length) throw new HttpError(400, 'Select active employees');
  for (const person of people) {
    if (!previous.has(String(person._id))) await ensureAssigneeAccess(actor, project.client, person, project._id);
  }
  return data;
}

export async function withMasterAssignees(items) {
  const ids = [...new Set(items.flatMap((item) => masterAssigneeIds(item).map(String)))];
  const people = await User.find({ _id: { $in: ids }, deletedAt: null, role: { $ne: 'super_admin' } }).select('name').lean();
  const names = new Map(people.map(({ _id, name }) => [String(_id), { id: String(_id), name }]));
  return items.map(({ responsible, responsibleUser, responsibleUsers, ...item }) => {
    const assignedEmployees = masterAssigneeIds({ responsibleUser, responsibleUsers }).map((id) => names.get(String(id))).filter(Boolean);
    return { ...item, responsibleUser: assignedEmployees[0]?.id, assignedEmployees };
  });
}

export async function listMasterTaskAssignees(user, clientId, projectId) {
  const project = await authorized({ user, params: { clientId, projectId } }, true);
  const existingAccessOnly = !await canManageClient(user, project.client);
  return clientAssignees(user, project.client, project._id, { existingAccessOnly });
}

r.get('/clients/:clientId/projects/:projectId/work-items/access', ah(async (req, res) => {
  const project = await authorized(req);
  const canEdit = await canEditProjectWork(req.user, project);
  const canArchive = canEdit && canMaintainTasks(req.user);
  res.json({ canEdit, canArchive, role: req.user.role });
}));
r.get('/clients/:clientId/projects/:projectId/work-items/assignees', ah(async (req, res) => {
  res.json(await listMasterTaskAssignees(req.user, req.params.clientId, req.params.projectId));
}));
r.get('/clients/:clientId/projects/:projectId/work-items', ah(async (req,res) => {
  await authorized(req);
  const items = await ProjectWorkItem.find({ project: req.params.projectId, active: { $ne: false } })
    .sort({ createdAt: 1, _id: 1 }).lean();
  res.json((await withMasterAssignees(items)).map((item) => ({ ...item, automationCode: automationCode(item) })));
}));
export async function createMasterTask(user, clientId, projectId, body) {
  const project = await authorized({ user, params: { clientId, projectId } }, true);
  const doc = await ProjectWorkItem.create({
    ...await resolveAssignedEmployee(user, project, payload(body)), client: project.client, project: project._id,
  });
  await audit(user, 'project.work.create', { entity: 'ProjectWorkItem', entityId: doc._id, client: project.client, project: project._id, summary: 'Added project work item ' + doc.title });
  return doc;
}

r.post('/clients/:clientId/projects/:projectId/work-items', ah(async (req, res) => {
  res.status(201).json(await createMasterTask(req.user, req.params.clientId, req.params.projectId, req.body));
}));
async function updateMasterTask(user, clientId, projectId, id, data, requestedAutomationCode) {
  const project = await authorized({ user, params: { clientId, projectId } }, true);
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, 'Work item not found');
  const filter = { _id: id, project: project._id, active: { $ne: false } };
  const existing = await ProjectWorkItem.findOne(filter).select('title responsibleUser responsibleUsers');
  if (!existing) throw new HttpError(404, 'Work item not found');
  if (requestedAutomationCode !== undefined) {
    const effectiveCode = automationCode({ title: existing.title, automationStatus: data.automationStatus });
    if (effectiveCode !== requestedAutomationCode) {
      throw new HttpError(400, 'Use N/A for non-automated Client Specific Tasks and YTA for other non-automated tasks');
    }
    filter.title = existing.title;
  }
  const doc = await ProjectWorkItem.findOneAndUpdate(filter,
    { $set: await resolveAssignedEmployee(user, project, data, existing) }, { returnDocument: 'after', runValidators: true });
  if (!doc) throw new HttpError(409, 'Work item changed. Read it again before retrying.');
  await audit(user, 'project.work.update', { entity:'ProjectWorkItem', entityId:doc._id, client:project.client, project:project._id, summary:'Updated project work item ' + doc.title });
  return doc;
}

export async function assignMasterTask(user, clientId, projectId, id, employeeIds) {
  const doc = await updateMasterTask(user, clientId, projectId, id, assignmentPayload({ responsibleUsers: employeeIds }));
  const [item] = await withMasterAssignees([doc.toObject()]);
  return { ...item, automationCode: automationCode(item) };
}

export async function setMasterTaskAutomation(user, clientId, projectId, id, code) {
  const doc = await updateMasterTask(user, clientId, projectId, id, { automationStatus: code === 'A' }, code);
  const [item] = await withMasterAssignees([doc.toObject()]);
  return { ...item, automationCode: automationCode(item) };
}

r.patch('/clients/:clientId/projects/:projectId/work-items/:id', ah(async (req,res) => {
  const { clientId, projectId, id } = req.params;
  res.json(await updateMasterTask(req.user, clientId, projectId, id, payload(req.body)));
}));
r.delete('/clients/:clientId/projects/:projectId/work-items/:id', ah(async (req,res) => {
  if (!canMaintainTasks(req.user)) throw new HttpError(403, 'You do not have permission to archive this task');
  const project = await authorized(req, true);
  if (!await canManageProject(req.user, project)) throw new HttpError(403, 'Only project managers can archive project tasks');
  if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, 'Work item not found');
  const doc = await ProjectWorkItem.findOneAndUpdate({ _id:req.params.id, project:project._id },
    { $set:{ active:false } }, { new:true });
  if (!doc) throw new HttpError(404, 'Work item not found');
  audit(req.user, 'project.work.archive', { entity:'ProjectWorkItem', entityId:doc._id, client:project.client, project:project._id, summary:'Archived project work item ' + doc.title });
  res.json({ ok:true });
}));
export default r;
