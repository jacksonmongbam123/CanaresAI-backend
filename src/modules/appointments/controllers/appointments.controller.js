import { sendSuccess } from '../../../utils/response.js';
import { appointmentsService } from '../services/appointments.service.js';

export const appointmentsController = {
  async list(req, res, next) {
    try {
      const appointments = await appointmentsService.list(req.user.id);
      sendSuccess(res, { appointments });
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      const appointment = await appointmentsService.get(req.user.id, req.params.id);
      sendSuccess(res, { appointment });
    } catch (err) {
      next(err);
    }
  },

  async create(req, res, next) {
    try {
      const appointment = await appointmentsService.requestBooking(req.user.id, req.body);
      sendSuccess(res, { appointment }, 201);
    } catch (err) {
      next(err);
    }
  },
};
