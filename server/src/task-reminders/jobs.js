import { clock } from '../daily-work/dates.js';
import { postSlack } from '../daily-work/slack.js';
import { TaskReminder } from './model.js';
import { dueFilter, reminderMessages } from './rules.js';

const channel = () => process.env.TASK_REMINDER_SLACK_CHANNEL || process.env.DAILY_WORK_SLACK_CHANNEL;
export const reminderDestination = (reminder) => reminder.channelId || channel();
export const remindersConfigured = (destination = channel()) => !!(process.env.DAILY_WORK_SLACK_TOKEN && destination);

/** Marks each reminder before posting, so two overlapping runs cannot both send it. */
async function claim(filters, date, now) {
  const claimed = [];
  for (const filter of filters) {
    const before = await TaskReminder.findOneAndUpdate(filter,
      { $set: { lastRunOn: date, delivery: 'sending', deliveryAt: now } }, { returnDocument: 'before' })
      .populate('assignee', 'name +slackUserId').lean();
    if (before) claimed.push(before);
  }
  return claimed;
}

async function deliverChannel(rows, date, destination) {
  const previous = new Map(rows.map((row) => [String(row._id), row.lastRunOn ?? null]));
  let failure = null;
  for (const { text, ids } of reminderMessages(rows, date)) {
    try {
      await postSlack(text, { channel: destination, userError: true });
      await TaskReminder.updateMany({ _id: { $in: ids } }, { $set: { delivery: 'sent' } });
    } catch (error) {
      failure = error;
      console.error('Task reminders:', error.message);
      // Slack said no: allow another try. No clear answer: do not risk a duplicate today.
      if (error.definite) {
        for (const id of ids) await TaskReminder.updateOne({ _id: id }, { $set: { delivery: 'failed', lastRunOn: previous.get(String(id)) } });
      } else await TaskReminder.updateMany({ _id: { $in: ids } }, { $set: { delivery: 'uncertain' } });
    }
  }
  return failure;
}

async function deliver(rows, date) {
  const groups = new Map();
  for (const row of rows) {
    const destination = reminderDestination(row);
    if (!groups.has(destination)) groups.set(destination, []);
    groups.get(destination).push(row);
  }
  let failure;
  for (const [destination, group] of groups) {
    const error = await deliverChannel(group, date, destination);
    failure ||= error;
  }
  return failure;
}

export async function runTaskReminders(now = new Date()) {
  if (!remindersConfigured()) return 0;
  const { date, time } = clock(now);
  const due = dueFilter(date, time);
  const rows = await TaskReminder.find(due).select('_id').sort('dueDate').lean();
  const claimed = await claim(rows.map(({ _id }) => ({ _id, ...due })), date, now);
  await deliver(claimed, date);
  return claimed.length;
}

/** Sends one reminder immediately. It counts as that day's reminder. Returns false if it cannot be sent now. */
export async function sendReminderNow(id, now = new Date()) {
  const { date } = clock(now);
  const claimed = await claim([{
    _id: id, status: { $ne: 'completed' },
    $or: [{ delivery: { $ne: 'sending' } }, { deliveryAt: { $lt: new Date(+now - 60000) } }],
  }], date, now);
  if (!claimed.length) return false;
  const failure = await deliver(claimed, date);
  if (failure) throw failure;
  return true;
}
