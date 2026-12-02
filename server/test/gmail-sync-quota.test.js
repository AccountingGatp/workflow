import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MailAccount, MailMessage } from '../src/models/mail.js';
import { encrypt, syncAccount } from '../src/services/gmail.js';

test('Gmail sync keeps its place after a quota error and resumes in bounded batches', async () => {
  const db = await MongoMemoryReplSet.create({ replSet: { count: 1,
    args: ['--nounixsocket', '--setParameter', 'diagnosticDataCollectionEnabled=false'],
  } });
  const fetchBefore = globalThis.fetch;
  try {
    await mongoose.connect(db.getUri());
    process.env.MAIL_TOKEN_KEY = 'fixture-only';
    const account = await MailAccount.create({ email: 'sync@example.test', refreshToken: encrypt('fixture') });
    let lists = 0;
    let quota = true;
    let timeout = false;
    const reads = [];
    globalThis.fetch = async (input) => {
      const url = new URL(input);
      if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'fixture' });
      if (url.pathname.endsWith('/profile')) return Response.json({ historyId: '910' });
      if (url.pathname.endsWith('/messages')) {
        lists++;
        return Response.json({ messages: Array.from({ length: 35 }, (_, i) => ({ id: String(35 - i) })) });
      }
      const mid = url.pathname.split('/').at(-1);
      reads.push(mid);
      if (timeout && mid === '5') throw new DOMException('Fixture timeout', 'TimeoutError');
      if (quota && mid === '3') return Response.json({ error: { message: 'Quota exceeded', errors: [{ reason: 'userRateLimitExceeded' }] } },
        { status: 403, headers: { 'retry-after': '120' } });
      return Response.json({ id: mid, threadId: mid, payload: { headers: [{ name: 'Subject', value: 'Message ' + mid }] } });
    };
    const resume = () => MailAccount.updateOne({ _id: account._id }, { $unset: { syncAfter: 1 } });
    const results = await Promise.all([syncAccount(account._id), syncAccount(account._id)]);
    assert.equal(results.filter((result) => result.skipped).length, 1);
    assert.equal(results.find((result) => !result.skipped).rateLimited, true);
    assert.equal(await MailMessage.countDocuments({ account: account._id }), 2);
    const paused = await MailAccount.findById(account._id).select('+syncBatch');
    assert.equal(paused.syncBatch.ids[0], '3');
    assert.match(paused.lastError, /retry automatically/);
    assert.ok(paused.syncAfter.getTime() > Date.now() + 110000);
    assert.equal(paused.historyId, undefined);
    assert.deepEqual(await syncAccount(account._id), { skipped: true });
    quota = false;
    timeout = true;
    await resume();
    assert.deepEqual(await syncAccount(account._id), { imported: 2, timedOut: true });
    const delayed = await MailAccount.findById(account._id).select('+syncBatch');
    assert.equal(delayed.syncBatch.ids[0], '5');
    assert.match(delayed.lastError, /did not respond in time/);
    timeout = false;
    await resume();
    assert.deepEqual(await syncAccount(account._id), { imported: 25, partial: true });
    assert.equal((await MailAccount.findById(account._id)).historyId, undefined);
    await resume();
    assert.deepEqual(await syncAccount(account._id), { imported: 6, partial: false });
    const finished = await MailAccount.findById(account._id).select('+syncBatch');
    assert.equal(finished.historyId, '910');
    assert.equal(finished.status, 'active');
    assert.ok(finished.lastSyncAt);
    assert.equal(finished.syncBatch, undefined);
    assert.equal(await MailMessage.countDocuments({ account: account._id }), 35);
    assert.equal(lists, 1);
    assert.equal(reads.filter((id) => id === '1').length, 1);
  } finally {
    globalThis.fetch = fetchBefore;
    await mongoose.disconnect();
    await db.stop();
  }
});
