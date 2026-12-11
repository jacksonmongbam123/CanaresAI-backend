import mongoose, { Schema } from 'mongoose';
import { SPECIALIST_IDS } from '../../../services/agent/registry.js';

/**
 * Six collections for the agent engine. Every one carries userId and is
 * queried scoped to it, same as every other module in this codebase — see
 * CollectionRepository usage in agent.repository.js. None of this migrates
 * or touches an existing collection.
 */

const agentThreadSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, default: '' },
    // Rolling summary of older messages once the short-term window overflows (section 4.6).
    summary: { type: String, default: '' },
    messageCount: { type: Number, default: 0 },
    lastMessageAt: { type: Date, default: null },
  },
  { timestamps: true }
);
agentThreadSchema.index({ userId: 1, lastMessageAt: -1 });

const agentMessageSchema = new Schema(
  {
    threadId: { type: Schema.Types.ObjectId, ref: 'AgentThread', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    runId: { type: Schema.Types.ObjectId, ref: 'AgentRun', default: null },
    role: { type: String, enum: ['user', 'assistant'], required: true },
    content: { type: String, required: true },
  },
  { timestamps: true }
);
agentMessageSchema.index({ threadId: 1, createdAt: 1 });

const agentRunSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    threadId: { type: Schema.Types.ObjectId, ref: 'AgentThread', required: true, index: true },
    goal: { type: String, required: true },
    status: {
      type: String,
      enum: [
        'queued',
        'running',
        'awaiting_approval',
        'verifying',
        'completed',
        'failed',
        'cancelled',
        'expired',
      ],
      default: 'queued',
      index: true,
    },
    // Only decides whether a plain 'write' step auto-executes or also needs approval.
    // 'sensitive'-tier steps ALWAYS require approval regardless of this setting — see
    // policy.js. ask_sensitive is the report's recommended default (decision #3).
    autonomy: { type: String, enum: ['ask_sensitive', 'ask_all'], default: 'ask_sensitive' },
    // Task 7: which surface created this run. 'app' runs are unaffected by anything
    // below; 'whatsapp' runs additionally get their outcome delivered back over
    // WhatsApp by the worker — see whatsapp-bridge.service.js.
    channel: { type: String, enum: ['app', 'whatsapp'], default: 'app' },
    // The planner's proposed step list. Mixed because step shape is small and internal
    // to the engine, not queried field-by-field; agentSteps is the queryable record.
    plan: { type: Schema.Types.Mixed, default: null },
    stepCount: { type: Number, default: 0 },
    tokensUsed: { type: Number, default: 0 },
    finalAnswer: { type: String, default: null },
    terminationReason: { type: String, default: null },
    error: { type: String, default: null },
    heartbeatAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    requestId: { type: String, default: null },
    // Caller-supplied idempotency key for the client's own retries (distinct from the
    // engine's internal step idempotency). Sparse + partial-unique so most runs, which
    // have none, don't collide on a shared null value.
    clientKey: { type: String, default: null },
  },
  { timestamps: true }
);
agentRunSchema.index({ userId: 1, createdAt: -1 });
agentRunSchema.index({ status: 1, heartbeatAt: 1 });
agentRunSchema.index(
  { userId: 1, clientKey: 1 },
  { unique: true, partialFilterExpression: { clientKey: { $type: 'string' } } }
);

const agentStepSchema = new Schema(
  {
    runId: { type: Schema.Types.ObjectId, ref: 'AgentRun', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    index: { type: Number, required: true },
    // A single key combining runId:index so a step can be claimed exactly once
    // (compare-and-set on this field) even under concurrent workers.
    stepKey: { type: String, required: true, unique: true },
    type: { type: String, enum: ['plan', 'tool_call', 'final'], required: true },
    toolName: { type: String, default: null },
    risk: { type: String, enum: ['read', 'write', 'sensitive'], default: null },
    args: { type: Schema.Types.Mixed, default: null },
    argsHash: { type: String, default: null },
    // Task 5 (multi-agent coordination): which specialist agent this tool call was
    // attributed to, derived deterministically from the tool's own registry entry —
    // never from the model's own say-so. Null for steps with no tool (plan/final).
    // enum sourced from SPECIALIST_IDS rather than hardcoded here -- a hardcoded copy
    // of this list previously went stale the moment a new specialist ('web') was
    // added, causing every one of its runs to fail with "AgentStep validation failed:
    // specialistId: `web` is not a valid enum value" as soon as a step tried to save.
    specialistId: { type: String, enum: SPECIALIST_IDS, default: null },
    // Set when this step's result was reused from an earlier identical (tool, args)
    // call in the same run rather than re-executed — see dedup.js.
    dedupedFrom: { type: Schema.Types.ObjectId, ref: 'AgentStep', default: null },
    status: {
      type: String,
      enum: [
        'pending',
        'running',
        'succeeded',
        'failed',
        'failed_verification',
        'outcome_unknown',
        'skipped',
      ],
      default: 'pending',
      index: true,
    },
    resultSummary: { type: String, default: null },
    // Full structured result, kept for feeding back to the model and for recovery's
    // verify()-based outcome check. Truncated/redacted at write time by the tool layer,
    // never the raw model prompt or full message bodies (section 9.10).
    resultPayload: { type: Schema.Types.Mixed, default: null },
    error: { type: String, default: null },
    attempt: { type: Number, default: 1 },
    latencyMs: { type: Number, default: null },
    tokens: { type: Number, default: null },
  },
  { timestamps: true }
);
agentStepSchema.index({ runId: 1, index: 1 });

const agentApprovalSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    runId: { type: Schema.Types.ObjectId, ref: 'AgentRun', required: true, index: true },
    stepId: { type: Schema.Types.ObjectId, ref: 'AgentStep', required: true },
    toolName: { type: String, required: true },
    args: { type: Schema.Types.Mixed, required: true },
    // Binds the approval decision to the exact arguments it was shown for; editing the
    // arguments before approving re-hashes (section 4.5, section 9.3).
    argsHash: { type: String, required: true },
    // Task 5: which specialist this sensitive/write action belongs to, so the person
    // deciding sees who (not just what) is asking — same deterministic source as the
    // step's own specialistId.
    specialistId: { type: String, enum: SPECIALIST_IDS, default: null },
    summary: { type: String, default: '' },
    risk: { type: String, enum: ['read', 'write', 'sensitive'], required: true },
    // User-edited arguments, set only if the user changed them before approving (section
    // 4.5: editing re-hashes, so this is distinct from the original argsHash above).
    editedArgs: { type: Schema.Types.Mixed, default: null },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'expired'], default: 'pending', index: true },
    decidedAt: { type: Date, default: null },
    note: { type: String, default: null },
    expiresAt: { type: Date, required: true },
    purgeAt: { type: Date, default: null },
  },
  { timestamps: true }
);
agentApprovalSchema.index({ userId: 1, status: 1 });
agentApprovalSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });

const agentMemorySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['preference', 'fact', 'routine', 'contact'], default: 'fact' },
    text: { type: String, required: true, maxlength: 500 },
    embedding: { type: [Number], default: undefined },
    source: { type: String, enum: ['explicit', 'extracted'], default: 'explicit' },
    sourceRunId: { type: Schema.Types.ObjectId, ref: 'AgentRun', default: null },
    confidence: { type: Number, default: 1 },
    useCount: { type: Number, default: 0 },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
agentMemorySchema.index({ userId: 1, updatedAt: -1 });

export const AgentThreadModel =
  mongoose.models.AgentThread || mongoose.model('AgentThread', agentThreadSchema, 'agentThreads');
export const AgentMessageModel =
  mongoose.models.AgentMessage || mongoose.model('AgentMessage', agentMessageSchema, 'agentMessages');
export const AgentRunModel = mongoose.models.AgentRun || mongoose.model('AgentRun', agentRunSchema, 'agentRuns');
export const AgentStepModel = mongoose.models.AgentStep || mongoose.model('AgentStep', agentStepSchema, 'agentSteps');
export const AgentApprovalModel =
  mongoose.models.AgentApproval || mongoose.model('AgentApproval', agentApprovalSchema, 'agentApprovals');
export const AgentMemoryModel =
  mongoose.models.AgentMemory || mongoose.model('AgentMemory', agentMemorySchema, 'agentMemories');
