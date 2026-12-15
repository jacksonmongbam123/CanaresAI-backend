import { sendSuccess } from '../../../utils/response.js';
import { smsService } from '../services/sms.service.js';

export const smsController = {
  async list(req, res, next) {
    try {
      const messages = await smsService.list(req.user.id);
      sendSuccess(res, { messages });
    } catch (err) {
      next(err);
    }
  },

  async send(req, res, next) {
    try {
      const message = await smsService.send(req.user.id, req.body);
      sendSuccess(res, { message }, 201);
    } catch (err) {
      next(err);
    }
  },

  async webhookInbound(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const result = await smsService.handleInboundWebhook({
        url: fullUrl,
        signatureHeader: req.header('x-twilio-signature'),
        payload: req.body || {},
      });
      res.type('text/xml').status(200).send(result.twiml);
    } catch (err) {
      next(err);
    }
  },

  async webhookStatus(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const result = await smsService.handleStatusWebhook({
        url: fullUrl,
        signatureHeader: req.header('x-twilio-signature'),
        payload: req.body || {},
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
