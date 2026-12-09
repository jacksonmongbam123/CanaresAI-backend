import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { SUBSCRIPTION_PLANS } from '../../../constants/plans.js';
import { WebhookEventRepository } from '../../admin/admin.repository.js';
import { razorpayAdapter } from '../../../services/payments/razorpay.adapter.js';
import { auditService } from '../../../services/audit/audit.service.js';
import { DocumentRepository } from '../../documents/documents.repository.js';
import { OcrJobRepository } from '../../ocr/ocr.repository.js';
import { ReminderRepository } from '../../reminders/reminders.repository.js';
import { AgentRunRepository } from '../../agent/agent.repository.js';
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
    const usage = await this.getUsageSummary(userId, sub.currentPeriodStart);
    return { subscription: sub, plan, usage };
  },

  /**
   * `periodStart` bounds the ai_tokens sum to the caller's own current billing
   * period. Previously this loaded every UsageLog row ever written for the
   * user and summed in memory on every call that touches quota — unbounded
   * and, for an agent run that logs one row per model call, a fast-growing
   * per-request cost. `limit` is a hard safety cap so a user who has somehow
   * accumulated an extreme number of rows this period cannot make a single
   * request scan without bound.
   */
  async getUsageSummary(userId, periodStart) {
    const aiTokenFilter = { userId, category: 'ai_tokens' };
    if (periodStart) aiTokenFilter.createdAt = { $gte: periodStart };
    const agentRunFilter = { userId };
    if (periodStart) agentRunFilter.createdAt = { $gte: periodStart };

    const [documentsCount, ocrCount, remindersCount, logs, agentRunsCount] = await Promise.all([
      DocumentRepository.count({ userId }),
      // The OCR allowance is monthly: count jobs from the last 30 days only
      OcrJobRepository.count({
        userId,
        createdAt: { $gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString() },
      }),
      ReminderRepository.count({ userId }),
      UsageLogRepository.findMany(aiTokenFilter, { limit: 20_000, sort: { createdAt: -1 } }),
      AgentRunRepository.count(agentRunFilter),
    ]);

    const aiTokensUsed = logs.reduce((sum, l) => sum + (Number(l.units) || 0), 0);

    return {
      documentsCount,
      ocrJobsCount: ocrCount,
      remindersCount,
      aiTokensUsed,
      agentRunsCount,
    };
  },

  async assertQuota(userId, kind, fileSizeBytes = 0) {
    const sub = await SubscriptionRepository.findOne({ userId });
    const plan = SUBSCRIPTION_PLANS[sub?.planId] || SUBSCRIPTION_PLANS.free;
    const usage = await this.getUsageSummary(userId, sub?.currentPeriodStart);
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
    // Previously unenforced: plans.js defines maxAiTokensPerMonth but nothing
    // checked it, so an agent run (or anything else) could call the model
    // without limit regardless of plan.
    if (kind === 'ai_tokens' && usage.aiTokensUsed >= plan.limits.maxAiTokensPerMonth) {
      throw new AppError(
        403,
        ERROR_CODES.QUOTA_EXCEEDED,
        `AI usage limit (${plan.limits.maxAiTokensPerMonth} tokens) reached for ${plan.name} plan this billing period`
      );
    }
    if (kind === 'agent_run' && usage.agentRunsCount >= plan.limits.maxAgentRunsPerMonth) {
      throw new AppError(
        403,
        ERROR_CODES.QUOTA_EXCEEDED,
        `Agent run limit (${plan.limits.maxAgentRunsPerMonth}) reached for ${plan.name} plan this billing period`
      );
    }
  },

  async listPayments(userId) {
    return PaymentRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 50 });
  },

  /** Step 1: create a Razorpay order for a paid plan. The amount always comes from the server. */
  async createCheckout(userId, planId, requestId) {
    const plan = SUBSCRIPTION_PLANS[planId];
    if (!plan || !(plan.monthlyPriceInr > 0)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'This plan cannot be purchased');
    }
    if (!razorpayAdapter.isConfigured()) {
      throw new AppError(503, ERROR_CODES.PAYMENT_PROVIDER_ERROR, 'Online payments are not configured on this server');
    }

    const current = await this.getCurrentSubscription(userId);
    const amountMinor = Math.round(plan.monthlyPriceInr * 100);
    const order = await razorpayAdapter.createOrder({
      amountMinor,
      currency: 'INR',
      // Razorpay limits receipts to 40 characters
      receipt: `sub_${Date.now().toString(36)}_${String(userId).slice(-12)}`,
      notes: { userId: String(userId), planId },
    });

    const payment = await PaymentRepository.create({
      userId,
      subscriptionId: String(current.subscription._id),
      amountMinor,
      currency: 'INR',
      planId,
      provider: 'razorpay',
      status: 'pending',
      providerOrderId: order.id,
    });

    await auditService.record({
      actorUserId: userId,
      action: 'subscriptions.checkout_created',
      targetType: 'payment',
      targetId: String(payment._id),
      metadata: { planId, orderId: order.id },
      requestId,
    });

    return {
      keyId: razorpayAdapter.getKeyId(),
      orderId: order.id,
      amount: amountMinor,
      currency: 'INR',
      plan: { id: plan.id, name: plan.name },
    };
  },

  /** Step 2: the browser sends back Razorpay's three checkout fields; verify and activate. */
  async verifyPayment(userId, body, requestId) {
    const orderId = body.razorpay_order_id;
    const paymentId = body.razorpay_payment_id;
    // Looked up by user as well, so one user cannot confirm another user's order
    const payment = await PaymentRepository.findOne({ providerOrderId: orderId, userId, provider: 'razorpay' });
    if (!payment) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Payment order not found');

    const valid = razorpayAdapter.verifyPaymentSignature({
      orderId,
      paymentId,
      signature: body.razorpay_signature,
    });
    if (!valid) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Payment signature verification failed');
    }

    return this._completePayment(payment, paymentId, requestId);
  },

  /**
   * Marks a pending/failed payment as succeeded and activates its plan. Safe to call more than
   * once (checkout verification and the webhook can both arrive): only one caller wins the claim.
   */
  async _completePayment(payment, providerPaymentId, requestId) {
    const claimed = await PaymentRepository.updateOne(
      { _id: payment._id, status: { $in: ['pending', 'failed'] } },
      { status: 'succeeded', providerPaymentId, failureReason: null }
    );

    const plan = SUBSCRIPTION_PLANS[payment.planId];
    if (claimed) {
      const sub = await SubscriptionRepository.findOne({ userId: payment.userId });
      const now = new Date();
      // Renewing the same plan early extends the current period instead of wasting paid days
      const renewing =
        sub && sub.planId === payment.planId && sub.status === 'active' && new Date(sub.currentPeriodEnd) > now;
      const start = renewing ? new Date(sub.currentPeriodEnd) : now;
      await SubscriptionRepository.updateOne(
        { userId: payment.userId },
        {
          planId: payment.planId,
          status: 'active',
          currentPeriodStart: (renewing ? new Date(sub.currentPeriodStart) : now).toISOString(),
          currentPeriodEnd: new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        }
      );
      await auditService.record({
        actorUserId: String(payment.userId),
        action: 'subscriptions.payment_succeeded',
        targetType: 'payment',
        targetId: String(payment._id),
        metadata: { planId: payment.planId, providerPaymentId },
        requestId,
      });
    }

    return { ...(await this.getCurrentSubscription(payment.userId)), alreadyProcessed: !claimed, plan };
  },

  /** Razorpay webhook: payment.captured / order.paid activate the plan, payment.failed is recorded. */
  async handleRazorpayWebhook({ rawBody, signature, eventId, event, requestId }) {
    if (!env.RAZORPAY_WEBHOOK_SECRET) {
      throw new AppError(503, ERROR_CODES.PAYMENT_PROVIDER_ERROR, 'Razorpay webhook is not configured');
    }
    if (!razorpayAdapter.verifyWebhookSignature(rawBody, signature)) {
      throw new AppError(401, ERROR_CODES.WEBHOOK_VERIFICATION_FAILED, 'Invalid Razorpay webhook signature');
    }

    const eventType = String(event?.event || '');
    const paymentEntity = event?.payload?.payment?.entity;
    const orderId = paymentEntity?.order_id || event?.payload?.order?.entity?.order_id || event?.payload?.order?.entity?.id;
    const providerPaymentId = paymentEntity?.id || null;
    // Razorpay retries with the same event id, so it doubles as the idempotency key
    const externalEventId = eventId || `${eventType}:${orderId}:${providerPaymentId}`;

    const seen = await WebhookEventRepository.findOne({ provider: 'razorpay', externalEventId });
    if (seen) return { received: true, duplicate: true };
    await WebhookEventRepository.create({
      provider: 'razorpay',
      externalEventId,
      eventType,
      status: 'received',
      payload: { orderId, paymentId: providerPaymentId },
    });

    const setStatus = (status, errorMessage = null) =>
      WebhookEventRepository.updateOne({ provider: 'razorpay', externalEventId }, { status, errorMessage });

    if (!['payment.captured', 'order.paid', 'payment.failed'].includes(eventType) || !orderId) {
      await setStatus('processed');
      return { received: true, ignored: true };
    }

    const payment = await PaymentRepository.findOne({ providerOrderId: orderId, provider: 'razorpay' });
    if (!payment) {
      await setStatus('failed', 'No matching payment for order');
      return { received: true, ignored: true };
    }

    if (eventType === 'payment.failed') {
      // Never downgrade a payment that already succeeded
      await PaymentRepository.updateOne(
        { _id: payment._id, status: 'pending' },
        {
          status: 'failed',
          providerPaymentId,
          failureReason: String(paymentEntity?.error_description || 'Payment failed').slice(0, 300),
        }
      );
      await setStatus('processed');
      return { received: true };
    }

    // Guard against a captured amount that differs from what we asked for
    if (
      paymentEntity &&
      (Number(paymentEntity.amount) !== Number(payment.amountMinor) ||
        String(paymentEntity.currency) !== String(payment.currency))
    ) {
      await setStatus('failed', 'Amount or currency mismatch');
      return { received: true, ignored: true };
    }

    await this._completePayment(payment, providerPaymentId, requestId);
    await setStatus('processed');
    return { received: true };
  },

  async changePlan(userId, planId, requestId, actorRole = 'user') {
    const plan = SUBSCRIPTION_PLANS[planId];
    if (!plan) throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid plan code');

    // Paid plans are activated through Razorpay checkout (POST /subscriptions/checkout). Only an
    // admin may switch to a paid plan directly; otherwise any user could upgrade themselves for
    // free. Outside production without Razorpay configured, direct changes stay open for dev/tests.
    const isAdmin = actorRole === 'admin' || actorRole === 'super_admin';
    if (plan.monthlyPriceUsd > 0 && (env.NODE_ENV === 'production' || env.HAS_RAZORPAY) && !isAdmin) {
      throw new AppError(
        402,
        ERROR_CODES.FORBIDDEN,
        env.HAS_RAZORPAY
          ? 'Paid plans must be purchased through checkout (POST /subscriptions/checkout).'
          : 'Paid plans cannot be activated online yet. Please contact support to upgrade.'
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
