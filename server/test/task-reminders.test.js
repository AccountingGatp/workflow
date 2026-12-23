import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import app, { handleErrors } from '../src/app.js';
import { Client, User } from '../src/models/index.js';
import { JWT_SECRET } from '../src/middleware/auth.js';
import { TaskReminder } from '../src/task-reminders/model.js';
import { runTaskReminders } from '../src/task-reminders/jobs.js';
import { parseReminder, reminderMessages } from '../src/task-reminders/rules.js';

const at = (date, time) => new Date(`${date}T${time}:00+05:30`);

test('long reminder lists split without losing or repeating a task', () => {
  const rows = Array.from({ length: 70 }, (_, i) => ({ _id: i, client: 'A & B', task: `T${i}`, status: 'pending',
    assignee: { name: 'Palak' }, dueDate: i < 35 ? '2026-12-22' : '2026-12-20' }));
  const messages = reminderMessages(rows, '2026-12-22');
  assert.ok(messages.length > 1 && messages.every(({ text }) => text.length <= 3500));
  assert.deepEqual(messages.flatMap(({ ids }) => ids), rows.map(({ _id }) => _id));
  assert.match(messages.map(({ text }) => text).join('\n'), /\*Overdue\*[\s\S]*Palak: A &amp; B - \*T35\*\nDue: 20 December 2026 \(2 days overdue\)/);
});

test('reminder input is validated', () => {
  const valid = { client: 'Bluntd', task: 'Bank', assignee: 'a'.repeat(24), dueDate: '2026-12-22', remindAt: '10:00' };
  assert.equal(parseReminder(valid).status, 'pending');
  for (const change of [{ client: ' ' }, { task: null }, { assignee: { $ne: null } }, { dueDate: '2026-02-30' }, { remindAt: '23:50' }, { status: 'x' }, { status: 'in_progress' }]) {
    assert.throws(() => parseReminder({ ...valid, ...change }), { status: 400 });
  }
});

test('task reminders: access, due and overdue schedule, completion and Slack retry', async () => {
  const db = process.env.TEST_MONGODB_URI ? null : await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  const realFetch = globalThis.fetch;
  const env = { DAILY_WORK_SLACK_TOKEN: 'xoxb-test', DAILY_WORK_SLACK_CHANNEL: 'CDAILY', TASK_REMINDER_SLACK_CHANNEL: 'CREMIND' };
  const savedEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const posts = [];
  let slack = 'ok';
  let server;
  try {
    await mongoose.connect(process.env.TEST_MONGODB_URI || db.getUri(), { dbName: 'task_reminders_test' });
    await mongoose.connection.dropDatabase();
    globalThis.fetch = async (url, options) => {
      if (!String(url).startsWith('https://slack.com/')) return realFetch(url, options);
      if (String(url).startsWith('https://slack.com/api/users.conversations?')) {
        const types = new URL(url).searchParams.get('types');
        return Response.json({ ok: true, channels: [
          { id: 'C012AB3CD', name: 'team-work' },
          ...(types.includes('private_channel') ? [{ id: 'G012AB3CD', name: 'manager-work' }] : []),
        ] });
      }
      if (slack === 'refuse') return Response.json({ ok: false, error: 'not_in_channel' });
      if (slack === 'timeout') throw new Error('timeout');
      posts.push(JSON.parse(options.body));
      return Response.json({ ok: true, ts: '1.1' });
    };
    handleErrors(app);
    server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/task-reminders`;
    const person = (name, role, extra) => User.create({ name, role, email: `${name.toLowerCase()}@test.example`, ...extra });
    const owner = await person('Owner', 'super_admin');
    const manager = await person('Manager', 'manager');
    const other = await person('Other', 'admin');
    const hr = await person('Hr', 'hr');
    const palak = await person('Palak', 'employee', { slackUserId: 'U123PALAK' });
    await Client.create({ name: 'Bluntd' });
    async function request(user, path = '', method = 'GET', body, status = 200) {
      const response = await realFetch(base + path, { method, body: body && JSON.stringify(body),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt.sign({ sub: String(user._id) }, JWT_SECRET)}` } });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data;
    }
    const draft = (task, dueDate, extra) => ({ client: 'Bluntd', task, assignee: String(palak._id), dueDate, remindAt: '10:00', ...extra });

    await request(palak, '', 'GET', undefined, 403);
    await request(hr, '', 'POST', draft('No', '2026-12-22'), 403);
    await request(palak, '/channels', 'GET', undefined, 403);
    assert.deepEqual((await request(manager, '/channels')).channels, [{ id: 'C012AB3CD', name: 'team-work' }]);
    assert.equal((await request(owner, '/channels')).channels.length, 2);
    await request(manager, '', 'POST', draft('Invalid channel', '2026-12-22', { channelId: 'D012AB3CD' }), 400);
    const a = await request(manager, '', 'POST', draft('Task A', '2026-12-22', { channelId: 'C012AB3CD', channelName: ' #team-work ' }), 201);
    assert.equal(a.channelId, 'C012AB3CD');
    assert.equal(a.channelName, 'team-work');
    assert.equal((await request(manager)).reminders.find(({ _id }) => _id === a._id).channelName, 'team-work');
    await request(manager, '', 'POST', draft('Task B', '2026-12-23', { remindAt: '15:30' }), 201);
    const c = await request(manager, '', 'POST', draft('Task C', '2026-12-20'), 201);
    await request(manager, '', 'POST', draft('Task D', '2026-12-19', { status: 'completed' }), 201);
    await TaskReminder.collection.updateOne({ _id: new mongoose.Types.ObjectId(c._id) }, { $set: { status: 'in_progress' } });
    const ownerReminders = (await request(owner)).reminders;
    assert.equal(ownerReminders.length, 4);
    assert.equal(ownerReminders.find(({ _id }) => _id === c._id).status, 'pending');
    await request(manager, `/${a._id}/status`, 'PATCH', { status: 'in_progress' }, 400);
    assert.equal((await request(other)).reminders.length, 0);
    await request(other, `/${a._id}`, 'DELETE', undefined, 404);
    await request(other, `/${a._id}/status`, 'PATCH', { status: 'completed' }, 404);
    const options = await request(manager, '/options');
    assert.equal(options.people.find(({ name }) => name === 'Palak').slack, true);
    assert.ok(!JSON.stringify(options).includes('U123PALAK'));

    assert.equal(await runTaskReminders(at('2026-12-22', '09:59')), 0);
    assert.equal(await runTaskReminders(at('2026-12-22', '10:00')), 2);
    assert.equal(posts.length, 2);
    const defaultPost = posts.find(({ channel }) => channel === 'CREMIND');
    const selectedPost = posts.find(({ channel }) => channel === 'C012AB3CD');
    assert.match(defaultPost.text, /\*Overdue\*[\s\S]*Task C/);
    assert.doesNotMatch(defaultPost.text, /Task A/);
    assert.equal(selectedPost.text, [
      ':bell: *Task Reminder*',
      '<@U123PALAK>: Bluntd - *Task A*\nDue: 22 December 2026',
      'Please complete the task by its due date and update its status in Workflow.',
    ].join('\n\n'));
    assert.doesNotMatch(selectedPost.text, /Task B|Task C|Task D/);
    assert.equal(await runTaskReminders(at('2026-12-22', '10:05')), 0);

    await request(manager, `/${c._id}/status`, 'PATCH', { status: 'completed' });
    slack = 'refuse';
    await runTaskReminders(at('2026-12-23', '10:00'));
    assert.equal((await TaskReminder.findById(a._id)).delivery, 'failed');
    slack = 'ok';
    assert.equal(await runTaskReminders(at('2026-12-23', '10:05')), 1);
    assert.match(posts.at(-1).text, /Task A[\s\S]*1 day overdue/);
    assert.equal(posts.at(-1).channel, 'C012AB3CD');
    assert.equal(await runTaskReminders(at('2026-12-23', '15:30')), 1);
    assert.match(posts.at(-1).text, /Task B\*\nDue: 23 December 2026/);

    slack = 'timeout';
    await runTaskReminders(at('2026-12-24', '10:00'));
    slack = 'ok';
    assert.equal(await runTaskReminders(at('2026-12-24', '10:05')), 0, 'an unconfirmed post is not repeated that day');
    const before = posts.length;
    await Promise.all([runTaskReminders(at('2026-12-25', '10:00')), runTaskReminders(at('2026-12-25', '10:00'))]);
    assert.equal(posts.slice(before).map(({ text }) => text.match(/Task A/g)?.length || 0).reduce((x, y) => x + y, 0), 1);

    await request(manager, `/${a._id}/send`, 'POST');
    assert.match(posts.at(-1).text, /Task A/);
    assert.equal(posts.at(-1).channel, 'C012AB3CD');
    const named = await request(manager, `/${a._id}`, 'PUT',
      draft('Task A', '2026-12-22', { channelId: 'G012AB3CD', channelName: 'Manager Work' }));
    assert.equal(named.channelName, 'Manager Work');
    await request(manager, `/${a._id}/send`, 'POST');
    assert.equal(posts.at(-1).channel, 'G012AB3CD');
    const cleared = await request(manager, `/${a._id}`, 'PUT', draft('Task A', '2026-12-22', { channelId: '' }));
    assert.equal(cleared.channelName, null);
    await request(manager, `/${a._id}/send`, 'POST');
    assert.equal(posts.at(-1).channel, 'CREMIND');
    await request(manager, `/${c._id}/send`, 'POST', undefined, 409);
    await TaskReminder.updateOne({ _id: a._id }, { $set: { lastRunOn: '2026-12-25' } });
    await request(manager, `/${a._id}`, 'PUT', { ...draft('Task A2', '2026-12-22'), remindAt: '10:00' });
    assert.equal((await TaskReminder.findById(a._id)).lastRunOn, '2026-12-25');
    const beforeEdit = posts.length;
    const update = draft('Task A2', '2026-12-26', {
      remindAt: '11:30', assignee: String(other._id), channelId: 'G012AB3CD',
    });
    const changed = await request(manager, `/${a._id}`, 'PUT', update);
    assert.equal(changed.slackNotification, 'sent');
    assert.equal(posts.length, beforeEdit + 1);
    assert.equal(posts.at(-1).channel, 'G012AB3CD');
    assert.match(posts.at(-1).text, /Due date: 22 December 2026 → 26 December 2026/);
    assert.match(posts.at(-1).text, /Reminder time: 10:00 → 11:30 IST/);
    assert.match(posts.at(-1).text, /Assigned to: Palak → Other/);
    assert.equal((await request(manager, `/${a._id}`, 'PUT', update)).slackNotification, undefined);
    assert.equal(posts.length, beforeEdit + 1);

    slack = 'refuse';
    const refused = await request(manager, `/${a._id}`, 'PUT', { ...update, remindAt: '12:00' });
    assert.equal(refused.slackNotification, 'failed');
    assert.equal((await TaskReminder.findById(a._id)).remindAt, '12:00');
    await request(manager, `/${a._id}`, 'DELETE');
    assert.equal((await request(manager)).reminders.length, 3);
    const cron = await realFetch(base.replace('/task-reminders', '/cron/task-reminders'));
    assert.equal(cron.status, 401);
  } finally {
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    server?.close();
    await mongoose.disconnect();
    await db?.stop();
  }
});
