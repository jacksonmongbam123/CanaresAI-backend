import mongoose, { Schema } from 'mongoose';

/**
 * The phone that carries the user's own SIM, once its app has been set up to
 * report what happens to calls on that SIM. One per account. The app holds a
 * token that can do exactly one thing — report a call event for this user —
 * so nothing that can read the user's data ever has to live in the phone's
 * background receiver. Only the token's hash is stored.
 */
const personalCallDeviceSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    tokenHash: { type: String, required: true, unique: true },
    label: { type: String, default: null },
    platform: { type: String, default: 'android' },
    lastEventAt: { type: Date, default: null },
  },
  { timestamps: true }
);

/**
 * One call on the user's own SIM, as their phone reported it, plus what the
 * assistant did about it. `deviceEventId` is minted on the phone, so a report
 * retried after a dropped connection is recognised and not acted on twice.
 */
const personalCallEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    deviceEventId: { type: String, required: true },
    // missed: rang out unanswered. declined: the user rejected it. Calls the
    // user answered or dialled are reported by the phone as well, but only
    // cancel a pending callback and are never stored.
    type: { type: String, enum: ['missed', 'declined'], required: true },
    phoneNumber: { type: String, default: null },
    occurredAt: { type: Date, required: true },
    callbackStatus: {
      type: String,
      enum: ['none', 'scheduled', 'placed', 'skipped', 'cancelled', 'failed'],
      default: 'none',
    },
    // Why it was skipped/cancelled/failed, as a short machine-readable word.
    callbackReason: { type: String, default: null },
    callbackDueAt: { type: Date, default: null },
    callbackCallId: { type: Schema.Types.ObjectId, ref: 'Call', default: null },
  },
  { timestamps: true }
);
personalCallEventSchema.index({ userId: 1, deviceEventId: 1 }, { unique: true });
personalCallEventSchema.index({ userId: 1, createdAt: -1 });

export const PersonalCallDeviceModel =
  mongoose.models.PersonalCallDevice ||
  mongoose.model('PersonalCallDevice', personalCallDeviceSchema, 'personalCallDevices');
export const PersonalCallEventModel =
  mongoose.models.PersonalCallEvent ||
  mongoose.model('PersonalCallEvent', personalCallEventSchema, 'personalCallEvents');
