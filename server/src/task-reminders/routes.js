import { Router } from 'express';
import { ah, HttpError, requireRole } from '../middleware/auth.js';
import { Client, User } from '../models/index.js';
import { clock } from '../daily-work/dates.js';
import { listSlackChannels } from '../daily-work/slack.js';
import { isSuper, visibleClientIds } from '../services/access.js';
import { remindersConfigured, sendReminderNow } from './jobs.js';
import { TaskReminder } from './model.js';
import { parseReminder, parseStatus } from './rules.js';

const r = Router();
r.use(requireRole('super_admin', 'manager', 'admin'));

// Super Admins see every reminder. Managers and TLs see the ones they set or are responsible for.
const scope = (user) => (isSuper(user) ? {} : { $or: [{ createdBy: user._id }, { assignee: user._id }] });
const people = [{ path: 'assignee', select: 'name' }, { path: 'createdBy', select: 'name' }];

async function findReminder(req) {
  const reminder = await TaskReminder.findOne({ _id: req.params.id, ...scope(req.user) });
  if (!reminder) throw new HttpError(404, 'Reminder not found');
  return reminder;
}

async function checkAssignee(id) {
  if (!(await User.exists({ _id: id, active: true, deletedAt: null }))) throw new HttpError(400, 'Choose an active person');
}

r.get('/', ah(async (req, res) => {
  const reminders = await TaskReminder.find(scope(req.user)).sort({ dueDate: 1, remindAt: 1 }).populate(people).lean();
  // Reminders saved before the two-status workflow are still open.
  const list = reminders.map((row) => row.status === 'in_progress' ? { ...row, status: 'pending' } : row);
  res.json({ today: clock().date, slackConfigured: remindersConfigured(), reminders: list });
}));

r.get('/options', ah(async (req, res) => {
  const visible = await visibleClientIds(req.user);
  const [users, clients] = await Promise.all([
    User.find({ active: true, deletedAt: null }).select('name +slackUserId').sort('name').lean(),
    Client.find({ status: { $ne: 'inactive' }, ...(visible && { _id: { $in: visible } }) }).select('name').sort('name').lean(),
  ]);
  res.json({ people: users.map(({ _id, name, slackUserId }) => ({ _id, name, slack: !!slackUserId })), clients: clients.map(({ name }) => name) });
}));

r.get('/channels', ah(async (req, res) => {
  res.json(await listSlackChannels({ includePrivate: isSuper(req.user) }));
}));

r.post('/', ah(async (req, res) => {
  const values = parseReminder(req.body);
  await checkAssignee(values.assignee);
  const reminder = await TaskReminder.create({ ...values, createdBy: req.user._id });
  res.status(201).json(await reminder.populate(people));
}));

r.put('/:id', ah(async (req, res) => {
  const reminder = await findReminder(req);
  const values = parseReminder(req.body);
  if ('channelId' in values && values.channelId !== reminder.channelId && !('channelName' in values)) values.channelName = null;
  if (String(reminder.assignee) !== values.assignee) await checkAssignee(values.assignee);
  const moved = reminder.dueDate !== values.dueDate || reminder.remindAt !== values.remindAt;
  // Moving a reminder to later today lets it send again at the new time.
  if (moved && values.remindAt > clock().time) values.lastRunOn = null;
  reminder.set(values);
  await reminder.save();
  res.json(await reminder.populate(people));
}));

r.patch('/:id/status', ah(async (req, res) => {
  const reminder = await findReminder(req);
  reminder.status = parseStatus(req.body?.status);
  await reminder.save();
  res.json(await reminder.populate(people));
}));

r.post('/:id/send', ah(async (req, res) => {
  const reminder = await findReminder(req);
  if (!remindersConfigured()) throw new HttpError(400, 'Slack is not set up for reminders yet');
  if (!(await sendReminderNow(reminder._id))) throw new HttpError(409, 'This reminder is completed or already being sent');
  res.json({ ok: true });
}));

r.delete('/:id', ah(async (req, res) => {
  const reminder = await findReminder(req);
  await reminder.deleteOne();
  res.json({ ok: true });
}));

export default r;
