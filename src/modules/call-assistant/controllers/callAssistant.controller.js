import { sendSuccess } from '../../../utils/response.js';
import { callAssistantService } from '../services/callAssistant.service.js';

export const callAssistantController = {
  async getSettings(req, res, next) {
    try {
      const result = await callAssistantService.getSettings(req.user.id);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async updateSettings(req, res, next) {
    try {
      const updated = await callAssistantService.updateSettings(req.user.id, req.body);
      sendSuccess(res, updated);
    } catch (err) {
      next(err);
    }
  },

  async addFaq(req, res, next) {
    try {
      const faq = await callAssistantService.addFaq(req.user.id, req.body);
      sendSuccess(res, faq, 201);
    } catch (err) {
      next(err);
    }
  },

  async deleteFaq(req, res, next) {
    try {
      const result = await callAssistantService.deleteFaq(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async evaluateIntent(req, res, next) {
    try {
      const result = await callAssistantService.evaluateSmartCallAssist(
        req.user.id,
        req.body.utterance,
        req.body.callerTimezone,
        req.requestId
      );
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
