import mongoose, { Schema } from 'mongoose';

/**
 * One thread per customer phone number. The business has a single WhatsApp
 * number, so conversations are owned by the business rather than by an app
 * user; ownerUserId records which account the assistant replies on behalf of.
 */
const whatsappConversationSchema = new Schema(
  {
    ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    // E.164 without the leading +, exactly as Meta sends it.
    customerPhone: { type: String, required: true, unique: true, index: true },
    customerName: { type: String, default: null },
    // Which WhatsApp number/API this conversation lives on — set once, from
    // whichever webhook (or sendMessage call) first created it, and never
    // changed afterwards: a customer's conversation stays on the channel they
    // actually messaged, so replies always go out the same way they came in.
    // 'meta' is the default so every conversation that existed before Twilio
    // WhatsApp support was added keeps behaving exactly as it did.
    provider: { type: String, enum: ['meta', 'twilio'], default: 'meta' },
    lastInboundAt: { type: Date, default: null },
    lastOutboundAt: { type: Date, default: null },
    lastMessagePreview: { type: String, default: '' },
    unreadCount: { type: Number, default: 0 },
    autoReplyEnabled: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const whatsappMessageSchema = new Schema(
  {
    // Carried on every message as well as the thread, so a message can never
    // be read through a query that forgets to join its conversation.
    ownerUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    conversationId: { type: Schema.Types.ObjectId, ref: 'WhatsappConversation', required: true, index: true },
    customerPhone: { type: String, required: true, index: true },
    direction: { type: String, enum: ['inbound', 'outbound'], required: true },
    // Meta's own id. Unique so a redelivered webhook cannot duplicate a message.
    waMessageId: { type: String, default: null },
    type: { type: String, default: 'text' },
    body: { type: String, default: '' },
    status: {
      type: String,
      enum: ['received', 'queued', 'sent', 'delivered', 'read', 'failed'],
      default: 'received',
    },
    errorMessage: { type: String, default: null },
    // True when the assistant wrote this rather than a person.
    generated: { type: Boolean, default: false },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Meta retries webhooks, so the same message can arrive more than once.
whatsappMessageSchema.index(
  { waMessageId: 1 },
  { unique: true, partialFilterExpression: { waMessageId: { $type: 'string' } } }
);
whatsappMessageSchema.index({ ownerUserId: 1, customerPhone: 1, createdAt: -1 });
whatsappConversationSchema.index({ ownerUserId: 1, updatedAt: -1 });

export const WhatsappConversationModel =
  mongoose.models.WhatsappConversation ||
  mongoose.model('WhatsappConversation', whatsappConversationSchema);

export const WhatsappMessageModel =
  mongoose.models.WhatsappMessage || mongoose.model('WhatsappMessage', whatsappMessageSchema);
