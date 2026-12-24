import mongoose, { Schema } from 'mongoose';

const callSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    provider: { type: String, default: 'twilio' },
    providerCallId: { type: String, required: true, unique: true },
    callerNumber: { type: String, required: true },
    receiverNumber: { type: String, required: true },
    direction: { type: String, enum: ['inbound', 'outbound'], default: 'inbound' },
    status: {
      type: String,
      enum: ['ringing', 'in_progress', 'completed', 'failed'],
      default: 'ringing',
    },
    durationSeconds: { type: Number, default: 0 },
    recordingStorageKey: { type: String, default: null },
    transcriptId: { type: Schema.Types.ObjectId, ref: 'CallTranscript', default: null },
    summary: { type: String, default: null },
    callerIntent: { type: String, default: null },
    startedAt: { type: Date, default: () => new Date() },
    endedAt: { type: Date, default: null },
    // 'assistant' is the normal inbound/outbound AI call-assistant conversation.
    // 'reminder_escalation' is a system-placed call reading back a missed reminder
    // (see reminder-escalation.worker.js) — the incoming/gather webhooks branch on
    // this to skip the general conversation flow and run a short, fixed script instead.
    // 'appointment_booking' is a call the agent placed to a clinic/business to book a
    // slot (see modules/appointments) — the same webhooks hand it to
    // appointmentConversation.service.js, which has a goal of its own.
    // 'missed_call_callback' is the assistant ringing back someone whose call to the
    // user's own SIM was declined or went unanswered (see modules/personal-calls). It
    // runs the general conversation, but opens by saying whose call it is returning.
    purpose: {
      type: String,
      enum: ['assistant', 'reminder_escalation', 'appointment_booking', 'missed_call_callback'],
      default: 'assistant',
    },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);
callSchema.index({ userId: 1, createdAt: -1 });

const callContactSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true },
    phoneNumber: { type: String, required: true, trim: true },
    notes: { type: String, default: '' },
    vipRouting: { type: String, enum: ['ai_handle', 'forward', 'block'], default: 'ai_handle' },
  },
  { timestamps: true }
);
callContactSchema.index({ userId: 1, createdAt: -1 });

const callEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    callId: { type: Schema.Types.ObjectId, ref: 'Call', required: true, index: true },
    eventType: { type: String, required: true },
    payload: { type: Schema.Types.Mixed, default: {} },
    occurredAt: { type: Date, default: () => new Date() },
  },
  { timestamps: true }
);

const callTranscriptSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    callId: { type: Schema.Types.ObjectId, ref: 'Call', required: true, unique: true },
    language: { type: String, default: 'en' },
    rawText: { type: String, default: '' },
    cleanedText: { type: String, default: '' },
    turns: [
      {
        speaker: { type: String, enum: ['caller', 'assistant', 'user'], required: true },
        text: { type: String, required: true },
        timestampSeconds: { type: Number, default: 0 },
      },
    ],
  },
  { timestamps: true }
);

const callSummarySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    callId: { type: Schema.Types.ObjectId, ref: 'Call', required: true, index: true },
    analysisVersion: { type: Number, default: 1 },
    summary: { type: String, required: true },
    callerIntent: { type: String, required: true },
    confidence: { type: Number, default: 0.9 },
    entities: { type: Schema.Types.Mixed, default: {} },
    proposedAction: { type: String, default: null },
    actionExecutionStatus: {
      type: String,
      enum: ['none', 'awaiting_confirmation', 'executed', 'rejected'],
      default: 'none',
    },
    actionItems: [{ type: String }],
  },
  { timestamps: true }
);

export const CallModel = mongoose.models.Call || mongoose.model('Call', callSchema, 'calls');
export const CallContactModel =
  mongoose.models.CallContact || mongoose.model('CallContact', callContactSchema, 'callContacts');
export const CallEventModel =
  mongoose.models.CallEvent || mongoose.model('CallEvent', callEventSchema, 'callEvents');
export const CallTranscriptModel =
  mongoose.models.CallTranscript ||
  mongoose.model('CallTranscript', callTranscriptSchema, 'callTranscripts');
export const CallSummaryModel =
  mongoose.models.CallSummary || mongoose.model('CallSummary', callSummarySchema, 'callSummaries');
