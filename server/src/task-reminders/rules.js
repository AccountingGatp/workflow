import { HttpError } from '../middleware/auth.js';
import { dateValue } from '../daily-work/dates.js';
import { validTime } from '../daily-work/settings.js';
import { slackChannelIdPattern, slackPerson } from '../daily-work/slack.js';
import { reminderStatuses } from './model.js';

const statusLabel = { pending: 'Pending', in_progress: 'In progress', completed: 'Completed' };
// The scheduler runs every five minutes, so a later time could slip past midnight.
export const latestTime = '23:45';

const text = (value, label) => {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result || result.length > 200) throw new HttpError(400, `Enter ${label} of up to 200 characters`);
  return result;
};

export function parseReminder(body) {
  const value = body || {};
  if (!validTime(value.remindAt) || value.remindAt > latestTime) throw new HttpError(400, 'Enter a reminder time up to 11:45 PM');
  if (typeof value.assignee !== 'string' || !/^[a-f\d]{24}$/i.test(value.assignee)) throw new HttpError(400, 'Choose the responsible person');
  const channelId = typeof value.channelId === 'string' ? value.channelId.trim().toUpperCase() : value.channelId;
  if (channelId != null && channelId !== '' && (typeof channelId !== 'string' || !slackChannelIdPattern.test(channelId))) {
    throw new HttpError(400, 'Enter a valid Slack channel ID');
  }
  const channelName = typeof value.channelName === 'string' ? value.channelName.trim().replace(/^#/, '').trim() : '';
  if (channelName.length > 80) throw new HttpError(400, 'Enter a channel name of up to 80 characters');
  return {
    ...(value.channelId !== undefined && { channelId: channelId || null }),
    ...(value.channelName !== undefined && { channelName: channelId ? channelName || null : null }),
    client: text(value.client, 'a client or project'),
    task: text(value.task, 'a task'),
    assignee: value.assignee,
    dueDate: dateValue(value.dueDate),
    remindAt: value.remindAt,
    status: parseStatus(value.status ?? 'pending'),
  };
}

export function parseStatus(status) {
  if (!reminderStatuses.includes(status)) throw new HttpError(400, 'Choose a valid status');
  return status;
}

/** Due today: once at its time. Overdue: every day at its time. Completed or due later: never. */
export const dueFilter = (date, time) => ({
  status: { $ne: 'completed' }, dueDate: { $lte: date }, remindAt: { $lte: time }, lastRunOn: { $ne: date },
});

const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const longDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

function reminderText(row, date) {
  const late = Math.round((Date.parse(date) - Date.parse(row.dueDate)) / 86400000);
  return [
    `Client: ${escape(row.client)}`,
    `Task: *${escape(row.task)}*`,
    `Assigned to: ${row.assignee ? slackPerson(row.assignee.name, row.assignee.slackUserId) : 'Unknown'}`,
    `Due date: ${longDate.format(new Date(row.dueDate))}${late > 0 ? ` (${late} ${late === 1 ? 'day' : 'days'} overdue)` : ''}`,
    `Status: ${statusLabel[row.status]}`,
  ].join('\n');
}

/** Groups reminders into Slack messages; long lists continue in another message. */
export function reminderMessages(rows, date, limit = 3500) {
  const groups = [
    ['Overdue', rows.filter((row) => row.dueDate < date)],
    ['Due Today', rows.filter((row) => row.dueDate === date)],
    ['Upcoming', rows.filter((row) => row.dueDate > date)],
  ];
  const messages = [];
  let current = null;
  for (const [heading, items] of groups) {
    let headed = null;
    for (const row of items) {
      const body = reminderText(row, date);
      if (!current || current.text.length + body.length > limit) {
        current = { text: ':bell: *Daily Task Reminder*', ids: [] };
        messages.push(current);
      }
      if (headed !== current) current.text += `\n\n*${heading}*`;
      headed = current;
      current.text += `\n\n${body}`;
      current.ids.push(row._id);
    }
  }
  for (const message of messages) message.text += '\n\nPlease complete the task by its due date and update its status.';
  return messages;
}
