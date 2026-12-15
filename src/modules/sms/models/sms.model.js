import mongoose, { Schema } from 'mongoose';

const smsMessageSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    direction: { type: String, enum: ['inbound', 'outbound'], required: true },
    fromNumber: { type: String, required: true },
    toNumber: { type: String, required: true },
    body: { type: String, default: '' },
    providerMessageId: { type: String, default: null },
    status: {
      type: String,
      enum: ['queued', 'sent', 'delivered', 'received', 'failed'],
      default: 'queued',
    },
    errorMessage: { type: String, default: null },
  },
  { timestamps: true }
);

smsMessageSchema.index(
  { providerMessageId: 1 },
  { unique: true, partialFilterExpression: { providerMessageId: { $type: 'string' } } }
);
smsMessageSchema.index({ userId: 1, createdAt: -1 });

export const SmsMessageModel = mongoose.models.SmsMessage || mongoose.model('SmsMessage', smsMessageSchema, 'smsMessages');
