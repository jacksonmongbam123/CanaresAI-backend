import { sendSuccess } from '../../../utils/response.js';
import { adminService } from '../services/admin.service.js';

export const adminController = {
  async metrics(_req, res, next) {
    try {
      const data = await adminService.getOperationalMetrics();
      sendSuccess(res, data);
    } catch (err) {
      next(err);
    }
  },

  async listUsers(_req, res, next) {
    try {
      const users = await adminService.listUsers();
      sendSuccess(res, { users });
    } catch (err) {
      next(err);
    }
  },

  async updateUser(req, res, next) {
    try {
      const user = await adminService.updateUser(
        req.user.id,
        String(req.params.id),
        req.body,
        req.requestId
      );
      sendSuccess(res, user);
    } catch (err) {
      next(err);
    }
  },

  async auditLogs(_req, res, next) {
    try {
      const logs = await adminService.listAuditLogs();
      sendSuccess(res, { logs });
    } catch (err) {
      next(err);
    }
  },

  async webhookEvents(_req, res, next) {
    try {
      const events = await adminService.listWebhookEvents();
      sendSuccess(res, { events });
    } catch (err) {
      next(err);
    }
  },
};
