import { Router } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { z } from 'zod';
import { ah, HttpError } from '../middleware/auth.js';
import { listTasks, createTask, updateTask, deleteTask, listRecurringTasks, updateRecurringAssignments, createRecurringTask } from '../routes/work.js';
import { listProjects, createProject } from '../routes/projects.js';
import { assignMasterTask, createMasterTask, listMasterTaskAssignees, setMasterTaskAutomation, withMasterAssignees } from '../routes/project-work.js';
import { listDailyWork, listLeave, listMasterTasks, withTaskAutomation } from './reads.js';
import { dateValue } from '../daily-work/dates.js';
import { confirmWorkDistribution } from '../daily-work/planning.js';
import { automationCode as codeForTask, automationCodes } from '../services/task-automation.js';
import { reminderStatuses } from '../task-reminders/model.js';
import {
  createReminder, deleteReminder, getReminder, listReminders, reminderChannels, reminderOptions,
  sendReminder, setReminderStatus, updateReminder,
} from '../task-reminders/service.js';
import { createWorkflowOAuth, READ, WRITE, DELETE } from './oauth.js';

import { previewDailyWorkCleanup, deleteDailyWorkActivity } from '../daily-work/cleanup.js';

const id = z.string().regex(/^[0-9a-f]{24}$/i);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const priority = z.enum(['low', 'normal', 'high']);
const status = z.enum(['todo', 'in_progress', 'waiting', 'done']);
const ids = z.array(id).max(25);
const page = z.number().int().min(1).max(100000).optional();
const pageSize = z.number().int().min(1).max(50).optional();
const cleanupSelection = { memberIds: z.array(id).min(1).max(20), from: date, to: date };
const reminderStatus = z.enum(reminderStatuses);
const reminderFields = {
  client: z.string().trim().min(1).max(200),
  task: z.string().trim().min(1).max(200),
  assignee: id,
  dueDate: date,
  remindAt: z.string().regex(/^\d{2}:\d{2}$/),
  status: reminderStatus.optional(),
  channelId: z.string().max(32).nullable().optional(),
  channelName: z.string().max(80).nullable().optional(),
};
const tools = [
  {
    name: 'list_task_reminders', title: 'List task reminders',
    description: 'List task reminders within the connected account’s access. Optionally filter by Pending, Completed or responsible person ID. Dates and times are in India Standard Time.',
    inputSchema: { status: reminderStatus.optional(), assignee: id.optional(), page, pageSize },
    run: (user, query) => listReminders(user, { ...query, pageSize: query.pageSize || 25 }),
  },
  {
    name: 'get_task_reminder', title: 'Get a task reminder',
    description: 'Read one accessible reminder by its exact ID, including its Slack destination, schedule and delivery status.',
    inputSchema: { reminderId: id },
    run: async (user, { reminderId }) => ({ reminder: await getReminder(user, reminderId) }),
  },
  {
    name: 'list_task_reminder_options', title: 'List reminder people and clients',
    description: 'Find active people and their Workflow IDs for reminder assignments, and the names of visible clients.',
    inputSchema: {},
    run: reminderOptions,
  },
  {
    name: 'list_task_reminder_channels', title: 'List reminder Slack channels', openWorld: true,
    description: 'List Slack channels joined by the Workflow bot, with names and IDs. Private channel discovery is limited to Super Admins. The default reminder channel can be used without an ID.',
    inputSchema: {},
    run: reminderChannels,
  },
  {
    name: 'create_task_reminder', title: 'Create a task reminder', write: true,
    description: 'Create a Slack reminder for a client or project and one responsible person. Supply the person’s Workflow ID, a due date, and a 24-hour reminder time in IST up to 23:45. Use Pending by default. Supply an optional Slack channel ID and display name, or omit both to use the default channel. This schedules Slack delivery on the due date and each day until completed.',
    inputSchema: reminderFields,
    run: async (user, body) => ({ reminder: await createReminder(user, body) }),
  },
  {
    name: 'update_task_reminder', title: 'Edit a task reminder', write: true, openWorld: true,
    description: 'Edit one reminder by exact ID. Supply only the fields to change. Set channelId to null to restore the default Slack destination. Changes to the due date, reminder time or assignee post an update to the saved Slack channel when the edit is saved. Times use 24-hour IST.',
    inputSchema: { reminderId: id, ...z.object(reminderFields).partial().shape },
    run: (user, { reminderId, ...body }) => updateReminder(user, reminderId, body, { partial: true }),
  },
  {
    name: 'set_task_reminder_status', title: 'Change a task reminder status', write: true,
    description: 'Mark a reminder Completed to stop future Slack reminders, or Pending to reopen it.',
    inputSchema: { reminderId: id, status: reminderStatus },
    run: async (user, { reminderId, status }) => ({ reminder: await setReminderStatus(user, reminderId, status) }),
  },
  {
    name: 'send_task_reminder_now', title: 'Send a reminder to Slack now', write: true, openWorld: true,
    description: 'Immediately send one pending reminder to its configured Slack channel. This counts as today’s scheduled delivery. Confirm with the user before sending an external message.',
    inputSchema: { reminderId: id },
    run: (user, { reminderId }) => sendReminder(user, reminderId),
  },
  {
    name: 'delete_task_reminder', title: 'Delete a task reminder', destructive: true,
    description: 'Super Admin with delete access only. Permanently remove one reminder by exact ID and stop its future deliveries. Confirm the individual reminder with the user before deleting it. Previous Slack messages remain in Slack.',
    inputSchema: { reminderId: id },
    run: (user, { reminderId }) => deleteReminder(user, reminderId),
  },
  {
    name: 'list_recurring_tasks', title: 'List recurring tasks',
    description: 'List recurring templates within your Workflow portfolio. Filter by client, project or assignee. Includes exact template IDs and current assignments.',
    inputSchema: { client: id.optional(), project: id.optional(), assignee: id.optional(), page, pageSize },
    run: async (user, query) => withTaskAutomation(await listRecurringTasks(user, query)),
  },
  ...['replace', 'add', 'remove'].map((mode) => ({
    name: mode === 'replace' ? 'update_recurring_task' : mode + '_recurring_assignee',
    title: mode + ' recurring task assignments', write: true,
    description: 'Change assignments on one recurring template by exact ID. Ask the user before changing assignments. Preserves master tasks, schedule and existing occurrences; future generated occurrences use the new assignments. Replace accepts an empty array to unassign everyone.',
    inputSchema: { templateId: id, assignees: mode === 'replace' ? ids : z.array(id).min(1).max(25) },
    run: (user, { templateId, assignees }) => updateRecurringAssignments(user, templateId, assignees, mode),
  })),
  {
    name: 'list_projects', title: 'List projects',
    description: 'List projects visible to the connected Workflow account, with client IDs and workload counts.',
    inputSchema: {},
    run: async (user) => ({ projects: await listProjects(user) }),
  },
  {
    name: 'list_master_tasks', title: 'Read project master tasks',
    description: 'Read visible project master tasks, assigned employees, frequencies, estimated hours, instructions and links. Filter by client, project or automation status: A automated, YTA yet to automate, N/A not applicable, or an empty string for blank.',
    inputSchema: { client: id.optional(), project: id.optional(), automation: z.enum(automationCodes).optional(), page, pageSize },
    run: listMasterTasks,
  },
  {
    name: 'list_master_task_assignees', title: 'List eligible master task employees',
    description: 'Find Workflow employee IDs by name or email for assigning tasks in a project you can edit.',
    inputSchema: { client: id, project: id },
    run: async (user, { client, project }) => ({ employees: await listMasterTaskAssignees(user, client, project) }),
  },
  {
    name: 'update_master_task_assignment', title: 'Assign an existing master task', write: true,
    description: 'Replace employee assignments on an existing master task by exact ID. Use employee account IDs. An empty list unassigns the task. Preserves frequency, hours, automation status, recurring templates and past work.',
    inputSchema: { client: id, project: id, masterTaskId: id, employeeIds: ids },
    run: async (user, { client, project, masterTaskId, employeeIds }) =>
      ({ masterTask: await assignMasterTask(user, client, project, masterTaskId, employeeIds) }),
  },
  {
    name: 'update_master_task_automation', title: 'Set master task automation status', write: true,
    description: 'Set automation status on an existing master task by exact ID. Use A for automated, YTA for yet to automate, N/A for not applicable, or an empty string to omit the status from Slack. Only changes automation status.',
    inputSchema: { client: id, project: id, masterTaskId: id, automationCode: z.enum(automationCodes) },
    run: async (user, { client, project, masterTaskId, automationCode }) =>
      ({ masterTask: await setMasterTaskAutomation(user, client, project, masterTaskId, automationCode) }),
  },
  {
    name: 'list_leave', title: 'Read employee leave',
    description: 'Super Admin only. Read employee leave records overlapping an inclusive IST date range, or today if dates are omitted. An empty end date on a returned record means ongoing leave.',
    inputSchema: { from: date.optional(), to: date.optional(), memberId: id.optional(), page, pageSize },
    run: listLeave,
  },
  {
    name: 'create_project', title: 'Create a Workflow project', write: true,
    description: 'Create a standalone project or add a project under an existing client you manage. First check list_projects for an existing project with the same name.',
    inputSchema: { name: z.string().trim().min(1).max(120), description: z.string().max(3000).optional(), client: id.optional() },
    run: async (user, { client, ...details }) => ({ project: await createProject(user, details, client) }),
  },
  {
    name: 'create_master_task', title: 'Add a project master task', write: true,
    description: 'Add a master task without creating a dated occurrence. Use frequency As needed for on-demand work. Enter time estimates in weeklyHours (for example 3 h weekly); omit it if the task has no separate allocation.',
    inputSchema: {
      client: id, project: id, title: z.string().trim().min(1).max(180), frequency: z.string().trim().min(1).max(100).optional(),
      weeklyHours: z.string().trim().max(100).optional(), executionDay: z.string().trim().max(100).optional(),
      notes: z.string().max(3000).optional(), responsibleUser: id.optional(), employeeIds: ids.optional(), automationCode: z.enum(automationCodes).optional(),
    },
    run: async (user, { client, project, automationCode, employeeIds, ...task }) => {
      const masterTask = await createMasterTask(user, client, project, {
        ...task, responsibleUsers: employeeIds, automationCode,
      });
      const [item] = await withMasterAssignees([masterTask.toObject()]);
      return { masterTask: { ...item, automationCode: codeForTask(masterTask) } };
    },
  },
  {
    name: 'create_work_distribution', title: 'Assign mandatory dated or recurring Daily Work', write: true,
    description: 'Assign existing project master tasks by exact ID to accessible employee accounts. One-time, every workday, weekly (1–6), or monthly (1–31). Date is the earliest start. Unfinished assignments carry forward. Sends one Slack message to the selected joined channel; notify=false saves without posting when the correct channel is not available. Obtain confirmation for target channel and ambiguous dates before writing.',
    inputSchema: { project: id, channelId:z.string().regex(/^[CG][A-Z0-9]{8,31}$/).optional(), notify:z.boolean().optional(), rows:z.array(z.object({workItemId:id,memberId:id,date,hours:z.number().min(0.01).max(24).nullable().optional(),priority:priority.optional(),recurrence:z.enum(['once','daily','weekly','monthly','unscheduled']).optional(),weekday:z.number().int().min(1).max(6).optional(),monthDay:z.number().int().min(1).max(31).optional(),skipWeekend:z.boolean().optional()})).min(1).max(40) },
    run: (user,{project,...body})=>confirmWorkDistribution(user,project,body),
  },
  {
    name: 'create_recurring_task', title: 'Create a recurring task template', write: true,
    description: 'Create a dated recurring template. Weekly needs a weekday (0 Sunday through 6 Saturday), monthly needs a day of the month, and semimonthly needs two dates. Semimonthly means twice per month. Omit assignees to leave the schedule unassigned. Provide masterItem to link an existing master task from the same project.',
    inputSchema: {
      client: id, project: id.optional(), masterItem: id.optional(), title: z.string().trim().min(1).max(230),
      assignees: ids.optional(), frequency: z.enum(['daily', 'weekly', 'monthly', 'semimonthly']),
      weekday: z.number().int().min(0).max(6).optional(),
      monthDay: z.number().int().min(1).max(31).optional(),
      monthDays: z.array(z.number().int().min(1).max(31)).length(2).optional(),
      startsOn: date.optional(), priority: priority.optional(), sop: z.string().max(3000).optional(),
      checklist: z.array(z.string().trim().min(1).max(300)).max(25).optional(),
    },
    run: (user, { startsOn, ...body }) => createRecurringTask(user, { ...body, startsOn: startsOn && dateValue(startsOn) }),
  },
  {
    name: 'list_tasks', title: 'List tasks',
    description: 'Read scheduled task occurrences. Dates filter scheduled due dates in India Standard Time and include both endpoints. Use the separate Daily Work tool for submitted work.',
    inputSchema: {
      scope: z.enum(['mine', 'all']).optional(), view: z.enum(['all', 'overdue', 'today', 'completed', 'open']).optional(),
      client: id.optional(), project: id.optional(), assignee: id.optional(), q: z.string().max(100).optional(),
      from: date.optional(), to: date.optional(), page, pageSize,
    },
    run: async (user, { from, to, ...query }) => withTaskAutomation(await listTasks(user, {
      scope: 'all', ...query,
      from: from && dateValue(from) + 'T00:00:00+05:30',
      to: to && dateValue(to) + 'T23:59:59.999+05:30',
    })),
  },
  {
    name: 'list_daily_work', title: 'Read Daily Work',
    description: 'Read Daily Work entries, hours, notes, incomplete reasons and linked master-task automation codes for an IST date or a range of up to 31 days. Filter by member, status or Daily Work project ID.',
    inputSchema: { date: date.optional(), from: date.optional(), to: date.optional(), memberId: id.optional(),
      projectId: id.optional(), status: z.enum(['complete', 'incomplete']).optional(), page, pageSize },
    run: listDailyWork,
  },
  {
    name: 'create_task', title: 'Create a one-time task', write: true,
    description: 'Create one scheduled Workflow task using a visible client/project ID and optional assignee IDs. Ask the user before creating work.',
    inputSchema: {
      title: z.string().trim().min(1).max(230), client: id, project: id.optional(), assignees: ids.optional(),
      dueDate: date, priority: priority.optional(), sop: z.string().max(3000).optional(),
    },
    run: async (user, body) => ({ task: await createTask(user, { ...body, dueDate: dateValue(body.dueDate) + 'T17:00:00+05:30' }) }),
  },
  {
    name: 'update_task', title: 'Update a task', write: true,
    description: 'Update one scheduled Workflow task. Omitted fields are preserved. Ask the user before changing work.',
    inputSchema: {
      taskId: id, title: z.string().trim().min(1).max(230).optional(), dueDate: date.optional(),
      status: status.optional(), priority: priority.optional(), assignees: ids.optional(), sop: z.string().max(3000).optional(),
    },
    run: async (user, { taskId, dueDate, ...body }) => {
      if (dueDate) body.dueDate = dateValue(dueDate) + 'T17:00:00+05:30';
      if (!Object.keys(body).length) throw new HttpError(400, 'Provide at least one field to update');
      return { task: await updateTask(user, taskId, body) };
    },
  },
  {
    name: 'delete_task', title: 'Remove one task occurrence', destructive: true,
    description: 'Super Admin only. Remove one scheduled task occurrence by exact ID using Workflow soft deletion. Ask the user to confirm the individual task before calling. Recurring schedules and Daily Work submissions are separate.',
    inputSchema: { taskId: id },
    run: (user, { taskId }) => deleteTask(user, taskId),
  },
  {
    name: 'preview_daily_work_cleanup', title: 'Preview Daily Work activity cleanup',
    description: 'Super Admin only. List saved Daily Work submissions targeted for removal by exact employee IDs and inclusive historical work dates in IST. Use the counts and dates to obtain the user’s explicit confirmation before deletion.',
    inputSchema: cleanupSelection,
    run: previewDailyWorkCleanup,
  },
  {
    name: 'delete_daily_work_activity', title: 'Remove historical Daily Work activity',
    destructive: true,
    description: 'Super Admin only. After preview_daily_work_cleanup and explicit user confirmation of the members and dates, remove those Daily Work submissions from active views. Requires a matching preview token. Workflow keeps a recovery copy. Scheduled tasks, recurring templates, and existing Slack posts are unaffected.',
    inputSchema: { ...cleanupSelection, confirmationToken: z.string().regex(/^[0-9a-f]{64}$/) },
    run: (user, { confirmationToken, ...selection }) => deleteDailyWorkActivity(user, selection, confirmationToken),
  },
];

function mcpServer(auth, resourceMetadataUrl) {
  const server = new McpServer({ name: 'gatp-workflow', version: '1.0.0' });
  for (const tool of tools) {
    const scope = tool.destructive ? DELETE : tool.write ? WRITE : READ;
    const securitySchemes = [{ type: 'oauth2', scopes: [scope] }];
    server.registerTool(tool.name, {
      title: tool.title, description: tool.description, inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: scope === READ, destructiveHint: !!tool.destructive, openWorldHint: !!tool.openWorld },
      _meta: { securitySchemes },
    }, async (args) => {
      if (!auth?.scopes.includes(scope)) {
        return {
          isError: true,
          content: [{ type: 'text', text: scope === DELETE ? 'Reconnect as a Super Admin and explicitly grant delete access.' :
            scope === WRITE ? 'Connect with read and write access to perform this action.' : 'Connect your Workflow account.' }],
          _meta: { 'mcp/www_authenticate': [`Bearer resource_metadata="${resourceMetadataUrl}", scope="${scope}", error="${auth ? 'insufficient_scope' : 'invalid_token'}"`] },
        };
      }
      try {
        const result = await tool.run(auth.extra.user, args);
        const payload = JSON.parse(JSON.stringify(result));
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      } catch (error) {
        const message = error.status && error.status < 500 ? error.message :
          error.name === 'VersionError' ? 'Task changed. Read it again before retrying.' : 'Workflow could not complete this operation.';
        if (!error.status && error.name !== 'VersionError') console.error('Workflow MCP tool failed', tool.name, error.name);
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    });
  }
  return server;
}

export function workflowMcpRouter() {
  const router = Router();
  const deploymentOrigin = process.env.WORKFLOW_MCP_ORIGIN ||
    (process.env.VERCEL_ENV === 'production' ? 'https://workflow.gatpsolutions.com' :
      process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  if (!deploymentOrigin) return router;
  const origin = new URL(deploymentOrigin).origin;
  const { router: oauth, provider, resource, resourceMetadataUrl } = createWorkflowOAuth(origin);
  const bearer = requireBearerAuth({ verifier: provider, requiredScopes: [READ], expectedResource: resource, resourceMetadataUrl });

  router.use(oauth);
  router.use('/api/mcp', (req, res, next) => {
    if (req.headers.origin && ![origin, 'https://chatgpt.com'].includes(req.headers.origin)) {
      return res.status(403).json({ error: 'MCP origin denied' });
    }
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/api/mcp', (req, res, next) => {
    if (req.headers.authorization) return bearer(req, res, next);
    next();
  }, ah(async (req, res) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = mcpServer(req.auth, resourceMetadataUrl);
    res.on('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }));
  router.all('/api/mcp', (_req, res) => res.set('Allow', 'POST').sendStatus(405));
  return router;
}
