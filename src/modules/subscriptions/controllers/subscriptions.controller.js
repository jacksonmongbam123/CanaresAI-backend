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
};
