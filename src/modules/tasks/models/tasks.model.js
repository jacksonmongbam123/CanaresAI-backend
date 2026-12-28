import mongoose, { Schema } from 'mongoose';

const taskSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 240 },
    description: { type: String, default: '', maxlength: 5000 },
    status: {
      type: String,
      enum: ['open', 'in_progress', 'review', 'completed', 'cancelled'],
      default: 'open',
      index: true,
    },
    priority: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
    dueAtUtc: { type: Date, default: null, index: true },
    completedAt: { type: Date, default: null },
    // Null for a top-level task; set to make this a subtask of another task
    // owned by the same user. One level deep only — a subtask's own
    // parentTaskId is never another subtask, kept simple on purpose (see
    // tasks.service.js#create).
    parentTaskId: { type: Schema.Types.ObjectId, ref: 'Task', default: null, index: true },
  },
  { timestamps: true }
);
taskSchema.index({ userId: 1, status: 1, dueAtUtc: 1 });
taskSchema.index({ userId: 1, parentTaskId: 1 });

export const TaskModel = mongoose.models.Task || mongoose.model('Task', taskSchema, 'tasks');
