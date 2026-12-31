import { randomUUID } from 'node:crypto';
import { HttpError } from '../middleware/auth.js';
import { User } from '../models/index.js';
import { clock, dateValue } from './dates.js';
import { leaveOverlap } from './leave.js';

const settingsId = 'slack-auto-leave';
export const defaults = { enabled: false, channelId: 'CF2DET550', sourceId: '', time: '08:50' };
const channelPattern = /^[CG][A-Z0-9]{8,31}$/;
const sourcePattern = /^(?:A|B)[A-Z0-9]{5,31}$/;
const minute = t => Number(t.slice(0,2))*60 + Number(t.slice(3));
const normalize = s => String(s || '').normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ');
// Full names supplied in the company roster, matched by exact Workflow sign-in email.
// No fuzzy first-name matching: similar names can belong to different employees.
const rosterNames = {
  'anjali@gatpsolutions.com': 'Anjali Saluja',
  'jaini.s@gatpsolutions.com': 'Jaini Soni',
  'kanchan.j@gatpsolutions.com': 'Kanchan Jaingaria',
  'krupali.s@gatpsolutions.com': 'Krupali Shah',
  'lakshi.w@gatpsolutions.com': 'Lakshi Wadhwa',
  'mansi.j@gatpsolutions.com': 'Mansi Jain',
  'neha.kashyap@gatpsolutions.com': 'Neha Kashyap',
  'pargat.s@gatpsolutions.com': 'Pargat Singh',
  'pooja@gatpsolutions.com': 'Pooja Kasera',
  'priyanshi.m@gatpsolutions.com': 'Priyanshi Mandliya',
  'ridhi.j@gatpsolutions.com': 'Ridhi Jain',
  'sahil.sanjay@gatpsolutions.com': 'Sahil Sanjay Shingote',
  'sunil.p@gatpsolutions.com': 'Sunil Poojari',
  'simran.k@gatpsolutions.com': 'Simran Kaur',
  'avtar.s@gatpsolutions.com':'Avtar Singh', 'ridhdhi.b@gatpsolutions.com':'Ridhdhi Bhatt',
  'muskan.d@gatpsolutions.com':'Muskan Dureja', 'vijay.s@gatpsolutions.com':'Vijay Shelke',
  'sathya.p@gatpsolutions.com':'Sathya Priya', 'ayush.b@gatpsolutions.com':'Ayush Bhardwaj',
  'ankush@gatpsolutions.com':'Ankush Sorot', 'hitesh.g@gatpsolutions.com':'Hitesh Garg',
  'palak@gatpsolutions.com':'Palak Soni', 'pradyumn.mishra@gatpsolutions.com':'Pradyumn Mishra',
};
// Zoho Employee View export, cross-checked against active Workflow email accounts.
const rosterNumbers = {
  'avtar.s@gatpsolutions.com':'131', 'ridhdhi.b@gatpsolutions.com':'130', 'muskan.d@gatpsolutions.com':'128',
  'priyanshi.m@gatpsolutions.com':'123', 'neha.kashyap@gatpsolutions.com':'121', 'vijay.s@gatpsolutions.com':'118',
  'sahil.sanjay@gatpsolutions.com':'109', 'sathya.p@gatpsolutions.com':'93', 'ayush.b@gatpsolutions.com':'83',
  'pargat.s@gatpsolutions.com':'80', 'lakshi.w@gatpsolutions.com':'58', 'kanchan.j@gatpsolutions.com':'56',
  'jaini.s@gatpsolutions.com':'49', 'ankush@gatpsolutions.com':'32', 'pooja@gatpsolutions.com':'31',
  'hitesh.g@gatpsolutions.com':'07', 'palak@gatpsolutions.com':'06', 'sunil.p@gatpsolutions.com':'19',
  'simran.k@gatpsolutions.com':'13', 'mansi.j@gatpsolutions.com':'04', 'krupali.s@gatpsolutions.com':'18',
  'anjali@gatpsolutions.com':'11', 'ridhi.j@gatpsolutions.com':'08', 'pradyumn.mishra@gatpsolutions.com':'15',
};
const canonicalEmployeeNumber = value => String(value || '').replace(/^0+(?=\d)/,'');
const mappingFields = (person, override) => {
  const email = normalize(person.email);
  return {
    id: String(person._id),
    name: person.name,
    email: person.email,
    zohoName: override?.zohoName ?? rosterNames[email] ?? (/\s/.test(person.name.trim()) ? person.name : ''),
    employeeNumber: override?.employeeNumber ?? rosterNumbers[email] ?? '',
  };
};
export function buildNameMappings(people, overrides = []) {
  const byId = new Map(overrides.map(row => [row.id, row]));
  return people.map(person => mappingFields(person, byId.get(String(person._id)))).sort((a,b) => a.name.localeCompare(b.name));
}
export function validateNameMappings(value, people, previous = []) {
  if (!Array.isArray(value) || value.length > people.length) throw new HttpError(400, 'Select valid employee mappings.');
  const active = new Map(people.map(p => [String(p._id), p]));
  const updates = new Map();
  for (const row of value) {
    const { id, zohoName, employeeNumber } = row || {};
    if (!active.has(id) || updates.has(id) || typeof zohoName !== 'string' || zohoName.trim().length > 120 ||
      /[\r\n<>]/.test(zohoName) || typeof employeeNumber !== 'string' || !/^\d{0,12}$/.test(employeeNumber.trim())) {
      throw new HttpError(400, 'Enter a valid Zoho full name and optional numeric employee ID for each active employee.');
    }
    updates.set(id, { id, zohoName: zohoName.trim().replace(/\s+/g,' '), employeeNumber: employeeNumber.trim() });
  }
  const merged = [...new Map([...previous, ...updates.values()].map(row => [row.id, row])).values()];
  const names = new Map(), numbers = new Map();
  for (const row of buildNameMappings(people, merged)) {
    for (const name of new Set([normalize(row.name), normalize(row.zohoName)].filter(Boolean))) {
      if (names.has(name) && names.get(name) !== row.id) throw new HttpError(400, 'Duplicate employee name or alias: ' + name);
      names.set(name, row.id);
    }
    if (row.employeeNumber) {
      const key=canonicalEmployeeNumber(row.employeeNumber);
      if (numbers.has(key) && numbers.get(key) !== row.id) throw new HttpError(400, 'Duplicate Zoho employee ID: ' + row.employeeNumber);
      numbers.set(key, row.id);
    }
  }
  return merged;
}

export function parseLeaveLines(text, date) {
  const expected = date.split('-').reverse().join('-');
  const matches = [];
  const clean = String(text || '').replace(/\u00a0/g, ' ').replace(/\*/g, '');
  for (const line of clean.split(/\r?\n/)) {
    const match = line.trim().match(/^Hey Team!\s*just a quick reminder that\s+(.+?)\s+(\d+)\s+is on leave for the\s+today\s*\(\s*(\d{2}-\d{2}-\d{4})\s*\)\s*\.?$/i);
    if (match && match[3] === expected && match[1].length <= 120) {
      matches.push({ name: match[1].trim(), employeeNumber: match[2] });
      continue;
    }
    // Late Zoho application notices describe the leave date separately from the
    // submission date. Only apply the date covered by the actual leave period.
    const application = line.trim().match(/^Hey Team!\s*just a quick reminder that\s+(.+?)\s+(\d+)\s+submitted\s+(?:her|his|their)\s+leave application on\s+(\d{2}-\d{2}-\d{4})\s+for the period\s+(\d{2}-\d{2}-\d{4})(?:\s+(?:to|-)\s+(\d{2}-\d{2}-\d{4}))?\s*\.?$/i);
    if (!application || application[1].length > 120) continue;
    try {
      const iso = value => dateValue(value.split('-').reverse().join('-'));
      iso(application[3]);
      const from = iso(application[4]), through = iso(application[5] || application[4]);
      if (from <= date && date <= through) matches.push({ name: application[1].trim(), employeeNumber: application[2] });
    } catch { /* Invalid calendar dates are not leave notices. */ }
  }
  return matches;
}
export function sourceOf(message) {
  // Slack's server-supplied bot/app identity, never a display name or text claim.
  const id = message.app_id || message.bot_id || message.bot_profile?.id;
  return sourcePattern.test(id || '') ? id : '';
}
export function matchPerson(name, people, overrides = [], employeeNumber = '') {
  const n = normalize(name);
  const mention = n.match(/^<@([a-z0-9]+)>$/i);
  const mappings = new Map(buildNameMappings(people, overrides).map(row => [row.id, row]));
  const exact = people.filter(p => {
    const row = mappings.get(String(p._id));
    return mention ? String(p.slackUserId || '').toLowerCase() === mention[1] :
      n && (normalize(p.name) === n || normalize(row.zohoName) === n);
  });
  if (exact.length !== 1) return null;
  const person = exact[0], row = mappings.get(String(person._id));
  const key=canonicalEmployeeNumber(employeeNumber);
  if (key && row.employeeNumber && canonicalEmployeeNumber(row.employeeNumber) !== key) return null;
  if (key && [...mappings.values()].some(other => other.id !== row.id && canonicalEmployeeNumber(other.employeeNumber) === key)) return null;
  return person;
}
export function analyzeMessages(messages, date, people, sourceId = '', overrides = []) {
  const candidates = new Map(), matched = new Map(), unmatched = new Set();
  for (const message of messages) {
    const source = sourceOf(message);
    if (!source || !Number.isFinite(Number(message.ts)) || clock(new Date(Number(message.ts)*1000)).date !== date) continue;
    const lines = parseLeaveLines(message.text, date);
    if (!lines.length) continue;
    const candidate = candidates.get(source) || { id: source, name: message.bot_profile?.name || message.username || 'Slack automation', count: 0, names: [] };
    candidate.count += lines.length;
    candidate.names = [...new Set([...candidate.names, ...lines.map(l => l.name)])];
    candidates.set(source, candidate);
    if (!sourceId || source !== sourceId) continue;
    for (const { name, employeeNumber } of lines) {
      const person = matchPerson(name, people, overrides, employeeNumber);
      if (person) matched.set(String(person._id), { id: String(person._id), name: person.name });
      else unmatched.add(name);
    }
  }
  return { sources: [...candidates.values()], matched: [...matched.values()], unmatched: [...unmatched] };
}

export async function readLeaveMessages(channelId, date, now = new Date(), request = fetch) {
  const token = process.env.DAILY_WORK_SLACK_TOKEN;
  if (!token) throw new HttpError(503, 'Workflow Slack bot token is not configured');
  if (!channelPattern.test(channelId)) throw new HttpError(400, 'Enter a valid Slack channel ID');
  const oldest = String(Date.parse(date + 'T00:00:00+05:30') / 1000);
  const query = new URLSearchParams({ channel: channelId, oldest, latest: String(+now/1000), limit: '200', inclusive: 'true' });
  const messages = [], signal = AbortSignal.timeout(12000);
  for (let page = 0; page < 5; page++) {
    const response = await request('https://slack.com/api/conversations.history?' + query, { headers: { authorization: 'Bearer ' + token }, signal });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok || !Array.isArray(data.messages)) {
      const reason = { missing_scope: 'Add channels:history (or groups:history for a private channel) and reinstall the Slack app.', not_in_channel: 'Invite the Workflow bot into the configured Slack channel.', channel_not_found: 'Check the channel ID and bot membership.', invalid_auth: 'Check the existing Workflow Slack bot token.' }[data?.error];
      throw new HttpError(502, reason || (response.status === 429 ? 'Slack read rate limited; retry later.' : 'Slack history could not be read.'));
    }
    messages.push(...data.messages);
    const next = data.response_metadata?.next_cursor;
    if (!next && !data.has_more) return messages;
    if (!next || next === query.get('cursor')) break;
    query.set('cursor', next);
  }
  throw new HttpError(502, 'Too many Slack messages to safely complete the scan. No leave was changed.');
}
export async function getLeaveSettings(models) {
  return { ...defaults, ...(await models.AutoLeaveSetting.findById(settingsId).select('enabled channelId sourceId time -_id').lean()), time: defaults.time };
}
export function validateLeaveSettings(value) {
  const { enabled, channelId, sourceId, time } = value || {};
  if (typeof enabled !== 'boolean' || !channelPattern.test(channelId || '') || (sourceId && !sourcePattern.test(sourceId)) || (enabled && !sourcePattern.test(sourceId || '')) || !/^\d{2}:\d{2}$/.test(time || '') || Number(time.slice(3)) > 59 || minute(time) < 8*60+45 || minute(time) > 9*60+35 || minute(time)%5 !== 0) {
    throw new HttpError(400, 'Choose a channel, verified Zoho sender, and a time between 8:45 and 9:35 AM IST in 5-minute steps.');
  }
  return { enabled, channelId, sourceId: sourceId || '', time: defaults.time };
}
export async function saveLeaveSettings(models, value) {
  const settings = validateLeaveSettings(value);
  // Require an actual successful history read before enabling or changing the source.
  const previous = await getLeaveSettings(models);
  if (settings.enabled && (!previous.enabled || previous.sourceId !== settings.sourceId || previous.channelId !== settings.channelId)) {
    const preview = await previewLeave(models, settings);
    if (!preview.sources.some(s => s.id === settings.sourceId)) throw new HttpError(400, 'Preview a real Zoho leave message from today and select its sender before enabling.');
  }
  await models.AutoLeaveSetting.updateOne({ _id: settingsId }, { $set: settings }, { upsert: true });
  return leaveSettingsView(models);
}
const activePeople = () => User.find({ active: true, deletedAt: null }).select('name email +slackUserId').lean();
async function storedMappings(models) {
  const doc = await models.AutoLeaveSetting.findById(settingsId).select('nameMappings').lean();
  return doc?.nameMappings || [];
}
export async function saveLeaveNameMappings(models, value) {
  const [people, previous] = await Promise.all([activePeople(), storedMappings(models)]);
  const nameMappings = validateNameMappings(value, people, previous);
  await models.AutoLeaveSetting.updateOne({ _id: settingsId }, { $set: { nameMappings } }, { upsert: true });
  return { nameMappings: buildNameMappings(people, nameMappings) };
}
export async function previewLeave(models, settings, now = new Date()) {
  const { date } = clock(now);
  const [messages, people, mappings] = await Promise.all([readLeaveMessages(settings.channelId, date, now), activePeople(), storedMappings(models)]);
  return { date, ...analyzeMessages(messages, date, people, settings.sourceId, mappings) };
}
export async function leaveSettingsView(models, now = new Date()) {
  const { date } = clock(now);
  const [settings, today, lastSuccess, people, mappings] = await Promise.all([
    getLeaveSettings(models), models.AutoLeaveRun.findById(date).lean(),
    models.AutoLeaveRun.findOne({ lastSuccessAt: { $exists: true } }).sort({ lastSuccessAt: -1 }).select('lastSuccessAt').lean(),
    activePeople(), storedMappings(models),
  ]);
  return { settings, date, today, nameMappings: buildNameMappings(people, mappings), lastSuccessAt: lastSuccess?.lastSuccessAt, tokenConfigured: !!process.env.DAILY_WORK_SLACK_TOKEN };
}
// These are fixed IST slots; no catch-up or extra Slack scan outside them.
export function scheduledLeaveSlot(settings, time) {
  if (!settings.enabled || !settings.sourceId) return null;
  return ({ '08:50': 'first', '09:20': 'retry', '09:55': 'final' })[time] || null;
}
// Leave and the detection ledger are committed in the same database transaction.
export async function applyDetectedLeave(Leave, date, detected, previous = [], session) {
  const seen = new Set(previous.map(p => p.id));
  for (const person of detected) {
    if (seen.has(person.id)) continue; // Respect HR/Super Admin removing leave after a previous scan.
    const existing = await Leave.exists({ memberId: person.id, ...leaveOverlap(date, date) }).session(session);
    if (!existing) await Leave.updateOne({ _id: person.id + ':' + date }, { $setOnInsert: { memberId: person.id, date, period: false, source: 'slack-zoho' } }, { upsert: true, session });
    seen.add(person.id);
  }
  return [...new Map([...previous, ...detected].map(p => [p.id, p])).values()];
}
export async function syncLeave(models, settings, now = new Date(), slot = 'manual') {
  if (!settings.enabled || !settings.sourceId) throw new HttpError(400, 'Enable automatic leave detection with a verified Zoho sender first');
  const { date } = clock(now), runId = randomUUID();
  const filter = { _id: date, $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] };
  if (slot !== 'manual') filter.slots = { $ne: slot };
  const update = { $set: { runId, leaseUntil: new Date(+now + 120000), lastAttemptAt: now, state: 'running' }, ...(slot !== 'manual' ? { $addToSet: { slots: slot } } : {}) };
  try { await models.AutoLeaveRun.findOneAndUpdate(filter, update, { upsert: true, new: true, setDefaultsOnInsert: false }); }
  catch (error) { if (error.code === 11000) return leaveSettingsView(models, now); throw error; }
  try {
    const preview = await previewLeave(models, settings, now);
    if (clock().date !== date) throw new Error('IST date changed during the scan; retry on the current date.');
    await models.Leave.db.transaction(async session => {
      const run = await models.AutoLeaveRun.findOne({ _id: date, runId }).session(session).lean();
      if (!run) throw new Error('Leave scan lease expired');
      const matched = await applyDetectedLeave(models.Leave, date, preview.matched, run.matched, session);
      await models.AutoLeaveRun.updateOne({ _id: date, runId }, { $set: { state: 'success', lastSuccessAt: new Date(), matched, unmatched: preview.unmatched, error: '' }, $unset: { leaseUntil: 1, runId: 1 } }, { session });
    });
  } catch (error) {
    await models.AutoLeaveRun.updateOne({ _id: date, runId }, { $set: { state: 'failed', error: error instanceof HttpError ? error.message : 'Leave scan could not complete. Check server logs and retry.' }, $unset: { leaseUntil: 1, runId: 1 } });
    console.error('Automatic leave sync failed:', error.message);
  }
  return leaveSettingsView(models, now);
}
export async function runAutomaticLeave(models, now) {
  const settings = await getLeaveSettings(models);
  const slot = scheduledLeaveSlot(settings, clock(now).time);
  if (slot) await syncLeave(models, settings, now, slot);
}

