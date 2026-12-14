import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { AutomationGroup, Client, ClientProject, ProjectWorkItem, User } from '../models/index.js';
import { dailyDatabase } from '../daily-work/models.js';

const router = Router();
const activeUser = { deletedAt: null, active: { $ne: false } };
const objectId = /^[a-f\d]{24}$/i;
const date = /^\d{4}-\d{2}-\d{2}$/;
const validIds = (ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string' && objectId.test(id));

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const key = process.env.WORKFLOW_PLANNER_API_KEY || '';
  if (key.length < 32) return res.status(503).json({ error: 'Planner integration is disabled' });
  const expected = Buffer.from(`Bearer ${key}`);
  const supplied = Buffer.from(req.get('Authorization') || '');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

router.post('/user', async (req, res) => {
  const { id, email } = req.body || {};
  let lookup;
  if (typeof id === 'string' && objectId.test(id)) lookup = { _id: id };
  else if (typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email)) lookup = { email: email.toLowerCase() };
  else return res.status(400).json({ error: 'Provide a valid Workflow user ID or email' });
  const user = await User.findOne({ ...activeUser, ...lookup }).select('_id name email role').lean();
  res.json(user);
});

router.get('/people', async (_req, res) => {
  res.json(await User.find(activeUser).select('_id name email role title').sort({ name: 1 }).lean());
});

router.get('/projects', async (_req, res) => {
  const projects = await ClientProject.find({ deletedAt: null }).select('_id name client referenceClient businessType description projectManager.name').sort({ name: 1, _id: 1 }).lean();
  const clients = await Client.find({ _id: { $in: projects.flatMap((project) => [project.client, project.referenceClient].filter(Boolean)) } }).select('_id name standaloneProject').lean();
  res.json({ projects: projects.map((project) => ({ ...project, projectManager: project.projectManager?.name ? { name: project.projectManager.name } : null })), clients });
});

router.post('/catalog', async (req, res) => {
  const { projectIds } = req.body || {};
  if (!validIds(projectIds)) return res.status(400).json({ error: 'Provide valid Workflow project IDs' });
  const projects = await ClientProject.find({ _id: { $in: projectIds }, deletedAt: null }).distinct('_id');
  const [items, groups] = await Promise.all([
    ProjectWorkItem.find({ project: { $in: projects }, active: { $ne: false } })
      .select('_id title category software weeklyHours frequency automationStatus automationApp.name automationApp.url links.label links.url project responsible').lean(),
    AutomationGroup.find({ _id: { $in: projects } }).select('_id links.name links.url').lean(),
  ]);
  res.json({ items, groups });
});

router.post('/capacity', async (req, res) => {
  const { memberIds, start, deadline, useCommitted = false } = req.body || {};
  if (!validIds(memberIds) || memberIds.length > 100 || typeof start !== 'string' || typeof deadline !== 'string' ||
    !date.test(start) || !date.test(deadline) || start > deadline || typeof useCommitted !== 'boolean') {
    return res.status(400).json({ error: 'Provide valid member IDs and a date range' });
  }
  const users = await User.find({ _id: { $in: memberIds } }).select('_id name').lean();
  const ids = users.map((user) => String(user._id));
  if (!ids.length) return res.json({ users, leave: [], dist: [] });
  const db = await dailyDatabase();
  const [leave, dist] = await Promise.all([
    db.collection('leave').find({ memberId: { $in: ids }, date: { $lte: deadline },
      $or: [{ period: { $ne: true }, date: { $gte: start } }, { period: true }] },
    { projection: { _id: 0, memberId: 1, date: 1, period: 1, through: 1 } }).toArray(),
    useCommitted ? db.collection('work_distribution').find({ memberId: { $in: ids } },
      { projection: { _id: 0, memberId: 1, hours: 1 } }).toArray() : [],
  ]);
  res.json({ users, leave, dist });
});

export default router;
