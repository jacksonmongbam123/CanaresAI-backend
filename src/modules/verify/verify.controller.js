import { sendSuccess } from '../../utils/response.js';
import { verifyService } from './verify.service.js';

export const verifyController = {
  async start(req, res, next) {
    try {
      const result = await verifyService.start(req.body.phoneNumber, req.body.channel);
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  },

  async check(req, res, next) {
    try {
      const result = await verifyService.check(req.body.phoneNumber, req.body.code);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
