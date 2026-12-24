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
    // "Cover my own number" (modules/personal-calls): what the assistant does
    // about calls on the user's own SIM that they decline or do not answer.
    // Off until the user turns it on — it places calls to other people on
    // their behalf — and only changed through PUT /personal-calls/settings,
    // which also insists on a confirmed mobile number first.
    personalCallBackupEnabled: { type: Boolean, default: false },
    // Not answered: the assistant rings the caller back after this delay.
    missedCallbackEnabled: { type: Boolean, default: true },
    missedCallbackDelaySeconds: { type: Number, default: 120, min: 30, max: 900 },
    // Declined: if the carrier did not divert the call to the assistant's
    // number (see the service for how that is told apart), ring back at once.
    declinedCallbackEnabled: { type: Boolean, default: true },
    callbackAudience: { type: String, enum: ['everyone', 'contacts_only'], default: 'everyone' },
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
