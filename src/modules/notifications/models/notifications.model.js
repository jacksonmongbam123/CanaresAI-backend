import mongoose, { Schema } from 'mongoose';

const notificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    type: {
      type: String,
      enum: ['reminder', 'document', 'ocr', 'call', 'calendar', 'system'],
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
    pushEnabled: { type: Boolean, default: false },
    quietHoursStart: { type: String, default: null },
    quietHoursEnd: { type: String, default: null },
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
