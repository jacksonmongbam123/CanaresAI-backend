import mongoose, { Schema } from 'mongoose';

const notificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: {
      type: String,
      // 'reminder_created' fires once, right when a reminder is scheduled (any
      // source — the app's own UI or the AI agent), carrying the native-alarm
      // metadata the frontend needs to open the device's own Clock app. It is
      // deliberately its own type rather than reusing 'reminder' (which still
      // means only "a reminder is now due") so the two can never be confused
      // by a title/body substring match the way a reused type and a
      // similar-looking title could be — see reminders.tools.js /
      // reminders.service.js for where this is dispatched.
      // 'morning_briefing' is the once-a-day digest (see
      // morning-briefing.worker.js) — its own type for the same reason.
      enum: [
        'reminder',
        'reminder_created',
        'document',
        'ocr',
        'call',
        'calendar',
        'system',
        'morning_briefing',
      ],
      required: true,
    },
    title: { type: String, required: true },
    body: { type: String, required: true },
    readAt: { type: Date, default: null },
    idempotencyKey: { type: String, required: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);
notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index({ userId: 1, idempotencyKey: 1 }, { unique: true });

const notificationDeliverySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    notificationId: { type: Schema.Types.ObjectId, ref: 'Notification', required: true },
    channel: { type: String, enum: ['in_app', 'email', 'push'], required: true },
    status: { type: String, enum: ['queued', 'delivered', 'failed'], default: 'queued' },
    deliveredAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const notificationPreferenceSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    inAppEnabled: { type: Boolean, default: true },
    emailEnabled: { type: Boolean, default: true },
    // Off until the person switches it on.
    pushEnabled: { type: Boolean, default: false },
    // Set only when the person switches push off themselves.
    pushOptedOut: { type: Boolean, default: false },
    // Per-category push toggles. Default true so an existing pushEnabled
    // user keeps getting everything they already get today — these only
    // narrow, on request, what pushEnabled already turned on.
    reminderEnabled: { type: Boolean, default: true },
    calendarEnabled: { type: Boolean, default: true },
    callEnabled: { type: Boolean, default: true },
    // WhatsApp copies of the user's own reminders, bills and events.
    whatsappEnabled: { type: Boolean, default: true },
    // Android can't have its sound/vibration changed per-notification once a
    // channel exists (see ANDROID_NOTIFICATION_CHANNELS) — these only govern
    // the in-app alert shown while the app is in the foreground
    // (NotificationAlerts.tsx's notification handler). Still worth storing
    // and returning here rather than only in device storage, since a person
    // may use the app on more than one device.
    soundEnabled: { type: Boolean, default: true },
    vibrationEnabled: { type: Boolean, default: true },
    quietHoursStart: { type: String, default: null },
    quietHoursEnd: { type: String, default: null },
    // Daily digest of today's reminders/events/tasks (see
    // morning-briefing.worker.js). Off by default — opt-in, like call
    // escalation. Time is "HH:mm" in the user's own IANA timezone.
    // LastSentDate ("YYYY-MM-DD", also in the user's own timezone) is how the
    // poll avoids sending the same day's briefing twice.
    morningBriefingEnabled: { type: Boolean, default: false },
    morningBriefingTime: { type: String, default: '07:00' },
    morningBriefingLastSentDate: { type: String, default: null },
  },
  { timestamps: true }
);

// One row per installed app (an Expo push token). `token` is the unique key
// rather than `{ userId, token }` — a device belongs to whoever most recently
// logged in on it, so re-registering under a different account rebinds it
// instead of leaving a stale duplicate pointed at the old user.
const devicePushTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    token: { type: String, required: true, unique: true },
    platform: { type: String, enum: ['ios', 'android', 'web'], default: 'android' },
  },
  { timestamps: true }
);

export const NotificationModel =
  mongoose.models.Notification || mongoose.model('Notification', notificationSchema, 'notifications');
export const NotificationDeliveryModel =
  mongoose.models.NotificationDelivery ||
  mongoose.model('NotificationDelivery', notificationDeliverySchema, 'notificationDeliveries');
export const NotificationPreferenceModel =
  mongoose.models.NotificationPreference ||
  mongoose.model('NotificationPreference', notificationPreferenceSchema, 'notificationPreferences');
export const DevicePushTokenModel =
  mongoose.models.DevicePushToken ||
  mongoose.model('DevicePushToken', devicePushTokenSchema, 'devicePushTokens');
