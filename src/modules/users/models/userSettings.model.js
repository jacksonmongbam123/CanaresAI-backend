import mongoose, { Schema } from 'mongoose';

const userSettingsSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    theme: { type: String, enum: ['light', 'dark', 'system'], default: 'system' },
    aiVoicePersona: { type: String, default: 'Kore' },
    recordingConsentDisclosure: { type: Boolean, default: true },
    dataRetentionDays: { type: Number, default: 90 },
    defaultCalendarTimezone: { type: String, default: 'UTC' },
  },
  { timestamps: true }
);

export const UserSettingsModel =
  mongoose.models.UserSettings || mongoose.model('UserSettings', userSettingsSchema, 'userSettings');
