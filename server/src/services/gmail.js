import crypto from 'node:crypto';
import { mailEnabled } from './mail-settings.js';
import { Client } from '../models/index.js';
import { MailAccount, MailMessage, MailThread } from '../models/mail.js';

/*
 * Talks to Gmail over its REST API. Scopes are the minimum we need: read and send.
 * GOOGLE_AUTH_BASE / GOOGLE_TOKEN_URL / GMAIL_API_BASE exist so scripts/fake-gmail.js
 * can stand in for Google during local testing.
 */
const requestTimeout = 12000;
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'];
const env = () => ({
  id: process.env.GOOGLE_CLIENT_ID,
  secret: process.env.GOOGLE_CLIENT_SECRET,
  redirect: process.env.GOOGLE_REDIRECT_URI || `http://localhost:${process.env.PORT || 4000}/api/mail/oauth/callback`,
  authBase: process.env.GOOGLE_AUTH_BASE || 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  api: process.env.GMAIL_API_BASE || 'https://gmail.googleapis.com/gmail/v1',
});

export const gmailConfigured = () => !!(env().id && env().secret && process.env.MAIL_TOKEN_KEY);

/* ---------- Token encryption ---------- */

const key = () => crypto.createHash('sha256').update(String(process.env.MAIL_TOKEN_KEY)).digest();
export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}
export function decrypt(blob) {
  const [iv, tag, data] = blob.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

/* ---------- OAuth ---------- */

export function authUrl(state) {
  const e = env();
  const q = new URLSearchParams({
    client_id: e.id, redirect_uri: e.redirect, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', state,
  });
  return `${e.authBase}?${q}`;
}

async function tokenRequest(params) {
  const e = env();
  const res = await fetch(e.tokenUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(requestTimeout),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: e.id, client_secret: e.secret, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error_description || data.error || 'Google sign-in failed'), { code: data.error });
  return data;
}

export const exchangeCode = (code) => tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: env().redirect });

async function accessToken(account) {
  const withToken = await MailAccount.findById(account._id).select('+refreshToken');
  const { access_token: token } = await tokenRequest({ refresh_token: decrypt(withToken.refreshToken), grant_type: 'refresh_token' });
  return token;
}

async function gmail(token, path, options = {}) {
  const res = await fetch(`${env().api}/users/me${path}`, {
    signal: AbortSignal.timeout(requestTimeout),
    ...options,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...options.headers },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const rateLimited = res.status === 429 || (res.status === 403 &&
      (data.error?.errors?.some(({ reason }) => ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded'].includes(reason)) ||
        /quota exceeded|rate limit/i.test(data.error?.message || '')));
    const retry = res.headers.get('retry-after');
    const retryAt = retry && (/^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry));
    throw Object.assign(new Error(data.error?.message || `Gmail error ${res.status}`), {
      status: res.status, rateLimited, retryAt,
    });
  }
  return data;
}

export const getProfile = (token) => gmail(token, '/profile');

/* ---------- Parsing ---------- */

const decode64 = (s = '') => Buffer.from(s, 'base64url').toString('utf8');
export const addressOf = (v = '') => (v.match(/<([^>]+)>/)?.[1] || v).trim().toLowerCase();
const allAddresses = (v = '') => (v.match(/[^\s<>,;"']+@[^\s<>,;"']+/g) || []).map((a) => a.toLowerCase());

function htmlToText(html) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/tr|\/li)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseMessage(m) {
  const headers = Object.fromEntries((m.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
  let plain = ''; let html = ''; const attachments = [];
  (function walk(p) {
    if (!p) return;
    if (p.filename) attachments.push({ filename: p.filename, size: p.body?.size || 0 });
    else if (p.mimeType === 'text/plain' && p.body?.data && !plain) plain = decode64(p.body.data);
    else if (p.mimeType === 'text/html' && p.body?.data && !html) html = decode64(p.body.data);
    (p.parts || []).forEach(walk);
  }(m.payload));
  const date = Number(m.internalDate) ? new Date(Number(m.internalDate)) : new Date(headers.date || Date.now());
  return {
    gmailMessageId: m.id, gmailThreadId: m.threadId, labelIds: m.labelIds || [], snippet: m.snippet || '',
    rfcMessageId: headers['message-id'], references: headers.references,
    from: headers.from || '', replyTo: headers['reply-to'], to: headers.to || '', cc: headers.cc,
    subject: headers.subject || '(no subject)', date,
    text: (plain || htmlToText(html)).slice(0, 200000), attachments,
  };
}

/* ---------- Automatic client tagging ---------- */

/** Finds the one client whose email rules match; anything ambiguous stays untagged for a person. */
export function matchClient(addresses, clients) {
  const hits = new Set();
  for (const a of addresses) {
    const domain = a.split('@')[1];
    for (const c of clients) {
      if ((c.emailMatches || []).some((m) => m === a || m === domain)) hits.add(String(c._id));
    }
  }
  return hits.size === 1 ? [...hits][0] : null;
}

const loadRules = () => Client.find({ emailMatches: { $exists: true, $ne: [] } }).select('emailMatches').lean();

/** Re-check untagged conversations, e.g. after someone adds email addresses to a client. */
export async function retagUntagged() {
  const clients = await loadRules();
  const threads = await MailThread.find({ client: null }).populate('account', 'email');
  for (const t of threads) {
    const others = t.participants.filter((p) => p !== t.account?.email);
    const client = matchClient(others, clients);
    if (client) { t.client = client; t.tagSource = 'auto'; await t.save(); }
  }
}

/* ---------- Sync ---------- */

async function storeMessage(account, raw, clients) {
  const m = parseMessage(raw);
  if (m.labelIds.some((l) => ['SPAM', 'TRASH', 'DRAFT'].includes(l))) return;
  const outbound = addressOf(m.from) === account.email;
  const addresses = [...allAddresses(m.from), ...allAddresses(m.to), ...allAddresses(m.cc)];

  let thread = await MailThread.findOne({ account: account._id, gmailThreadId: m.gmailThreadId });
  if (!thread) thread = new MailThread({ account: account._id, gmailThreadId: m.gmailThreadId, subject: m.subject });
  if (await MailMessage.exists({ account: account._id, gmailMessageId: m.gmailMessageId })) return;

  thread.participants = [...new Set([...thread.participants, ...addresses])];
  if (!thread.lastMessageAt || m.date >= thread.lastMessageAt) { thread.lastMessageAt = m.date; thread.snippet = m.snippet; }
  thread.messageCount += 1;
  if (!thread.client) {
    const client = matchClient(thread.participants.filter((p) => p !== account.email), clients);
    if (client) { thread.client = client; thread.tagSource = 'auto'; }
  }
  if (!outbound && thread.status === 'done') thread.status = 'open'; // a new client email reopens it
  await thread.save();

  const { gmailThreadId, labelIds, snippet, ...fields } = m;
  await MailMessage.updateOne(
    { account: account._id, gmailMessageId: m.gmailMessageId },
    { $setOnInsert: { ...fields, thread: thread._id, account: account._id, direction: outbound ? 'out' : 'in' } },
    { upsert: true },
  );
}

const minute = 60000;
const batchSize = 25;
const runBudget = 24000;

async function nextBatch(account, token) {
  if (account.historyId) {
    const target = account.syncTarget || (await getProfile(token)).historyId;
    const params = new URLSearchParams({ startHistoryId: account.historyId, historyTypes: 'messageAdded', maxResults: '25' });
    if (account.syncPage) params.set('pageToken', account.syncPage);
    try {
      const history = await gmail(token, '/history?' + params);
      const ids = (history.history || []).flatMap((row) => (row.messagesAdded || []).map((entry) => entry.message.id));
      return { ids: [...new Set(ids)], target, nextPage: history.nextPageToken };
    } catch (error) {
      // An expired page token can be retried from the last committed history ID.
      if (account.syncPage && error.status === 400) {
        return nextBatch({ historyId: account.historyId, syncTarget: target }, token);
      }
      if (error.status !== 404) throw error;
    }
  }
  const target = (await getProfile(token)).historyId;
  const cap = Math.max(1, Math.min(500, Number.parseInt(process.env.MAIL_INITIAL_MESSAGES, 10) || 200));
  const params = new URLSearchParams({ maxResults: String(cap), q: 'newer_than:30d' });
  const result = await gmail(token, '/messages?' + params);
  return { ids: (result.messages || []).map((message) => message.id).reverse(), target };
}

export async function syncAccount(accountId, deadline = Date.now() + runBudget) {
  const now = new Date();
  const lease = crypto.randomUUID();
  const account = await MailAccount.findOneAndUpdate({
    _id: accountId, status: { $ne: 'disconnected' },
    $or: [{ syncAfter: null }, { syncAfter: { $lte: now } }],
  }, { $set: { syncLease: lease, syncAfter: new Date(+now + 2 * minute) } }, { returnDocument: 'after' })
    .select('+syncBatch +syncPage +syncTarget +syncFailures');
  if (!account) return { skipped: true };
  const guard = { _id: account._id, syncLease: lease, status: { $ne: 'disconnected' } };
  let batch = account.syncBatch?.toObject();
  let processed = 0;
  let imported = 0;
  try {
    const token = await accessToken(account);
    if (!batch) {
      batch = await nextBatch(account, token);
      const saved = await MailAccount.updateOne(guard, { $set: { syncBatch: batch } });
      if (!saved.matchedCount) return { skipped: true };
    }
    const candidates = batch.ids.slice(0, batchSize);
    const stored = new Set(await MailMessage.distinct('gmailMessageId', { account: account._id, gmailMessageId: { $in: candidates } }));
    const clients = await loadRules();
    for (const messageId of candidates) {
      if (Date.now() >= deadline) break;
      if (!stored.has(messageId)) {
        try {
          await storeMessage(account, await gmail(token, `/messages/${encodeURIComponent(messageId)}?format=full`), clients);
          imported++;
        } catch (error) {
          if (error.status !== 404) throw error; // deleted before it could be read
        }
      }
      processed++;
    }
    const remaining = batch.ids.slice(processed);
    const $set = { status: 'active', syncAfter: new Date(+now + 65000), syncFailures: 0 };
    const $unset = { syncLease: 1, lastError: 1 };
    if (remaining.length) {
      $set.syncBatch = { ...batch, ids: remaining };
    } else {
      $unset.syncBatch = 1;
      if (batch.nextPage) {
        $set.syncPage = batch.nextPage;
        $set.syncTarget = batch.target;
      } else {
        $set.historyId = batch.target;
        $set.lastSyncAt = new Date();
        $unset.syncPage = 1;
        $unset.syncTarget = 1;
      }
    }
    await MailAccount.updateOne(guard, { $set, $unset });
    return { imported, partial: !!(remaining.length || batch.nextPage) };
  } catch (error) {
    const timedOut = error.name === 'TimeoutError';
    const failures = (account.syncFailures || 0) + 1;
    const retryAt = Math.max(Date.now() + minute * 2 ** Math.min(failures - 1, 5), error.retryAt || 0);
    const $set = {
      status: 'error', syncFailures: failures, syncAfter: new Date(retryAt),
      lastError: error.rateLimited ? 'Gmail API limit reached. Workflow will retry automatically.' :
        timedOut ? 'Gmail did not respond in time. Workflow will retry automatically.' :
        error.code === 'invalid_grant' ? 'Google access was removed. Connect this inbox again.' : error.message,
    };
    if (batch && processed) $set.syncBatch = { ...batch, ids: batch.ids.slice(processed) };
    await MailAccount.updateOne(guard, { $set, $unset: { syncLease: 1 } });
    if (error.rateLimited) return { imported, rateLimited: true };
    if (timedOut) return { imported, timedOut: true };
    throw error;
  }
}

export async function syncAllAccounts() {
  if (!gmailConfigured() || !await mailEnabled()) return;
  const deadline = Date.now() + 35000;
  const due = await MailAccount.find({
    status: { $ne: 'disconnected' }, $or: [{ syncAfter: null }, { syncAfter: { $lte: new Date() } }],
  }).select('_id').sort({ syncAfter: 1 }).lean();
  for (const account of due) {
    if (Date.now() >= deadline) break;
    await syncAccount(account._id, Math.min(deadline, Date.now() + runBudget))
      .catch((error) => console.error('Mail sync failed:', error.message));
  }
}

export function startMailSync() {
  if (!gmailConfigured()) return;
  const run = syncAllAccounts;
  run().catch(console.error);
  setInterval(() => run().catch(console.error), Number(process.env.MAIL_SYNC_SECONDS || 120) * 1000);
}

/* ---------- Sending ---------- */

const clean = (s = '') => String(s).replace(/[\r\n]+/g, ' ').trim(); // blocks header injection
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

export function buildRaw({ from, to, subject, body, inReplyTo, references }) {
  const lines = [
    `From: ${clean(from)}`, `To: ${clean(to)}`, `Subject: ${encodeHeader(clean(subject))}`,
    'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64',
  ];
  if (inReplyTo) lines.push(`In-Reply-To: ${clean(inReplyTo)}`);
  if (inReplyTo) lines.push(`References: ${clean(`${references || ''} ${inReplyTo}`)}`);
  const b64 = Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n${b64}`).toString('base64url');
}

/** Sends a reply in the thread and records it straight away (the next sync skips the duplicate). */
export async function sendReply(thread, to, body) {
  const account = await MailAccount.findById(thread.account);
  const last = await MailMessage.findOne({ thread: thread._id }).sort({ date: -1 });
  const subject = /^re:/i.test(thread.subject || '') ? thread.subject : `Re: ${thread.subject || ''}`;
  const token = await accessToken(account);
  const raw = buildRaw({ from: account.email, to, subject, body, inReplyTo: last?.rfcMessageId, references: last?.references });
  const sent = await gmail(token, '/messages/send', { method: 'POST', body: JSON.stringify({ raw, threadId: thread.gmailThreadId }) });
  const date = new Date();
  await MailMessage.updateOne(
    { account: account._id, gmailMessageId: sent.id },
    { $setOnInsert: { thread: thread._id, account: account._id, from: account.email, to, subject, date, text: body, direction: 'out' } },
    { upsert: true },
  );
  thread.lastMessageAt = date; thread.snippet = body.slice(0, 140); thread.messageCount += 1;
  await thread.save();
  return sent.id;
}
