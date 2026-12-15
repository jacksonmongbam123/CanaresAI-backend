import { sendSuccess } from '../../../utils/response.js';
import { notificationsService } from '../services/notifications.service.js';

export const notificationsController = {
  async list(req, res, next) {
    try {
      const items = await notificationsService.list(req.user.id);
      sendSuccess(res, { notifications: items });
    } catch (err) {
      next(err);
    }
  },

  async markRead(req, res, next) {
    try {
      const notification = await notificationsService.markRead(req.user.id, String(req.params.id));
      sendSuccess(res, notification);
    } catch (err) {
      next(err);
    }
  },

  async getPreferences(req, res, next) {
    try {
      const prefs = await notificationsService.getPreferences(req.user.id);
      sendSuccess(res, prefs);
    } catch (err) {
      next(err);
    }
  },

  async updatePreferences(req, res, next) {
    try {
      const prefs = await notificationsService.updatePreferences(req.user.id, req.body);
      sendSuccess(res, prefs);
    } catch (err) {
      next(err);
    }
  },

  async registerPushToken(req, res, next) {
    try {
      const record = await notificationsService.registerPushToken(req.user.id, req.body);
      sendSuccess(res, record);
    } catch (err) {
      next(err);
    }
  },

  async unregisterPushToken(req, res, next) {
    try {
      await notificationsService.unregisterPushToken(req.body.token);
      sendSuccess(res, { removed: true });
    } catch (err) {
      next(err);
    }
  },

  async getPushStatus(req, res, next) {
    try {
      const status = await notificationsService.getPushStatus(req.user.id);
      sendSuccess(res, status);
    } catch (err) {
      next(err);
    }
  },

  async sendTestNotification(req, res, next) {
    try {
      const result = await notificationsService.sendTestNotification(req.user.id);
      sendSuccess(res, result, 202);
    } catch (err) {
      next(err);
    }
  },
};
