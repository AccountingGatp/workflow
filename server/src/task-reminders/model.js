import mongoose from 'mongoose';

const { Schema, model, Types } = mongoose;
export const reminderStatuses = ['pending', 'in_progress', 'completed'];

/** Manager-set Slack reminders. Independent of Workflow tasks and Daily Work. */
const schema = new Schema({
  client: { type: String, required: true },
  task: { type: String, required: true },
  assignee: { type: Types.ObjectId, ref: 'User', required: true },
  dueDate: { type: String, required: true }, // YYYY-MM-DD in IST
  remindAt: { type: String, required: true }, // HH:mm in IST
  channelId: String,
  channelName: { type: String, maxlength: 80 },
  status: { type: String, enum: reminderStatuses, default: 'pending' },
  createdBy: { type: Types.ObjectId, ref: 'User', required: true },
  lastRunOn: { type: String, default: null }, // IST date of the latest reminder; stops a second one that day
  delivery: { type: String, enum: ['sending', 'sent', 'failed', 'uncertain'] },
  deliveryAt: Date,
}, { timestamps: true });
schema.index({ status: 1, dueDate: 1 });
schema.index({ createdBy: 1 });

export const TaskReminder = model('TaskReminder', schema, 'task_reminders');
