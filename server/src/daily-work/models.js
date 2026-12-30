import mongoose from 'mongoose';
import { ensureReviewCatalog } from './budgets.js';

const { Schema } = mongoose;
const timestamps = { timestamps: true };
const text = { type: String, required: true };
const hours = { type: Number, min: 0, max: 24 };
const options = { ...timestamps, optimisticConcurrency: true };

const projectSchema = new Schema({
  name: text,
  clientId: text,
  workflowProjectId: String,
  archived: { type: Boolean, default: false },
}, timestamps);
projectSchema.index({ clientId: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

const catalogSchema = new Schema({
  projectId: text,
  title: text,
  description: String,
  hours: { type: Number, min: 0, max: 744 },
  period: { type: String, enum: ['daily', 'weekly', 'monthly'], default: 'daily' },
  archived: { type: Boolean, default: false },
}, timestamps);
catalogSchema.index({ projectId: 1, title: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

const assignmentSchema = new Schema({
  _id: String,
  projectId: text,
  memberId: text,
  hours,
}, timestamps);
assignmentSchema.index({ memberId: 1 });

const memberSchema = new Schema({
  _id: String,
  enrolled: { type: Boolean, default: true },
  shift: { type: String, enum: ['morning', 'afternoon'], default: 'morning' },
  reportFrom: String,
  hubstaffUserId: String,
  hubstaffAccess: { type: Boolean, default: false },
}, timestamps);

const leaveSchema = new Schema({
  _id: String, memberId: text, date: text, period: Boolean, through: String, source: String,
}, timestamps);
leaveSchema.index({ memberId: 1 }, {
  unique: true,
  partialFilterExpression: { period: true, through: { $type: 'null' } },
});
leaveSchema.index({ date: 1, memberId: 1 });

const entry = new Schema({
  projectId: text,
  clientId: text,
  projectName: text,
  catalogId: String,
  workflowTaskId: String,
  workflowStatus: String,
  workItemId: String,
  planId: String,
  assignedByName: String,
  title: text,
  description: String,
  note: { type: String, maxlength: 500 },
  incompleteReason: { type: String, maxlength: 500 },
  hours: { ...hours, required: true },
  priority: { type: String, enum: ['low', 'normal', 'high'], required: true },
  status: { type: String, enum: ['incomplete', 'complete'], required: true },
});
// Date-specific management assignments are separate from master tasks and submitted work.
const plannedWorkSchema = new Schema({
  _id: String,
  memberId: text, memberName: text, date: text,
  projectId: text, workflowProjectId: text, clientId: text, projectName: text,
  workItemId: text, title: text, description: String,
  hours: { type: Number, min: 0, max: 24, default: null },
  priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
  assignedBy: text, assignedByName: text, assignedByRole: String,
  channelId: {type:String,default:''}, channelName: String,
  recurrence: { type: String, enum: ['once', 'daily', 'weekly', 'monthly','unscheduled'], default: 'once' },
  weekday: Number, monthDay: Number, skipWeekend: Boolean, seriesId: String,
  completedDate: String, completedBy: String, supersededAt: Date,
  delivery: { type: String, enum: ['pending', 'sending', 'sent', 'failed', 'uncertain', 'scheduled', 'unconfigured', 'suppressed'], default: 'pending' },
  deliveryAt: Date, slackTs: String,
}, timestamps);
plannedWorkSchema.index({ memberId: 1, date: 1 });
plannedWorkSchema.index({ workflowProjectId: 1, date: 1 });
plannedWorkSchema.index({ seriesId: 1, date: 1 });
const distributionChannelSchema = new Schema({
  _id: String, name: text, createdBy: text,
}, timestamps);

const submissionSchema = new Schema({
  _id: String,
  memberId: text,
  memberName: text,
  date: text,
  entries: [entry],
  slackChannel: String,
  slackTs: String,
  firstSlackSentAt: Date,
  delivery: { type: String, enum: ['pending', 'sending', 'sent', 'skipped', 'failed', 'uncertain'] },
  deliveryAt: Date,
  deliveryAfter: Date,
  distributionSlackPending: Boolean,
}, options);
submissionSchema.index({ date: 1, memberId: 1 });
submissionSchema.index({ memberId: 1, date: 1 });
submissionSchema.index({ 'entries.projectId': 1, date: 1 });
submissionSchema.index({ delivery: 1, deliveryAfter: 1 });

const distributionSlackSchema = new Schema({
  _id: String, submissionId: text, channelId: text, channelName: String,
  planIds: [String], text: text, hash: text, slackTs: String,
  state: {type:String,enum:['pending','sending','sent','failed','uncertain','skipped'],required:true},
  deliveryAfter: Date, deliveryAt: Date,
}, timestamps);
distributionSlackSchema.index({state:1,deliveryAfter:1});
distributionSlackSchema.index({submissionId:1});
const submissionArchiveSchema = new Schema({
  cleanupId: { type: String, required: true, index: true },
  actor: Schema.Types.ObjectId,
  archivedAt: Date,
  submission: { type: Schema.Types.Mixed, required: true },
});

export const sharedBudgetId = 'shared-project-budgets';

export async function withBudgetTransaction(models, update) {
  await models.BudgetRevision.updateOne({ _id: sharedBudgetId }, { $setOnInsert: { revision: 0 } }, { upsert: true })
    .catch((error) => { if (error.code !== 11000) throw error; });
  return models.Submission.db.transaction(async (session) => {
    // Serialize changes that can consume the same project budget.
    await models.BudgetRevision.updateOne({ _id: sharedBudgetId }, { $inc: { revision: 1 } }, { session });
    return update(session);
  });
}

const reportSchema = new Schema({ _id: String, state: text, startedAt: Date, expiresAt: Date });
reportSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const statusReminderSchema = new Schema({
  _id: String,
  name: { ...text, maxlength: 80 },
  time: text,
  enabled: { type: Boolean, required: true },
  message: { ...text, maxlength: 1000 },
  deletedAt: Date,
  scheduleRevision: Number,
}, timestamps);

const shortfallSettingSchema = new Schema({
  _id: String,
  enabled: { type: Boolean, required: true },
  minimumHours: { type: Number, min: 0.01, max: 24, required: true },
  recipientId: { type: String, default: null },
  excludeLeave: { type: Boolean, required: true },
  excludeManagement: { type: Boolean, required: true },
}, timestamps);

const holidaySchema = new Schema({
  _id: String, name: { type: String, maxlength: 100 }, deleted: { type: Boolean, default: false },
}, timestamps);

const autoLeaveSettingSchema = new Schema({
  _id: String, enabled: Boolean, channelId: String, sourceId: String, time: String,
  nameMappings: [{ _id: false, id: String, zohoName: String, employeeNumber: String }],
}, timestamps);
const autoLeaveRunSchema = new Schema({
  _id: String, runId: String, leaseUntil: Date, slots: [String], state: String,
  lastAttemptAt: Date, lastSuccessAt: Date, error: String,
  matched: [{ _id: false, id: String, name: String }], unmatched: [String],
}, timestamps);
autoLeaveRunSchema.index({ lastSuccessAt: -1 });

const budgetRevisionSchema = new Schema({ _id: String, revision: Number });
const catalogInitialization = new WeakMap();

let dedicated;
let dedicatedUri;
export async function dailyDatabase() {
  const uri = process.env.DAILY_WORK_MONGODB_URI;
  const dbName = process.env.DAILY_WORK_DB_NAME || 'workflow_daily_work';
  if (dbName === mongoose.connection.name) throw new Error('Daily Work requires a different database name');
  if (uri && (!dedicated || dedicatedUri !== uri)) {
    dedicatedUri = uri;
    const connection = mongoose.createConnection(uri, { dbName, serverSelectionTimeoutMS: 5000 });
    dedicated = connection.asPromise().catch(async (error) => {
      dedicated = undefined;
      await connection.destroy().catch(() => {});
      throw error;
    });
  }
  return uri ? await dedicated : mongoose.connection.useDb(dbName, { useCache: true });
}

export async function dailyModels() {
  const db = await dailyDatabase();
  function model(name, schema, collection) {
    return db.models[name] || db.model(name, schema, collection);
  }
  const models = {
    Project: model('DailyProject', projectSchema, 'projects'),
    CatalogTask: model('DailyCatalogTask', catalogSchema, 'task_catalog'),
    Assignment: model('DailyAssignment', assignmentSchema, 'work_distribution'),
    BudgetRevision: model('DailyBudgetRevision', budgetRevisionSchema, 'budget_revisions'),
    Member: model('DailyMember', memberSchema, 'members'),
    Leave: model('DailyLeave', leaveSchema, 'leave'),
    Holiday: model('DailyHoliday', holidaySchema, 'holidays'),
    AutoLeaveSetting: model('AutoLeaveSetting', autoLeaveSettingSchema, 'auto_leave_settings'),
    AutoLeaveRun: model('AutoLeaveRun', autoLeaveRunSchema, 'auto_leave_runs'),
    Submission: model('DailySubmission', submissionSchema, 'daily_submissions'),
    PlannedWork: model('DailyPlannedWork', plannedWorkSchema, 'planned_work'),
    DistributionSlack: model('DistributionSlack', distributionSlackSchema, 'distribution_slack_deliveries'),
    DistributionChannel: model('DistributionChannel', distributionChannelSchema, 'distribution_channels'),
    SubmissionArchive: model('DailySubmissionArchive', submissionArchiveSchema, 'daily_submission_archive'),
    Report: model('DailySlackReport', reportSchema, 'slack_report_runs'),
    StatusReminder: model('DailyStatusReminder', statusReminderSchema, 'status_reminders'),
    ShortfallSetting: model('DailyShortfallSetting', shortfallSettingSchema, 'shortfall_settings'),
  };
  await Promise.all(Object.values(models).map((item) => item.init()));
  if (!catalogInitialization.has(db)) {
    const prepare = Promise.all([
      models.CatalogTask.updateMany({ period: { $exists: false } }, { $set: { period: 'daily' } }, { timestamps: false }),
      models.Project.find().select('_id').lean().then((projects) => ensureReviewCatalog(models, projects)),
    ])
      .catch((error) => { catalogInitialization.delete(db); throw error; });
    catalogInitialization.set(db, prepare);
  }
  await catalogInitialization.get(db);
  return models;
}
