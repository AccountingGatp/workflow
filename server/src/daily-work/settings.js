import { HttpError } from '../middleware/auth.js';
import { clock } from './dates.js';
import { User, slackUserIdPattern } from '../models/index.js';
import { leaveOverlap } from './leave.js';
import { isHoliday } from './holidays.js';

export const validTime = (time) => typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
export const statusScheduleRevision = 1;

export const defaultStatusReminder = {
  _id: 'status-reminder',
  name: 'Task status reminder',
  time: '18:00',
  enabled: true,
  message: 'Team, please update the work status of your tasks on Workflow.',
};

export function parseStatusReminder(value) {
  const { enabled, time } = value;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const message = typeof value.message === 'string' ? value.message.trim() : '';
  if (!name || name.length > 80) throw new HttpError(400, 'Enter a reminder name of up to 80 characters');
  if (!validTime(time)) throw new HttpError(400, 'Enter a valid reminder time');
  if (!message || message.length > 1000) throw new HttpError(400, 'Enter a Slack message of up to 1,000 characters');
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'Choose whether to enable the reminder');
  return { name, time, enabled, message };
}

export async function statusReminders(models) {
  const records = await models.StatusReminder.find({ $or: [{ deletedAt: null }, { _id: defaultStatusReminder._id }] })
    .select('name time enabled message deletedAt scheduleRevision').lean();
  const reminders = records.filter(({ deletedAt }) => !deletedAt).map(({ scheduleRevision, ...reminder }) =>
    reminder._id === defaultStatusReminder._id && scheduleRevision !== statusScheduleRevision
      ? { ...reminder, time: defaultStatusReminder.time } : reminder);
  if (!records.some(({ _id }) => _id === defaultStatusReminder._id)) reminders.push(defaultStatusReminder);
  return reminders.sort((a, b) => a.time.localeCompare(b.time) || a.name.localeCompare(b.name));
}

export async function statusRemindersWithDelivery(models) {
  const reminders = await statusReminders(models);
  const { date } = clock();
  const keys = reminders.map(({ _id }) => `${_id}:${date}`);
  const runs = await models.Report.find({ _id: { $in: keys } }).select('state startedAt').lean();
  const byKey = new Map(runs.map(({ _id, state, startedAt }) => [_id, { state, startedAt }]));
  return reminders.map((reminder) => ({ ...reminder, delivery: byKey.get(`${reminder._id}:${date}`) || null }));
}

export function parseDailyReport(value) {
  const { enabled, shiftStart, reminderAt } = value || {};
  if (typeof enabled !== 'boolean' || !validTime(shiftStart) || !validTime(reminderAt)) {
    throw new HttpError(400, 'Enter a shift start and submission reminder time');
  }
  if (enabled && reminderAt < shiftStart) throw new HttpError(400, 'Choose a reminder time at or after the shift starts');
  return { enabled, shiftStart, reminderAt };
}

export function dailyReportSettings(settings, legacy) {
  if (settings) return settings;
  const late = legacy?.shift === 'afternoon';
  return { enabled: !!legacy?.enrolled, shiftStart: late ? '15:00' : '09:00', reminderAt: late ? '15:30' : '10:00' };
}


export const shortfallDefaults = {
  enabled: true, minimumHours: 8.5, recipientId: null, excludeLeave: true, excludeManagement: true,
};
const shortfallKey = 'daily-work-shortfall';
const defaultRecipientEmail = 'hitesh.g@gatpsolutions.com';
const activePerson = { active: true, deletedAt: null };

export async function shortfallSettings(models) {
  const saved = await models.ShortfallSetting.findById(shortfallKey).lean();
  const settings = { ...shortfallDefaults, ...saved };
  return Object.fromEntries(Object.keys(shortfallDefaults).map(key => [key, settings[key]]));
}

export async function shortfallSettingsView(models) {
  const settings = await shortfallSettings(models);
  const users = await User.find(activePerson).select('name email +slackUserId').sort('name').lean();
  const people = users.map(p => ({
    id: String(p._id), name: p.name, email: p.email, hasSlackId: slackUserIdPattern.test(p.slackUserId || ''),
  }));
  const recipient = settings.recipientId
    ? people.find(p => p.id === settings.recipientId)
    : people.find(p => p.email === defaultRecipientEmail);
  return { settings: { ...settings, recipientId: settings.recipientId || recipient?.id || null }, people, recipientReady: !!recipient?.hasSlackId };
}

export function parseShortfallSettings(value) {
  const { enabled, minimumHours, recipientId, excludeLeave, excludeManagement } = value || {};
  if ([enabled, excludeLeave, excludeManagement].some(v => typeof v !== 'boolean') ||
    typeof minimumHours !== 'number' || !Number.isFinite(minimumHours) || minimumHours <= 0 || minimumHours > 24 ||
    Math.abs(minimumHours * 100 - Math.round(minimumHours * 100)) > 1e-8 ||
    (recipientId != null && (typeof recipientId !== 'string' || !/^[a-f0-9]{24}$/i.test(recipientId)))) {
    throw new HttpError(400, 'Enter a minimum between 0.01 and 24 hours and select valid notification settings');
  }
  return { enabled, minimumHours, recipientId: recipientId || null, excludeLeave, excludeManagement };
}

export async function saveShortfallSettings(models, value) {
  const settings = parseShortfallSettings(value);
  const recipient = await User.findOne({ ...activePerson, ...(settings.recipientId ? { _id: settings.recipientId } : { email: defaultRecipientEmail }) }).select('+slackUserId').lean();
  if (settings.enabled && !slackUserIdPattern.test(recipient?.slackUserId || '')) {
    throw new HttpError(400, 'Choose an active person with a Slack member ID saved in People');
  }
  await models.ShortfallSetting.updateOne({ _id: shortfallKey }, { $set: settings }, { upsert: true, runValidators: true });
  return shortfallSettingsView(models);
}

export function shortfallNotice(submission, settings, member, recipient, onLeave = false) {
  if (!settings.enabled || !member || !submission.entries.length ||
    (settings.excludeManagement && ['super_admin', 'manager'].includes(member.role)) ||
    (settings.excludeLeave && onLeave) ||
    !slackUserIdPattern.test(recipient?.slackUserId || '')) return '';
  const total = submission.entries.reduce((sum, entry) => sum + Math.round(entry.hours * 100), 0);
  const minimum = Math.round(settings.minimumHours * 100);
  if (total >= minimum) return '';
  return `:warning: *Daily work shortfall: ${(minimum - total) / 100}h*\n<@${recipient.slackUserId}> — Total submitted hours: ${total / 100}h / ${minimum / 100}h.`;
}

// An optional notification must never prevent the normal Daily Work Slack delivery.
export async function loadShortfallNotice(models, submission, member) {
  try {
    if (!models.ShortfallSetting) return '';
    const settings = await shortfallSettings(models);
    if (!settings.enabled || !member || !submission.entries.length ||
      (settings.excludeManagement && ['super_admin','manager'].includes(member.role))) return '';
    const total = submission.entries.reduce((sum, entry) => sum + Math.round(entry.hours * 100), 0);
    if (total >= Math.round(settings.minimumHours * 100) || (submission.date && await isHoliday(models, submission.date))) return '';
    const [recipient, onLeave] = await Promise.all([
      User.findOne({ ...activePerson, ...(settings.recipientId ? { _id: settings.recipientId } : { email: defaultRecipientEmail }) }).select('+slackUserId').lean(),
      settings.excludeLeave ? models.Leave.exists({ memberId: submission.memberId, ...leaveOverlap(submission.date, submission.date) }) : false,
    ]);
    return shortfallNotice(submission, settings, member, recipient, !!onLeave);
  } catch (error) {
    console.error('Daily Work shortfall notification:', error.message);
    return '';
  }
}
