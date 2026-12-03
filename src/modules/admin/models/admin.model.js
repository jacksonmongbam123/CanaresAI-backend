import mongoose, { Schema } from 'mongoose';

const auditLogSchema = new Schema(
  {
    actorUserId: { type: String, required: true, index: true },
    action: { type: String, required: true, index: true },
    targetType: { type: String, required: true },
    targetId: { type: String, default: null },
    metadata: { type: Schema.Types.Mixed, default: {} },
    ipAddress: { type: String, default: null },
    requestId: { type: String, default: null },
  },
  { timestamps: true }
);
auditLogSchema.index({ actorUserId: 1, createdAt: -1 });

const webhookEventSchema = new Schema(
  {
    provider: { type: String, required: true },
    externalEventId: { type: String, required: true },
    eventType: { type: String, required: true },
    status: { type: String, enum: ['received', 'processed', 'failed'], default: 'received' },
    payload: { type: Schema.Types.Mixed, default: {} },
    errorMessage: { type: String, default: null },
  },
  { timestamps: true }
);
webhookEventSchema.index({ provider: 1, externalEventId: 1 }, { unique: true });

const idempotencyRecordSchema = new Schema(
  {
    scope: { type: String, required: true },
    key: { type: String, required: true },
    responseCode: { type: Number, default: 200 },
    responseBody: { type: Schema.Types.Mixed, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
idempotencyRecordSchema.index({ scope: 1, key: 1 }, { unique: true });
idempotencyRecordSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AuditLogModel =
  mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema, 'auditLogs');
export const WebhookEventModel =
  mongoose.models.WebhookEvent || mongoose.model('WebhookEvent', webhookEventSchema, 'webhookEvents');
export const IdempotencyRecordModel =
  mongoose.models.IdempotencyRecord ||
  mongoose.model('IdempotencyRecord', idempotencyRecordSchema, 'idempotencyRecords');
