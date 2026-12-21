import mongoose, { Schema } from 'mongoose';

const callSettingsSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    assistantEnabled: { type: Boolean, default: true },
    assignedPhoneNumber: { type: String, default: null },
    greetingMessage: {
      type: String,
      default: 'Hello, the user is currently unavailable. This call may be recorded. How can I assist you?',
    },
    recordingConsentRequired: { type: Boolean, default: true },
    // true: the assistant holds a spoken conversation. false: greet and record a message.
    conversationMode: { type: Boolean, default: true },
    // 'gather': Twilio <Gather> speech-to-text, one HTTP round trip per turn (default,
    // works with no extra setup). 'relay': Twilio Conversation Relay over a WebSocket —
    // lower latency, needs TWILIO_RELAY_WS_URL reachable from Twilio.
    voiceEngine: { type: String, enum: ['gather', 'relay'], default: 'gather' },
    availabilityMode: {
      type: String,
      enum: ['always_ai', 'when_busy', 'outside_hours', 'disabled'],
      default: 'when_busy',
    },
    fallbackNumber: { type: String, default: null },
    allowedActions: {
      type: [String],
      default: ['check_calendar_availability', 'take_message', 'create_reminder'],
    },
    // Twilio subaccount this user's number lives under, provisioned by
    // subaccountProvisioning.service.js when CanaresAI is resold to a
    // separate customer business. Absent for anyone still sharing the
    // single main-account number (today's single-tenant default).
    telephonySubaccountSid: { type: String, default: null },
    telephonyAuthTokenEncrypted: { type: String, default: null },
    telephonyPhoneNumberSid: { type: String, default: null },
    telephonyStatus: {
      type: String,
      enum: ['none', 'provisioning', 'active', 'failed', 'closed'],
      default: 'none',
    },
  },
  { timestamps: true }
);

const callKnowledgeBaseSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    question: { type: String, required: true, trim: true },
    answer: { type: String, required: true, trim: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

export const CallSettingsModel =
  mongoose.models.CallSettings || mongoose.model('CallSettings', callSettingsSchema, 'callSettings');
export const CallKnowledgeBaseModel =
  mongoose.models.CallKnowledgeBase ||
  mongoose.model('CallKnowledgeBase', callKnowledgeBaseSchema, 'callKnowledgeBases');
