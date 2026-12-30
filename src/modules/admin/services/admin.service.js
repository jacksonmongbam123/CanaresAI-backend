import { isMongoConnected } from '../../../../config/database.js';
import { isRedisReady } from '../../../../config/redis.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { auditService } from '../../../services/audit/audit.service.js';
import { SessionRepository, UserRepository } from '../../auth/auth.repository.js';
import { CallRepository } from '../../calls/calls.repository.js';
import { DocumentRepository } from '../../documents/documents.repository.js';
import { OcrJobRepository } from '../../ocr/ocr.repository.js';
import { ReminderRepository } from '../../reminders/reminders.repository.js';
import { UsageLogRepository } from '../../subscriptions/subscriptions.repository.js';
import { AuditLogRepository, WebhookEventRepository } from '../admin.repository.js';

export const adminService = {
  async getOperationalMetrics() {
    const [users, documents, ocrJobs, calls, reminders, webhookEvents, usageLogs] = await Promise.all([
      UserRepository.count(),
      DocumentRepository.count(),
      OcrJobRepository.count(),
      CallRepository.count(),
      ReminderRepository.count(),
      WebhookEventRepository.count(),
      UsageLogRepository.findMany({}, { limit: 500 }),
    ]);

    const totalAiTokens = usageLogs
      .filter((u) => u.category === 'ai_tokens')
      .reduce((acc, u) => acc + (Number(u.units) || 0), 0);

    return {
      infrastructure: {
        mongodbMode: isMongoConnected() ? 'mongodb' : 'standalone_repository',
        redisMode: isRedisReady() ? 'redis_bullmq' : 'in_process_workers',
      },
      totals: {
        users,
        documents,
        ocrJobs,
        calls,
        reminders,
        webhookEvents,
        totalAiTokens,
      },
    };
  },

  async listUsers() {
    const users = await UserRepository.findMany({}, { sort: { createdAt: -1 }, limit: 100 });
    return users.map(({ passwordHash: _omit, ...rest }) => rest);
  },

  async updateUser(actorUserId, targetUserId, updates, requestId) {
    if (String(actorUserId) === String(targetUserId)) {
      const selfSuspend = updates.status && updates.status !== 'active';
      const selfDemote = updates.role && updates.role !== 'admin';
      if (selfSuspend || selfDemote) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'You cannot suspend or demote your own account. Ask another admin to do it.'
        );
      }
    }

    const target = await UserRepository.findOne({ _id: targetUserId });
    if (target?.role === 'super_admin') {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'A superadmin account cannot be changed here');
    }

    const updated = await UserRepository.updateOne({ _id: targetUserId }, updates);
    if (!updated) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');

    if (updates.status === 'suspended') {
      await SessionRepository.updateMany(
        { userId: targetUserId, revokedAt: null },
        { revokedAt: new Date().toISOString() }
      );
    }

    await auditService.record({
      actorUserId,
      action: 'admin.user_updated',
      targetType: 'user',
      targetId: targetUserId,
      metadata: updates,
      requestId,
    });

    const { passwordHash: _omit, ...safe } = updated;
    return safe;
  },

  async listAuditLogs() {
    return AuditLogRepository.findMany({}, { sort: { createdAt: -1 }, limit: 150 });
  },

  async listWebhookEvents() {
    return WebhookEventRepository.findMany({}, { sort: { createdAt: -1 }, limit: 100 });
  },
};
