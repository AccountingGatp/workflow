import { createHash } from 'node:crypto';
import { HttpError } from '../middleware/auth.js';
import { slackUserIdPattern, User } from '../models/index.js';
import { loadEntryAutomation, entryAutomationCode } from '../services/task-automation.js';
import { loadShortfallNotice } from './settings.js';
import { superAdminIds } from '../services/access.js';

export const slackChannelIdPattern = /^[CG][A-Z0-9]{8,31}$/;

export async function listSlackChannels({ includePrivate = false } = {}) {
  const token = process.env.DAILY_WORK_SLACK_TOKEN;
  if (!token) return { channels: [] };
  const channels = new Map();
  const signal = AbortSignal.timeout(8500);
  const query = new URLSearchParams({ types: includePrivate ? 'public_channel,private_channel' : 'public_channel', exclude_archived: 'true', limit: '200' });
  while (true) {
    const response = await fetch(`https://slack.com/api/users.conversations?${query}`, {
      headers: { authorization: `Bearer ${token}` }, signal,
    }).catch(() => null);
    const data = await response?.json().catch(() => null);
    if (!response?.ok || !data?.ok || !Array.isArray(data.channels)) {
      return { channels: [...channels.values()], unavailable: true };
    }
    for (const { id, name, is_archived, is_im, is_mpim } of data.channels) {
      if (typeof id === 'string' && slackChannelIdPattern.test(id) && typeof name === 'string' && !is_archived && !is_im && !is_mpim) {
        channels.set(id, { id, name });
      }
    }
    const cursor = data.response_metadata?.next_cursor;
    if (!cursor || cursor === query.get('cursor')) break;
    query.set('cursor', cursor);
  }
  return { channels: [...channels.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}

export const slackConfigured = () => !!(process.env.DAILY_WORK_SLACK_TOKEN && process.env.DAILY_WORK_SLACK_CHANNEL);
export const slackConfirmed = ({ delivery, slackTs }) => delivery === 'sent' && Boolean(slackTs);
export function firstSlackDelivery({ firstSlackSentAt, slackTs }) {
  if (firstSlackSentAt) return firstSlackSentAt;
  const seconds = Number(slackTs);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
}

const escape = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export const statusReminderText = ({ message }) => escape(message);

export function submissionText({ memberName, date, entries }, heading = 'Daily project update', automation) {
  return [
    `*${heading}* · ${escape(memberName)} · ${date}`,
    ...entries.map((entry) => `• ${escape(entry.projectName)} — ${escape(entry.title)} · ${entry.hours} h · ${entry.priority} priority · ${entry.status}${automationSuffix(entry, automation)}`),
    entries.length ? `Total: ${entries.reduce((sum, row) => sum + row.hours, 0).toFixed(2)} h` : 'All tasks removed for this day.',
  ].join('\n');
}

const calendarDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const priority = { low: 'Low', normal: 'Medium', high: 'High' };
const showHours = (value) => Number(value.toFixed(2));
const hoursLabel = (value) => `${value} ${value === 1 ? 'hour' : 'hours'}`;

function workDate(date) {
  const parts = Object.fromEntries(calendarDate.formatToParts(new Date(`${date}T00:00:00Z`)).map(({ type, value }) => [type, value]));
  const day = Number(parts.day);
  const suffix = day >= 11 && day <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[day % 10] || 'th';
  return `${parts.weekday}, ${parts.month} ${day}${suffix}, ${parts.year}`;
}

export const slackPerson = (name, id) =>
  id && slackUserIdPattern.test(id) ? `<@${id}>` : escape(name);

const automationSuffix = (entry, context) => {
  const code = entryAutomationCode(entry, context);
  return code ? ` - ${code}` : '';
};

export function dailySubmissionText({ memberName, date, entries }, slackUserId, report = false, automation) {
  const projects = new Map();
  for (const entry of entries) {
    const key = entry.projectId || entry.projectName;
    if (!projects.has(key)) projects.set(key, { name: entry.projectName, entries: [], hours: 0 });
    const group = projects.get(key);
    group.entries.push(entry);
    group.hours += entry.hours;
  }
  const lines = [
    report ? `Employee: ${slackPerson(memberName, slackUserId)}` :
      `${slackUserId && slackUserIdPattern.test(slackUserId) ? `<@${slackUserId}> ` : ''}Employee: ${escape(memberName)}`,
    ...(!report ? [`Date: ${workDate(date)}`] : []),
    `:bar_chart: Summary: ${projects.size} ${projects.size === 1 ? 'project' : 'projects'}, ${hoursLabel(showHours(entries.reduce((sum, entry) => sum + entry.hours, 0)))} total`,
  ];
  if (!projects.size) return [...lines, 'All tasks removed for this day.'].join('\n');
  lines.push('Projects:');
  for (const [index, project] of [...projects.values()].entries()) {
    lines.push(`${index + 1}. ${escape(project.name)} - ${hoursLabel(showHours(project.hours))}`);
    for (const [taskIndex, entry] of project.entries.entries()) {
      lines.push(`   Task ${taskIndex + 1}: ${escape(entry.title)} (${showHours(entry.hours)}h) - Priority: ${priority[entry.priority] || 'Medium'}${automationSuffix(entry, automation)}`);
      if (entry.assignedByName && !report) lines.push(`      Assigned by: ${escape(entry.assignedByName)}`);
      if (entry.note && !report) lines.push(`      Note: ${escape(entry.note)}`);
      if (entry.incompleteReason && entry.status !== 'complete') lines.push(`      ${report ? 'Reason' : 'Incomplete'}: ${escape(entry.incompleteReason)}`);
    }
  }
  return lines.join('\n');
}

export async function postSlack(text, { channel = process.env.DAILY_WORK_SLACK_CHANNEL, thread, userError = false } = {}) {
  if (text.length > 39000) throw new HttpError(400, 'Slack report is too long. Choose a narrower filter.');
  const response = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.DAILY_WORK_SLACK_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ channel, text, ...(thread && { thread_ts: thread, reply_broadcast: false }), unfurl_links: false, unfurl_media: false }),
    signal: AbortSignal.timeout(8500),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok || !data.ts) {
    const error = new HttpError(502, userError ? 'Slack could not confirm the post' : 'Slack delivery failed');
    error.definite = response.status === 429 || (response.ok && data?.ok === false && data.error !== 'internal_error');
    error.retrySeconds = Math.max(60, Number(response.headers.get('retry-after')) || 0);
    throw error;
  }
  return data;
}

export async function deliverSubmission(models, id) {
  const {Submission}=models;
  if (!slackConfigured()) return Submission.findById(id);
  const now = new Date();
  const sending = await Submission.findOneAndUpdate({
    _id: id, delivery: { $in: ['pending', 'failed'] }, deliveryAfter: { $lte: now },
  }, { $set: { delivery: 'sending', deliveryAt: now }, $inc: { __v: 1 } }, { returnDocument: 'after' });
  if (!sending) return Submission.findById(id);
  const filter = { _id: id, __v: sending.__v, delivery: 'sending' };
  let result;
  try {
    const member = await User.findById(sending.memberId).select('+slackUserId role').lean();
    const notice = await loadShortfallNotice(models, sending, member);
    const automation = await loadEntryAutomation([sending]);
    result = await postSlack([dailySubmissionText(sending, sending.slackTs ? undefined : member?.slackUserId, false, automation), notice].filter(Boolean).join('\n\n'), {
      channel: sending.slackChannel, thread: sending.slackTs,
    });
  } catch (error) {
    return Submission.findOneAndUpdate(filter, { $set: {
      delivery: error.definite ? 'failed' : 'uncertain',
      deliveryAfter: new Date(+now + (error.retrySeconds || 60) * 1000),
    } }, { returnDocument: 'after' });
  }
  const confirmed = await Submission.findOneAndUpdate(filter, { $set: {
    delivery: 'sent', distributionSlackPending: true,
    firstSlackSentAt: firstSlackDelivery(sending) || new Date(),
    slackChannel: sending.slackChannel || result.channel || process.env.DAILY_WORK_SLACK_CHANNEL,
    slackTs: sending.slackTs || result.ts,
  } }, { returnDocument: 'after' });
  if(confirmed && models.DistributionSlack) {
    try { await queueDistributionSlack(models, confirmed._id); await sendDistributionSlack(models, confirmed._id, 2); }
    catch(error) { console.error('Project Slack queue:',error.message); }
  }
  return confirmed;
}

// Route only entries linked to a manager assignment, never the entire Team Meet report.
// A channel can receive multiple entries but receives no other project's tasks unless explicitly routed there.
// Existing records lack a role snapshot; use their verified assigner's current role.
export const isSuperAdminAssignment = (plan, superIds = new Set()) =>
  plan.assignedByRole === 'super_admin' || (!plan.assignedByRole && superIds.has(String(plan.assignedBy)));
export const suppressProjectChannel = (plan, channelId, mainChannel, superIds) =>
  isSuperAdminAssignment(plan, superIds) && channelId !== mainChannel;
export async function assignmentSuperIds() {
  return new Set((await superAdminIds()).map(String));
}
export function groupDistributionEntries(entries, plans, mainChannel, superIds = new Set()) {
  const byId = new Map(plans.map(p=>[p._id,p]));
  const groups=new Map();
  for(const entry of entries) {
    const plan=byId.get(entry.planId);
    if(!plan || isSuperAdminAssignment(plan,superIds) || plan.supersededAt || plan.projectId!==entry.projectId || plan.workItemId!==entry.workItemId ||
      !slackChannelIdPattern.test(plan.channelId||'') || plan.channelId===mainChannel) continue;
    if(!groups.has(plan.channelId)) groups.set(plan.channelId,{channelId:plan.channelId,channelName:plan.channelName,entries:[],planIds:[]});
    const group=groups.get(plan.channelId);group.entries.push(entry);group.planIds.push(plan._id);
  }
  return [...groups.values()];
}
const digest = text=>createHash('sha256').update(text).digest('hex');
async function queueDistributionSlack(models,id) {
  const submission=await models.Submission.findOne({_id:id,delivery:'sent',distributionSlackPending:true}).lean();
  if(!submission)return;
  const ids=submission.entries.map(e=>e.planId).filter(Boolean);
  const plans=await models.PlannedWork.find({_id:{$in:ids},memberId:submission.memberId,supersededAt:{$exists:false}}).lean();
  const superIds=plans.length?await assignmentSuperIds():new Set();
  const groups=groupDistributionEntries(submission.entries,plans,submission.slackChannel||process.env.DAILY_WORK_SLACK_CHANNEL,superIds);
  const member=groups.length?await User.findById(submission.memberId).select('+slackUserId').lean():null;
  const automation=groups.length?await loadEntryAutomation([submission]):null;
  const notice=groups.length?await loadShortfallNotice(models,submission,member):'';
  // Serialize writes with Daily Work saves; flag stays set if a group is actively being sent.
  await models.Submission.db.transaction(async session=>{
    const locked=await models.Submission.findOneAndUpdate({_id:id,__v:submission.__v,delivery:'sent',distributionSlackPending:true},{$set:{distributionSlackPending:false}},{session});
    if(!locked)return;
    if(await models.DistributionSlack.exists({submissionId:id,state:'sending'}).session(session)) {
      await models.Submission.updateOne({_id:id},{$set:{distributionSlackPending:true}},{session});return;
    }
    await models.DistributionSlack.updateMany({submissionId:id,channelId:{$nin:groups.map(g=>g.channelId)},state:{$in:['pending','failed']}},{$set:{state:'skipped'}},{session});
    for(const group of groups) {
      const text=[dailySubmissionText({...submission,entries:group.entries},member?.slackUserId,false,automation),notice].filter(Boolean).join('\n\n');
      const key=digest(id+':'+group.channelId),hash=digest(text);
      const previous=await models.DistributionSlack.findById(key).session(session).lean();
      if(previous?.state==='uncertain' || (previous?.hash===hash && previous.state!=='skipped'))continue;
      await models.DistributionSlack.updateOne({_id:key},{$set:{submissionId:id,channelId:group.channelId,channelName:group.channelName,planIds:group.planIds,text,hash,state:'pending',deliveryAfter:new Date()}},{upsert:true,session});
    }
  });
}
async function sendDistributionSlack(models,submissionId,limit=4) {
  const candidates=await models.DistributionSlack.find({...submissionId&&{submissionId},state:{$in:['pending','failed']},deliveryAfter:{$lte:new Date()}}).sort('deliveryAfter').limit(limit).lean();
  for(const candidate of candidates) {
    const row=await models.DistributionSlack.findOneAndUpdate({_id:candidate._id,hash:candidate.hash,state:{$in:['pending','failed']}},{$set:{state:'sending',deliveryAt:new Date()}},{returnDocument:'after'}).lean();
    if(!row)continue;
    const filter={_id:row._id,state:'sending',hash:row.hash};
    try {
      // A manager may have removed or changed the channel since this post was queued.
      const currentPlans=await models.PlannedWork.find({_id:{$in:row.planIds},channelId:row.channelId,supersededAt:{$exists:false}}).select('assignedBy assignedByRole').lean();
      const superIds=currentPlans.length?await assignmentSuperIds():new Set();
      const submission=await models.Submission.findById(row.submissionId).select('delivery slackChannel slackTs').lean();
      if(currentPlans.length!==new Set(row.planIds).size || !submission || !slackConfirmed(submission) || submission.slackChannel===row.channelId) {
        await models.DistributionSlack.updateOne(filter,{$set:{state:'skipped'}});continue;
      }
      // An older queued group may contain both senior and Super Admin assignments.
      // Rebuild it from the confirmed submission; never deliver the old mixed payload.
      if(currentPlans.some(plan=>isSuperAdminAssignment(plan,superIds))) {
        await models.Submission.db.transaction(async session=>{
          await models.DistributionSlack.updateOne(filter,{$set:{state:'skipped'}},{session});
          await models.Submission.updateOne({_id:row.submissionId,delivery:'sent'},{$set:{distributionSlackPending:true}},{session});
        });
        continue;
      }
      const result=await postSlack(row.text,{channel:row.channelId,thread:row.slackTs});
      await models.DistributionSlack.updateOne(filter,{$set:{state:'sent',slackTs:row.slackTs||result.ts}});
    } catch(error) {
      await models.DistributionSlack.updateOne(filter,{$set:{state:error.definite?'failed':'uncertain',deliveryAfter:new Date(Date.now()+(error.retrySeconds||60)*1000)}});
    }
  }
}

export async function retrySlack(models) {
  if (!slackConfigured()) return;
  const now = new Date();
  await models.Submission.updateMany({
    delivery: 'sending', deliveryAt: { $lt: new Date(+now - 30000) },
  }, { $set: { delivery: 'uncertain' }, $inc: { __v: 1 } });
  const due = await models.Submission.find({
    delivery: { $in: ['pending', 'failed'] }, deliveryAfter: { $lte: now },
  }).select('_id').sort('deliveryAfter').limit(4).lean();
  for (const { _id } of due) await deliverSubmission(models, _id);
  if(models.DistributionSlack) {
    await models.DistributionSlack.updateMany({state:'sending',deliveryAt:{$lt:new Date(+now-120000)}},{$set:{state:'uncertain'}});
    const pending=await models.Submission.find({delivery:'sent',distributionSlackPending:true}).select('_id').limit(4).lean();
    for(const {_id} of pending) await queueDistributionSlack(models,_id);
    await sendDistributionSlack(models);
  }
}
