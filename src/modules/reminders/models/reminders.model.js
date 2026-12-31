import mongoose, { Schema } from 'mongoose';

const reminderSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, required: true, trim: true },
    rawNaturalText: { type: String, default: null },
    // Lets the Reminders tab group bill-type reminders (EMI/loan instalments,
    // insurance premiums, utility bills) apart from everyday reminders.
    // Defaults to 'general' so every pre-existing reminder keeps behaving the
    // same, and is set either from the "New reminder" form's category picker
    // or inferred by Gemini when the reminder is parsed from natural text.
    category: {
      type: String,
      enum: ['general', 'emi', 'insurance', 'utility'],
      default: 'general',
      index: true,
    },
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
    // The daily call of a 90-day Planner plan: it reads that day's to-dos and stops after endDate.
    planner: { type: Boolean, default: false },
    endDate: { type: String, default: null },
    // Id of the Google Calendar event mirroring this reminder, when one exists
    googleEventId: { type: String, default: null },
    // 'self' (default): the existing behaviour — push/in-app notification (and
    // optional call-escalation) to the user who created the reminder.
    // 'whatsapp': "remind <person> to ..." — at the scheduled time this instead
    // sends a WhatsApp message to recipientPhoneNumber, so the reminder reaches
    // someone other than the user (see reminder.worker.js). Always delivered
    // over the Twilio WhatsApp provider specifically, not Meta's (the business's
    // other, main WhatsApp number) — see whatsapp-provider.js. Call-escalation is
    // meaningless for this channel (there is no "did the user read it" to escalate
    // on) and is forced off in remindersService.create/update.
    deliveryChannel: { type: String, enum: ['self', 'whatsapp'], default: 'self' },
    // Display name only (e.g. "Jackson") — resolved from the user's saved
    // contacts by the agent's contacts.list tool before calling reminders.create.
    // Not used to look anything up; purely for showing "Reminder to Jackson" in
    // the UI and in the owner's own confirmation/failure notifications.
    recipientName: { type: String, default: null, trim: true },
    // Digits-only phone number (with country code) the WhatsApp message is sent
    // to when deliveryChannel is 'whatsapp'. Required in that case — enforced in
    // remindersService.create, not here, so the in-memory store (no schema
    // validation) behaves the same as Mongo.
    recipientPhoneNumber: { type: String, default: null, trim: true },
    // Ring the user's own phone at the reminder time and read it out. On for every
    // new reminder to yourself (remindersService.create); switchable per reminder.
    callEscalationEnabled: { type: Boolean, default: false },
    escalationDelaySeconds: { type: Number, default: 60, min: 10, max: 3600 },
    // Per-occurrence state, reset to 'none' whenever a fresh occurrence is scheduled
    // (see scheduleReminderJob): 'scheduled' once the escalation check is queued,
    // 'called' once the call was placed, 'skipped' if it wasn't needed or couldn't be
    // placed (already read, feature off by the time it fired, no phone number on file).
    escalationStatus: {
      type: String,
      enum: ['none', 'scheduled', 'called', 'skipped'],
      default: 'none',
    },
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
