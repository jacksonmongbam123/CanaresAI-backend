import { sendSuccess } from '../../../utils/response.js';
import { subscriptionsService } from '../services/subscriptions.service.js';

export const subscriptionsController = {
  listPlans(_req, res) {
    sendSuccess(res, { plans: subscriptionsService.listPlans() });
  },

  async getCurrent(req, res, next) {
    try {
      const result = await subscriptionsService.getCurrentSubscription(req.user.id);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async changePlan(req, res, next) {
    try {
      const result = await subscriptionsService.changePlan(
        req.user.id,
        req.body.planId,
        req.requestId,
        req.user.role
      );
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async listPayments(req, res, next) {
    try {
      sendSuccess(res, { payments: await subscriptionsService.listPayments(req.user.id) });
    } catch (err) {
      next(err);
    }
  },

  async checkout(req, res, next) {
    try {
      const result = await subscriptionsService.createCheckout(req.user.id, req.body.planId, req.requestId);
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  },

  async verifyPayment(req, res, next) {
    try {
      const result = await subscriptionsService.verifyPayment(req.user.id, req.body, req.requestId);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  // Called by Razorpay, not by a logged-in user; trust comes from the signature check
  async razorpayWebhook(req, res, next) {
    try {
      const result = await subscriptionsService.handleRazorpayWebhook({
        rawBody: req.rawBody,
        signature: req.get('x-razorpay-signature'),
        eventId: req.get('x-razorpay-event-id'),
        event: req.body,
        requestId: req.requestId,
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
