import { AuditLogRepository } from '../../modules/admin/admin.repository.js';
import { logger } from '../../utils/logger.js';

export const auditService = {
  async record(params) {
    try {
      await AuditLogRepository.create({
        actorUserId: params.actorUserId,
        action: params.action,
        targetType: params.targetType,
        targetId: params.targetId ?? null,
        metadata: params.metadata ?? {},
        ipAddress: params.ipAddress ?? null,
        requestId: params.requestId ?? null,
      });
    } catch (err) {
      logger.warn('Failed to write audit log', {
        action: params.action,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};
