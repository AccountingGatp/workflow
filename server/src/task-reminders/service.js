import { HttpError } from '../middleware/auth.js';
import { Client, User } from '../models/index.js';
import { clock } from '../daily-work/dates.js';
import { listSlackChannels, postSlack } from '../daily-work/slack.js';
import { isSuper, visibleClientIds } from '../services/access.js';
import { reminderDestination, remindersConfigured, sendReminderNow } from './jobs.js';
import { TaskReminder } from './model.js';
import { parseReminder, parseStatus, reminderEditText } from './rules.js';

export const reminderRoles = ['super_admin', 'manager', 'admin'];
const people = [{ path: 'assignee', select: 'name' }, { path: 'createdBy', select: 'name' }];

function scope(user) {
  if (!reminderRoles.includes(user.role)) throw new HttpError(403, 'You do not have permission for this');
  return isSuper(user) ? {} : { $or: [{ createdBy: user._id }, { assignee: user._id }] };
}

// Reminders stored before the two-status workflow are still open.
const currentStatus = (status) => status === 'in_progress' ? 'pending' : status;
const serialize = (row) => ({ ...row, status: currentStatus(row.status) });

async function findReminder(user, id) {
  const reminder = await TaskReminder.findOne({ _id: id, ...scope(user) });
  if (!reminder) throw new HttpError(404, 'Reminder not found');
  return reminder;
}

async function checkAssignee(id) {
  if (!(await User.exists({ _id: id, active: true, deletedAt: null }))) throw new HttpError(400, 'Choose an active person');
}

export async function listReminders(user, { status, assignee, page = 1, pageSize } = {}) {
  const filter = { ...scope(user), ...(assignee && { assignee }) };
  if (status) filter.status = parseStatus(status) === 'pending' ? { $in: ['pending', 'in_progress'] } : 'completed';
  const query = TaskReminder.find(filter).sort({ dueDate: 1, remindAt: 1, _id: 1 }).populate(people).lean();
  if (pageSize) query.skip((page - 1) * pageSize).limit(pageSize);
  const [rows, total] = await Promise.all([query, pageSize ? TaskReminder.countDocuments(filter) : null]);
  return { today: clock().date, slackConfigured: remindersConfigured(), reminders: rows.map(serialize),
    ...(pageSize && { total, page, pageSize }) };
}

export async function getReminder(user, id) {
  const reminder = await findReminder(user, id);
  await reminder.populate(people);
  return serialize(reminder.toObject());
}

export async function reminderOptions(user) {
  scope(user);
  const visible = await visibleClientIds(user);
  const [users, clients] = await Promise.all([
    User.find({ active: true, deletedAt: null }).select('name +slackUserId').sort('name').lean(),
    Client.find({ status: { $ne: 'inactive' }, ...(visible && { _id: { $in: visible } }) }).select('name').sort('name').lean(),
  ]);
  return { people: users.map(({ _id, name, slackUserId }) => ({ _id, name, slack: !!slackUserId })), clients: clients.map(({ name }) => name) };
}

export function reminderChannels(user) {
  scope(user);
  return listSlackChannels({ includePrivate: isSuper(user) });
}

export async function createReminder(user, body) {
  scope(user);
  const values = parseReminder(body);
  await checkAssignee(values.assignee);
  const reminder = await TaskReminder.create({ ...values, createdBy: user._id });
  return reminder.populate(people);
}

export async function updateReminder(user, id, body, { partial = false } = {}) {
  const reminder = await findReminder(user, id);
  if (partial && !Object.keys(body).length) throw new HttpError(400, 'Provide at least one field to update');
  const values = parseReminder(partial ? {
    client: reminder.client, task: reminder.task, assignee: String(reminder.assignee),
    dueDate: reminder.dueDate, remindAt: reminder.remindAt, status: currentStatus(reminder.status),
    ...('channelName' in body && !('channelId' in body) && { channelId: reminder.channelId }),
    ...body,
  } : body);
  if ('channelId' in values && values.channelId !== reminder.channelId && !('channelName' in values)) values.channelName = null;
  const before = { dueDate: reminder.dueDate, remindAt: reminder.remindAt, assigneeId: String(reminder.assignee) };
  const reassigned = before.assigneeId !== values.assignee;
  if (reassigned) await checkAssignee(values.assignee);
  const moved = before.dueDate !== values.dueDate || before.remindAt !== values.remindAt;
  // Moving a reminder to later today lets it send again at the new time.
  if (moved && values.remindAt > clock().time) values.lastRunOn = null;
  reminder.set(values);
  await reminder.save();
  await reminder.populate(people);
  if (!moved && !reassigned) return { reminder };

  const channel = reminderDestination(reminder);
  if (!remindersConfigured(channel)) return { reminder, slackNotification: 'unconfigured' };
  try {
    if (reassigned) {
      const previousAssignee = await User.findById(before.assigneeId).select('name').lean();
      before.assigneeName = previousAssignee?.name;
    }
    await postSlack(reminderEditText(before, reminder, user.name), { channel, userError: true });
    return { reminder, slackNotification: 'sent' };
  } catch (error) {
    console.error('Task reminder edit notification:', error.message);
    return { reminder, slackNotification: error.definite ? 'failed' : 'uncertain' };
  }
}

export async function setReminderStatus(user, id, status) {
  const reminder = await findReminder(user, id);
  reminder.status = parseStatus(status);
  await reminder.save();
  return reminder.populate(people);
}

export async function sendReminder(user, id) {
  const reminder = await findReminder(user, id);
  if (!remindersConfigured()) throw new HttpError(400, 'Slack is not set up for reminders yet');
  if (!(await sendReminderNow(reminder._id))) throw new HttpError(409, 'This reminder is completed or already being sent');
  return { ok: true };
}

export async function deleteReminder(user, id) {
  const reminder = await findReminder(user, id);
  await reminder.deleteOne();
  return { ok: true };
}
