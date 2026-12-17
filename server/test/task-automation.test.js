import assert from 'node:assert/strict';
import { test } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Client, ClientProject, ProjectWorkItem, Task } from '../src/models/index.js';
import { importTaskAutomation } from '../src/import-task-automation.js';
import { loadEntryAutomation, automationCode } from '../src/services/task-automation.js';
import { dailySubmissionText } from '../src/daily-work/slack.js';

test('automation codes prioritize explicit automation over the client-specific rule', () => {
  assert.equal(automationCode({ title: 'Client Specific Task', automationStatus: true }), 'A');
  assert.equal(automationCode({ title: 'Client-specific task — Extra work', automationStatus: false }), 'N/A');
  assert.equal(automationCode({ title: 'Client specific tasks' }), 'N/A');
  assert.equal(automationCode({ title: 'Client specific task reconciliation' }), 'YTA');
});

test('only explicit automation values on matching saved tasks are imported and shown in Slack', async () => {
  const db = await MongoMemoryReplSet.create({
    replSet: { count: 1, args: ['--nounixsocket', '--setParameter', 'diagnosticDataCollectionEnabled=false'] },
  });
  try {
    await mongoose.connect(db.getUri());
    const client = await Client.create({ name: 'Test Client' });
    const project = await ClientProject.create({ name: 'Test Project', client: client._id });
    const other = await ClientProject.create({ name: 'Other Project', client: client._id });
    const add = (title, extra = {}) => ProjectWorkItem.create({ client: client._id, project: project._id, title, ...extra });
    const items = await Promise.all([
      add('Automated bookkeeping'), add('Manual review'), add('Blank in sheet', { automated: true }),
      add('Cleared by lead', { automationStatus: null }), add('Missing here', { project: other._id }),
      add('Explicitly blank', { automationStatus: false, automationCodeOverride: '' }),
      add('Explicitly not applicable', { automationStatus: false, automationCodeOverride: 'N/A' }),
    ]);
    const input = JSON.stringify([{ projects: ['Sheet Alias', 'Test Project'], tasks: [
      { title: 'Automated bookkeeping', automated: true }, { title: 'Manual review', automated: false },
      { title: 'Cleared by lead', automated: true }, { title: 'Missing here', automated: false },
    ] }]);
    assert.deepEqual(await importTaskAutomation(input), {
      yes: 1, no: 1, alreadySet: 1, unresolved: [[1, 4, 'missing']],
    });
    assert.equal(await importTaskAutomation(input), null);
    const stored = await ProjectWorkItem.find().select('automationStatus').lean();
    const status = new Map(stored.map(({ _id, automationStatus }) => [String(_id), automationStatus]));
    assert.deepEqual(items.map(({ _id }) => status.get(String(_id))), [true, false, undefined, null, undefined, false, false]);
    const entries = items.slice(0, 4).map(({ _id, title }) => ({
      projectName: project.name, title, workItemId: String(_id), hours: 1, priority: 'normal',
    }));
    entries.push({ ...entries[0], workItemId: undefined, note: 'Example note' });
    entries.push({ ...entries[0], title: 'Client Specific Task — Extra work', workItemId: undefined, catalogId: 'catalog-entry' });
    const [custom, scheduled] = await Task.create([
      { title: 'stand up call', client: client._id, project: project._id, dueDate: '2026-11-23', dailyWorkCustom: true },
      { title: 'Scheduled task', client: client._id, project: project._id, dueDate: '2026-11-23' },
    ]);
    entries.push(...[custom, scheduled].map(({ _id, title }) => ({
      ...entries[0], workItemId: undefined, title, workflowTaskId: String(_id),
    })));
    entries.push(...items.slice(5).map(({ _id, title }) => ({ ...entries[0], workItemId: String(_id), title })));
    const submission = { memberName: 'Test Employee', date: '2026-11-23', entries };
    const workItems = await loadEntryAutomation([submission]);
    const slack = dailySubmissionText(submission, undefined, false, workItems);
    assert.match(slack, /^   Task 1: Automated bookkeeping \(1h\) - Priority: Medium - A$/m);
    assert.match(slack, /^   Task 2: Manual review \(1h\) - Priority: Medium - YTA$/m);
    assert.match(slack, /^   Task 3: Blank in sheet \(1h\) - Priority: Medium - YTA$/m);
    assert.match(slack, /^   Task 4: Cleared by lead \(1h\) - Priority: Medium - YTA$/m);
    assert.match(slack, /^   Task 5: Automated bookkeeping \(1h\) - Priority: Medium\n      Note: Example note$/m);
    assert.match(slack, /^   Task 6: Client Specific Task — Extra work \(1h\) - Priority: Medium - N\/A$/m);
    assert.match(slack, /^   Task 7: stand up call \(1h\) - Priority: Medium$/m);
    assert.match(slack, /^   Task 9: Explicitly blank \(1h\) - Priority: Medium$/m);
    assert.match(slack, /^   Task 10: Explicitly not applicable \(1h\) - Priority: Medium - N\/A$/m);
    assert.match(slack, /^   Task 8: Scheduled task \(1h\) - Priority: Medium - YTA$/m);
  } finally {
    await mongoose.disconnect();
    await db.stop();
  }
});
