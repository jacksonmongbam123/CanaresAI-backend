import { CollectionRepository } from '../../utils/store.js';
import { AuditLogModel, IdempotencyRecordModel, WebhookEventModel } from './models/admin.model.js';

export const AuditLogRepository = new CollectionRepository('auditLogs', AuditLogModel);
export const WebhookEventRepository = new CollectionRepository('webhookEvents', WebhookEventModel);
export const IdempotencyRepository = new CollectionRepository('idempotencyRecords', IdempotencyRecordModel);
