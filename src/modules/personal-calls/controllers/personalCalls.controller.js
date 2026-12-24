import { sendSuccess } from '../../../utils/response.js';
import { personalCallsService } from '../services/personalCalls.service.js';

export const personalCallsController = {
  async status(req, res, next) {
    try {
      sendSuccess(res, await personalCallsService.getStatus(req.user.id));
    } catch (err) {
      next(err);
    }
  },

  async updateSettings(req, res, next) {
    try {
      sendSuccess(res, await personalCallsService.updateSettings(req.user.id, req.body));
    } catch (err) {
      next(err);
    }
  },

  async registerDevice(req, res, next) {
    try {
      sendSuccess(res, await personalCallsService.registerDevice(req.user.id, req.body), 201);
    } catch (err) {
      next(err);
    }
  },

  async unregisterDevice(req, res, next) {
    try {
      sendSuccess(res, await personalCallsService.unregisterDevice(req.user.id));
    } catch (err) {
      next(err);
    }
  },

  /** Called by the phone itself, with its device token — not a user session. */
  async deviceEvent(req, res, next) {
    try {
      const device = await personalCallsService.authenticateDevice(req.header('authorization'));
      sendSuccess(res, await personalCallsService.reportEvent(device, req.body), 202);
    } catch (err) {
      next(err);
    }
  },
};
