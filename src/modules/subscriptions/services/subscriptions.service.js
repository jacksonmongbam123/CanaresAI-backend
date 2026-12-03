import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { SUBSCRIPTION_PLANS } from '../../../constants/plans.js';
import { auditService } from '../../../services/audit/audit.service.js';
import { DocumentRepository } from '../../documents/documents.repository.js';
import { OcrJobRepository } from '../../ocr/ocr.repository.js';
import { ReminderRepository } from '../../reminders/reminders.repository.js';
import {
  PaymentRepository,
  SubscriptionRepository,
  UsageLogRepository,
} from '../subscriptions.repository.js';

export const subscriptionsService = {
  listPlans() {
    return Object.values(SUBSCRIPTION_PLANS);
  },

  async getCurrentSubscription(userId) {
    let sub = await SubscriptionRepository.findOne({ userId });
    if (!sub) {
      const now = new Date();
      sub = await SubscriptionRepository.create({
        userId,
        planId: 'free',
        status: 'active',
        currentPeriodStart: now.toISOString(),
        currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        providerCustomerId: null,
      });
    }
    const plan = SUBSCRIPTION_PLANS[sub.planId] || SUBSCRIPTION_PLANS.free;
    const usage = await this.getUsageSummary(userId);
    return { subscription: sub, plan, usage };
  },

  async getUsageSummary(userId) {
    const [documentsCount, ocrCount, remindersCount, logs] = await Promise.all([
      DocumentRepository.count({ userId }),
      // The OCR allowance is monthly: count jobs from the last 30 days only
      OcrJobRepository.count({
        userId,
        createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString() },
      }),
      ReminderRepository.count({ userId }),
      UsageLogRepository.findMany({ userId }),
    ]);

    const aiTokensUsed = logs
      .filter((l) => l.category === 'ai_tokens')
      .reduce((sum, l) => sum + (Number(l.units) || 0), 0);

    return {
      documentsCount,
      ocrJobsCount: ocrCount,
      remindersCount,
      aiTokensUsed,
    };
  },

  async assertQuota(userId, kind, fileSizeBytes = 0) {
    const { plan, usage } = await this.getCurrentSubscription(userId);
    if (kind === 'document') {
      if (fileSizeBytes > plan.limits.maxFileSizeBytes) {
        throw new AppError(
          413,
          ERROR_CODES.QUOTA_EXCEEDED,
          `File exceeds maximum size for ${plan.name} plan (${Math.round(
            plan.limits.maxFileSizeBytes / (1024 * 1024)
          )} MB)`
        );
      }
      if (usage.documentsCount >= plan.limits.maxDocuments) {
        throw new AppError(
          403,
          ERROR_CODES.QUOTA_EXCEEDED,
          `Document limit (${plan.limits.maxDocuments}) reached for ${plan.name} plan`
        );
      }
    }
    if (kind === 'ocr' && usage.ocrJobsCount >= plan.limits.maxOcrJobsPerMonth) {
      throw new AppError(
        403,
        ERROR_CODES.QUOTA_EXCEEDED,
        `OCR job limit (${plan.limits.maxOcrJobsPerMonth}) reached for ${plan.name} plan`
      );
    }
    if (kind === 'reminder' && usage.remindersCount >= plan.limits.maxReminders) {
      throw new AppError(
        403,
        ERROR_CODES.QUOTA_EXCEEDED,
        `Reminder limit (${plan.limits.maxReminders}) reached for ${plan.name} plan`
      );
    }
  },

  async changePlan(userId, planId, requestId, actorRole = 'user') {
    const plan = SUBSCRIPTION_PLANS[planId];
    if (!plan) throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid plan code');

    // No payment provider is integrated yet. In production only an admin may activate a paid
    // plan; otherwise any user could upgrade themselves for free.
    const isAdmin = actorRole === 'admin' || actorRole === 'super_admin';
    if (plan.monthlyPriceUsd > 0 && env.NODE_ENV === 'production' && !isAdmin) {
      throw new AppError(
        402,
        ERROR_CODES.FORBIDDEN,
        'Paid plans cannot be activated online yet. Please contact support to upgrade.'
      );
    }

    const current = await this.getCurrentSubscription(userId);
    const now = new Date();
    const updated = await SubscriptionRepository.updateOne(
      { _id: current.subscription._id, userId },
      {
        planId,
        status: 'active',
        currentPeriodStart: now.toISOString(),
        currentPeriodEnd: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      }
    );

    if (plan.monthlyPriceUsd > 0) {
      await PaymentRepository.create({
        userId,
        subscriptionId: String(current.subscription._id),
        amountUsd: plan.monthlyPriceUsd,
        currency: 'USD',
        status: 'succeeded',
        providerPaymentId: `pay_${Date.now()}`,
      });
    }

    await auditService.record({
      actorUserId: userId,
      action: 'subscriptions.plan_changed',
      targetType: 'subscription',
      targetId: String(current.subscription._id),
      metadata: { planId },
      requestId,
    });

    return { subscription: updated, plan };
  },
};
