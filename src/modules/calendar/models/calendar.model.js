import mongoose, { Schema } from 'mongoose';

const calendarConnectionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    provider: { type: String, enum: ['google'], default: 'google' },
    accountEmail: { type: String, default: null },
    encryptedRefreshToken: { type: String, required: true },
    accessToken: { type: String, default: null },
    accessTokenExpiresAt: { type: Date, default: null },
    syncToken: { type: String, default: null },
    status: { type: String, enum: ['active', 'revoked', 'expired'], default: 'active' },
    lastSyncedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
calendarConnectionSchema.index({ userId: 1, provider: 1 }, { unique: true });

const calendarEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    startAt: { type: Date, required: true, index: true },
    endAt: { type: Date, required: true },
    timezone: { type: String, default: 'UTC' },
    source: { type: String, enum: ['internal', 'google'], default: 'internal' },
    externalEventId: { type: String, default: null },
    recurrenceRule: { type: String, default: null },
    exceptions: [{ type: Date }],
    status: { type: String, enum: ['confirmed', 'cancelled'], default: 'confirmed' },
    // Set once the "starting soon" notification has gone out for the current
    // startAt value; cleared (null) whenever startAt changes so a reschedule
    // gets its own reminder. See event-reminder.worker.js. Recurrence is
    // handed off to Google rather than expanded locally (see createEvent),
    // so only the stored occurrence's own startAt is ever reminded about.
    reminderSentAt: { type: Date, default: null },
    // "Get a call back": ring the user's mobile before the event starts.
    callEscalationEnabled: { type: Boolean, default: true },
  },
  { timestamps: true }
);
calendarEventSchema.index({ userId: 1, startAt: 1 });

const calendarSyncLogSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    connectionId: { type: Schema.Types.ObjectId, ref: 'CalendarConnection', required: true },
    status: { type: String, enum: ['started', 'completed', 'failed'], default: 'started' },
    eventsPulled: { type: Number, default: 0 },
    eventsPushed: { type: Number, default: 0 },
    errorMessage: { type: String, default: null },
  },
  { timestamps: true }
);

export const CalendarConnectionModel =
  mongoose.models.CalendarConnection ||
  mongoose.model('CalendarConnection', calendarConnectionSchema, 'calendarConnections');
export const CalendarEventModel =
  mongoose.models.CalendarEvent ||
  mongoose.model('CalendarEvent', calendarEventSchema, 'calendarEvents');
export const CalendarSyncLogModel =
  mongoose.models.CalendarSyncLog ||
  mongoose.model('CalendarSyncLog', calendarSyncLogSchema, 'calendarSyncLogs');
