import { HttpError } from '../middleware/auth.js';
import { dateValue } from '../daily-work/dates.js';
import { validTime } from '../daily-work/settings.js';
import { slackChannelIdPattern, slackPerson } from '../daily-work/slack.js';
import { reminderStatuses } from './model.js';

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

const escape = (value) => String(value).replace(/\s+/g, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const longDate = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

export function reminderEditText(before, after, editor) {
  const formatDate = (date) => longDate.format(new Date(date));
  return [
    ':pencil2: *Task Reminder Updated*',
    `${escape(after.client)} - *${escape(after.task)}*`,
    ...(before.dueDate !== after.dueDate ? [`Due date: ${formatDate(before.dueDate)} → ${formatDate(after.dueDate)}`] : []),
    ...(before.remindAt !== after.remindAt ? [`Reminder time: ${before.remindAt} → ${after.remindAt} IST`] : []),
    ...(before.assigneeId !== String(after.assignee?._id)
      ? [`Assigned to: ${escape(before.assigneeName || 'Unknown')} → ${escape(after.assignee?.name || 'Unknown')}`] : []),
    `Updated by ${escape(editor)}`,
  ].join('\n');
}

function reminderText(row, date) {
  const late = Math.round((Date.parse(date) - Date.parse(row.dueDate)) / 86400000);
  return [
    `${row.assignee ? slackPerson(row.assignee.name, row.assignee.slackUserId) : 'Unknown'}: ${escape(row.client)} - *${escape(row.task)}*`,
    `Due: ${longDate.format(new Date(row.dueDate))}${late > 0 ? ` (${late} ${late === 1 ? 'day' : 'days'} overdue)` : ''}`,
  ].join('\n');
}

/** Groups reminders into Slack messages; long lists continue in another message. */
export function reminderMessages(rows, date, limit = 3500) {
  const groups = [
    ['', rows.filter((row) => row.dueDate === date)],
    ['Overdue', rows.filter((row) => row.dueDate < date)],
    ['Upcoming', rows.filter((row) => row.dueDate > date)],
  ];
  const title = ':bell: *Task Reminder*';
  const footer = '\n\nPlease complete the task by its due date and update its status in Workflow.';
  const messages = [];
  let current;
  for (const [heading, items] of groups) {
    const section = heading ? `\n\n*${heading}*` : '';
    let needsHeading = true;
    for (const row of items) {
      const body = `\n\n${reminderText(row, date)}`;
      if (!current || current.text.length + (needsHeading ? section.length : 0) + body.length + footer.length > limit) {
        current = { text: title, ids: [] };
        messages.push(current);
        needsHeading = true;
      }
      if (needsHeading) current.text += section;
      needsHeading = false;
      current.text += body;
      current.ids.push(row._id);
    }
  }
  for (const message of messages) message.text += footer;
  return messages;
}
