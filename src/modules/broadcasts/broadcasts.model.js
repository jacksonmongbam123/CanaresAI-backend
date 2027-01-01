import mongoose, { Schema } from 'mongoose';

/** One message to many of the user's own contacts, by WhatsApp and/or phone call. */
const broadcastSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['reminder', 'event', 'task', 'note', 'invitation', 'pitch'], required: true },
    message: { type: String, required: true },
    via: { type: [String], default: ['whatsapp'] },
    scheduledAtUtc: { type: Date, required: true },
    status: { type: String, enum: ['scheduled', 'sending', 'done', 'cancelled'], default: 'scheduled', index: true },
    // { name, phoneNumber, whatsapp: null|'sent'|error text, call: the same, message?: own words (Excel upload) }
    recipients: { type: [Schema.Types.Mixed], default: [] },
  },
  { timestamps: true }
);

export const BroadcastModel = mongoose.models.Broadcast || mongoose.model('Broadcast', broadcastSchema, 'broadcasts');
