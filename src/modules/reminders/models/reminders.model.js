import mongoose, { Schema } from 'mongoose';

const reminderSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, trim: true },
    rawNaturalText: { type: String, default: null },
    scheduledAtUtc: { type: Date, required: true, index: true },
    nextRunAt: { type: Date, default: null },
    timezone: { type: String, default: 'UTC' },
    recurrenceRule: { type: String, enum: ['none', 'daily', 'weekly', 'monthly'], default: 'none' },
    status: {
      type: String,
      enum: ['scheduled', 'triggered', 'completed', 'cancelled'],
      default: 'scheduled',
      index: true,
    },
    completedAt: { type: Date, default: null },
    // Id of the Google Calendar event mirroring this reminder, when one exists
    googleEventId: { type: String, default: null },
  },
  { timestamps: true }
);
reminderSchema.index({ status: 1, nextRunAt: 1 });
reminderSchema.index({ userId: 1, createdAt: -1 });

const reminderOccurrenceSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    reminderId: { type: Schema.Types.ObjectId, ref: 'Reminder', required: true, index: true },
    occurrenceKey: { type: String, required: true, unique: true },
    dueAtUtc: { type: Date, required: true },
    status: {
      type: String,
      enum: ['pending', 'dispatched', 'cancelled'],
      default: 'pending',
    },
    dispatchedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export const ReminderModel =
  mongoose.models.Reminder || mongoose.model('Reminder', reminderSchema, 'reminders');
export const ReminderOccurrenceModel =
  mongoose.models.ReminderOccurrence ||
  mongoose.model('ReminderOccurrence', reminderOccurrenceSchema, 'reminderOccurrences');
