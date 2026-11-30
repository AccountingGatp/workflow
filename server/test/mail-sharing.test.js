import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import app, { handleErrors } from '../src/app.js';
import { JWT_SECRET } from '../src/middleware/auth.js';
import { Client, ClientAssignment, ClientPermission, ClientProject, ProjectPermission, User } from '../src/models/index.js';
import { MailAccount, MailConnect, MailReply, MailThread } from '../src/models/mail.js';

test('inbox sharing controls untagged mail, client mail, and reply review', async () => {
  const db = await MongoMemoryReplSet.create({ replSet: { count: 1,
    args: ['--nounixsocket', '--setParameter', 'diagnosticDataCollectionEnabled=false'],
  } });
  let server;
  try {
    await mongoose.connect(db.getUri());
    handleErrors(app);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}/api/mail`;
    const [owner, employee, manager, hr] = await User.create(['super_admin', 'employee', 'manager', 'hr']
      .map((role) => ({ name: role, role, email: role + '@test.example' })));
    const client = await Client.create({ name: 'Private client' });
    await ClientPermission.create({ client: client._id, user: employee._id, grantedBy: owner._id });
    await ClientAssignment.create({ client: client._id, admin: manager._id });
    const account = await MailAccount.create({ email: 'shared@test.example' });
    const [untagged, tagged] = await MailThread.create([
      { account: account._id, gmailThreadId: '11', subject: 'Untagged', lastMessageAt: new Date() },
      { account: account._id, gmailThreadId: '22', subject: 'Tagged', lastMessageAt: new Date(), client: client._id },
    ]);
    const reply = await MailReply.create({
      thread: tagged._id, client: client._id, author: employee._id, body: 'Pending reply', to: 'external@test.example',
    });
    async function request(user, path, method = 'GET', data, status = 200) {
      const response = await fetch(base + path, {
        method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + jwt.sign({ sub: user._id.toString() }, JWT_SECRET) },
        body: data && JSON.stringify(data),
      });
      const body = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    }
    process.env.GOOGLE_CLIENT_ID = 'test-client';
    process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
    process.env.MAIL_TOKEN_KEY = 'test-key';
    const connect = await request(owner, '/accounts/connect', 'POST', {
      accessMode: 'people', accessPeople: [String(employee._id)],
    });
    const jwtState = new URL(connect.url).searchParams.get('state');
    const state = jwt.verify(jwtState, JWT_SECRET);
    assert.equal(state.accessPeople, undefined);
    const selection = await MailConnect.findById(state.request);
    assert.deepEqual(selection.accessPeople.map(String), [String(employee._id)]);
    assert.equal(selection.accessMode, 'people');
    const settings = '/accounts/' + account._id;
    const subjects = async (user) => (await request(user, '/threads')).map((row) => row.subject).sort();
    assert.deepEqual(await subjects(employee), ['Tagged']);
    assert.deepEqual(await subjects(hr), []);
    await request(employee, settings, 'PATCH', { accessMode: 'all' }, 403);
    await request(owner, settings, 'PATCH', { accessMode: 'people', accessPeople: [] }, 400);
    await request(owner, settings, 'PATCH', { accessMode: 'people', accessPeople: [String(employee._id)] });
    assert.deepEqual(await subjects(employee), ['Tagged', 'Untagged']);
    assert.deepEqual(await subjects(manager), []);
    assert.deepEqual(await request(manager, '/reviews'), []);
    await request(manager, '/replies/' + reply._id + '/send-back', 'POST', { note: 'Review' }, 404);

    await request(owner, settings, 'PATCH', { accessMode: 'all' });
    assert.deepEqual(await subjects(manager), ['Tagged', 'Untagged']);
    assert.deepEqual(await subjects(hr), ['Tagged', 'Untagged']);
    await request(hr, '/threads/' + untagged._id + '/comments', 'POST', { text: 'No write access' }, 403);
    assert.equal((await request(manager, '/reviews')).length, 1);
    await ClientPermission.deleteOne({ client: client._id, user: employee._id });
    assert.deepEqual(await subjects(employee), ['Untagged']);
    await request(employee, '/threads/' + tagged._id, 'GET', undefined, 404);

    const [project, sibling] = await ClientProject.create([
      { client: client._id, name: 'Shared project' },
      { client: client._id, name: 'Private sibling' },
    ]);
    const path = '/threads/' + untagged._id;
    const taggedPath = '/threads/' + tagged._id;
    await ProjectPermission.create({ project: project._id, user: employee._id, grantedBy: owner._id });
    assert.deepEqual((await request(employee, '/projects')).map((row) => row.name), ['Shared project']);
    await request(employee, path + '/task', 'POST', {}, 400);
    await request(employee, path, 'PATCH', { project: String(sibling._id) }, 403);
    await request(employee, path, 'PATCH', { project: String(project._id), assignee: String(employee._id) });
    await request(owner, taggedPath, 'PATCH', { project: String(sibling._id) });
    await request(owner, taggedPath, 'PATCH', { assignee: String(employee._id) }, 400);
    assert.deepEqual(await subjects(employee), ['Untagged']);
    const conversation = await request(employee, path);
    assert.equal(conversation.project.name, 'Shared project');
    assert.equal(conversation.assignee.name, employee.name);
    assert.equal((await request(employee, '/threads?view=untagged')).length, 0);
    const task = await request(employee, path + '/task', 'POST', {}, 201);
    assert.equal(task.project, String(project._id));
    assert.equal(task.client, String(client._id));

    await request(owner, settings, 'PATCH', { accessMode: 'private' });
    assert.deepEqual(await subjects(manager), []);
    assert.deepEqual(await subjects(employee), []);
    assert.deepEqual(await subjects(owner), ['Tagged', 'Untagged']);
  } finally {
    if (server) await new Promise((done) => server.close(done));
    await mongoose.disconnect();
    await db.stop();
  }
});
