import mongoose from 'mongoose';

const { Schema, model, Types } = mongoose;
const ref = (name) => ({ type: Types.ObjectId, ref: name });
const opts = { timestamps: true };
export const slackUserIdPattern = /^[UW][A-Z0-9]{1,63}$/;
export const userRoles = ['super_admin', 'manager', 'admin', 'hr', 'employee'];

/** One record per person. `role` is the global role; team-level roles live on TeamMembership. */
export const User = model('User', new Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  dailyReport: { type: new Schema({ enabled: Boolean, shiftStart: String, reminderAt: String }, { _id: false }), select: false },
  slackUserId: { type: String, select: false, match: slackUserIdPattern },
  googleSubject: { type: String, unique: true, sparse: true, select: false },
  passwordHash: { type: String, select: false },
  role: { type: String, enum: userRoles, default: 'employee' },
  title: String,
  directAssignmentsPaused: Boolean,
  reviewLead: ref('User'), // employee's completion reviewer; TL/admin work completes directly
  active: { type: Boolean, default: true },
  deletedAt: Date, // removed people keep their name on past tasks and logs
}, opts));

const sessionSchema = new Schema({ _id: String, user: ref('User'), email: String, expiresAt: Date });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
sessionSchema.index({ user: 1 });
export const AuthSession = model('AuthSession', sessionSchema);

const emailCodeSchema = new Schema({ _id: String, digest: String, nonce: String, expiresAt: Date, sentAt: Date, attempts: Number });
emailCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const EmailCode = model('EmailCode', emailCodeSchema);

const loginLimitSchema = new Schema({ _id: String, count: Number, expiresAt: Date });
loginLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const LoginLimit = model('LoginLimit', loginLimitSchema);

export const Team = model('Team', new Schema({
  name: { type: String, required: true, unique: true },
  description: String,
  color: { type: String, default: '#3b5bdb' },
  archived: { type: Boolean, default: false },
}, opts));

/** Many-to-many users <-> teams. Removing someone sets `removedAt`; other teams are untouched. */
const membershipSchema = new Schema({
  user: { ...ref('User'), required: true },
  team: { ...ref('Team'), required: true },
  teamRole: { type: String, enum: ['lead', 'member'], default: 'member' },
  removedAt: Date,
}, opts);
membershipSchema.index({ user: 1, team: 1 }, { unique: true });
export const TeamMembership = model('TeamMembership', membershipSchema, 'team_memberships');

export const Client = model('Client', new Schema({
  name: { type: String, required: true, trim: true },
  accountingId: { type: String, trim: true },
  standaloneProject: Boolean,
  contactName: String,
  contactEmail: String,
  contactPhone: String,
  status: { type: String, enum: ['active', 'onboarding', 'inactive'], default: 'active' },
  notes: String,
  emailMatches: [{ type: String, lowercase: true, trim: true }], // addresses or domains that identify this client's email
}, opts));

/** Separate project workspaces belonging to one existing client. */
const projectLinkSchema = new Schema({
  label: { type: String, required: true },
  url: { type: String, required: true },
  restricted: { type: Boolean, default: false },
}, { _id: false });
const projectContactSchema = new Schema({
  name: String, role: String, email: String, profileUrl: String,
}, { _id: false });
export const ClientProject = model('ClientProject', new Schema({
  client: { ...ref('Client'), required: true },
  referenceClient: ref('Client'),
  projectManager: new Schema({ name: String, user: ref('User'), accountVerified: Boolean }, { _id: false }),
  deletedAt: Date,
  name: { type: String, required: true, trim: true },
  description: String,
  businessType: String,
  website: String,
  contacts: [projectContactSchema],
  team: [projectContactSchema],
  scope: [String],
  excluded: [String],
  links: [projectLinkSchema],
  tools: [{ name: String, purpose: String, url: String }],
  automations: [String],
  quality: [{ title: String, items: [String] }],
  guarantees: [String],
  notes: String,
}, opts));
ClientProject.schema.index({ client: 1, name: 1 }, { unique: true });
ClientProject.schema.index({ 'projectManager.user': 1 });

const automationLinkSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  url: { type: String, required: true, maxlength: 2048 },
});
export const AutomationGroup = model('AutomationGroup', new Schema({
  _id: ref('ClientProject'),
  links: [automationLinkSchema],
}, opts), 'automation_groups');

/**
 * Who manages a client: a team, and the admins (managers/TLs) accountable for it.
 * Several admins can manage one client. Reassignment ends a row (`endedAt`) instead of
 * deleting it, so task and document history stays attached to the client.
 */
const assignmentSchema = new Schema({
  client: { ...ref('Client'), required: true },
  team: ref('Team'),
  admin: ref('User'),
  endedAt: Date,
}, opts);
export const ClientAssignment = model('ClientAssignment', assignmentSchema, 'client_assignments');

/**
 * Explicit per-employee client access. Team membership NEVER implies client access.
 * Optional `expiresAt` supports temporary access.
 */
const permissionSchema = new Schema({
  client: { ...ref('Client'), required: true },
  user: { ...ref('User'), required: true },
  level: { type: String, enum: ['view', 'work'], default: 'work' },
  grantedBy: ref('User'),
  expiresAt: Date,
  revokedAt: Date,
  revokedBy: ref('User'),
}, opts);
permissionSchema.index({ client: 1, user: 1 });
export const ClientPermission = model('ClientPermission', permissionSchema, 'client_permissions');

const projectPermissionSchema = new Schema({
  project: { ...ref('ClientProject'), required: true },
  user: { ...ref('User'), required: true },
  grantedBy: ref('User'),
}, opts);
projectPermissionSchema.index({ project: 1, user: 1 }, { unique: true });
projectPermissionSchema.index({ user: 1 });
export const ProjectPermission = model('ProjectPermission', projectPermissionSchema, 'project_permissions');

/** Admin asks to give client access to someone outside their own teams -> Super Admin approves. */
export const AccessRequest = model('AccessRequest', new Schema({
  client: { ...ref('Client'), required: true },
  user: { ...ref('User'), required: true },
  requestedBy: { ...ref('User'), required: true },
  expiresAt: Date,
  reason: String,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  decidedBy: ref('User'),
  decidedAt: Date,
}, opts), 'access_requests');

const checklistItem = new Schema({
  text: { type: String, required: true },
  done: { type: Boolean, default: false },
  doneBy: ref('User'),
  doneAt: Date,
});

/** Recurring work definition; the scheduler materialises Tasks from it. */
/** Project SOP/task register: one reference row per work item, not a dated task occurrence. */
const workLinkSchema = new Schema({
  label: { type: String, required: true, trim: true },
  url: { type: String, required: true, trim: true },
}, { _id: true });
const workItemSchema = new Schema({
  project: { ...ref('ClientProject'), required: true },
  client: { ...ref('Client'), required: true },
  title: { type: String, required: true, trim: true },
  sourceKey: String,
  category: String,
  responsible: String,
  responsibleUser: ref('User'),
  responsibleUsers: { type: [Schema.Types.ObjectId], ref: 'User', default: undefined },
  scheduledTemplate: ref('TaskTemplate'),
  weeklyHours: String,
  frequency: String,
  executionDay: String,
  software: String,
  automated: Boolean,
  automationStatus: Boolean,
  automationCodeOverride: String,
  reminder: String,
  notes: String,
  links: [workLinkSchema],
  active: { type: Boolean, default: true },
}, opts);
workItemSchema.index({ project: 1, sourceKey: 1 }, { unique: true, partialFilterExpression: { sourceKey: { $type: 'string' } } });
workItemSchema.index({ project: 1, title: 1 });
export const ProjectWorkItem = model('ProjectWorkItem', workItemSchema, 'project_work_items');
export const masterAssigneeIds = (item) => item?.responsibleUsers ??
  (item?.responsibleUser ? [item.responsibleUser] : []);

export const TaskTemplate = model('TaskTemplate', new Schema({
  project: ref('ClientProject'),
  masterItem: ref('ProjectWorkItem'),
  title: { type: String, required: true },
  client: { ...ref('Client'), required: true },
  team: ref('Team'),
  assignees: [ref('User')],
  reviewer: ref('User'),
  owner: ref('User'),
  frequency: { type: String, enum: ['daily', 'weekly', 'monthly', 'semimonthly'], required: true },
  weekday: { type: Number, min: 0, max: 6 },    // weekly: 0=Sun
  weekdays: [{ type: Number, min: 0, max: 6 }], // optional two or more days per week
  monthDays: [{ type: Number, min: 1, max: 31 }],
  importKey: { type: String, unique: true, sparse: true },
  monthDay: { type: Number, min: 1, max: 31 },  // monthly; dates beyond month end use the last day
  priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
  sop: String,
  checklist: [String],
  active: { type: Boolean, default: true },
  startsOn: { type: Date, default: Date.now },
  createdBy: ref('User'),
}, opts), 'task_templates');

const taskSchema = new Schema({
  project: ref('ClientProject'),
  masterItem: ref('ProjectWorkItem'),
  dailyWorkCustom: Boolean,
  title: { type: String, required: true },
  client: { ...ref('Client'), required: true },
  team: ref('Team'),
  assignees: [ref('User')],
  reviewer: ref('User'),
  owner: ref('User'), // single accountable person even when several are assigned
  dueDate: { type: Date, required: true },
  scheduledDate: Date, // original recurring slot, retained if the due date is moved
  status: { type: String, enum: ['todo', 'in_progress', 'waiting', 'pending_review', 'done', 'cancelled'], default: 'todo' },
  priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
  sop: String,
  checklist: [checklistItem],
  template: ref('TaskTemplate'),
  mailThread: ref('MailThread'),
  submittedAt: Date,
  submittedBy: ref('User'),
  reviewedAt: Date,
  reviewedBy: ref('User'),
  deletedAt: Date,
  completedAt: Date,
  completedBy: ref('User'),
  createdBy: ref('User'),
}, opts);
taskSchema.set('optimisticConcurrency', true);
taskSchema.index({ template: 1, dueDate: 1 }, { unique: true, partialFilterExpression: { template: { $exists: true } } });
taskSchema.index({ assignees: 1, dueDate: 1 });
taskSchema.index({ client: 1, dueDate: 1, _id: 1 });
taskSchema.index({ client: 1, project: 1, dueDate: 1, _id: 1 });
taskSchema.index({ client: 1, status: 1, completedAt: -1 });
export const Task = model('Task', taskSchema);

const auditSchema = new Schema({
  actor: ref('User'),
  action: { type: String, required: true },
  entity: String,
  entityId: Types.ObjectId,
  client: ref('Client'),
  project: ref('ClientProject'),
  summary: String,
}, { timestamps: { createdAt: true, updatedAt: false } });
export const ACTIVITY_RETENTION_SECONDS = 7 * 24 * 60 * 60;
auditSchema.index({ createdAt: 1 }, { expireAfterSeconds: ACTIVITY_RETENTION_SECONDS }); // purge activity only after 7 days
export const AuditLog = model('AuditLog', auditSchema, 'audit_logs');

/** Apply the 7-day retention to an existing MongoDB TTL index as well as new installs. */
export async function ensureActivityRetention() {
  const collection = AuditLog.collection;
  let indexes;
  try {
    indexes = await collection.listIndexes().toArray();
  } catch (err) {
    if (err.code === 26 || err.codeName === 'NamespaceNotFound') {
      await collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: ACTIVITY_RETENTION_SECONDS });
      return;
    }
    throw err;
  }
  const existing = indexes.find(i => Object.keys(i.key || {}).length === 1 && i.key.createdAt === 1);
  if (!existing) {
    await collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: ACTIVITY_RETENTION_SECONDS });
  } else if (existing.expireAfterSeconds !== ACTIVITY_RETENTION_SECONDS) {
    await mongoose.connection.db.command({ collMod: collection.collectionName, index: { name: existing.name, expireAfterSeconds: ACTIVITY_RETENTION_SECONDS } });
  }
}

