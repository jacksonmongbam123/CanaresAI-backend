import { sendSuccess } from '../../../utils/response.js';
import { remindersService } from '../services/reminders.service.js';

export const remindersController = {
  async list(req, res, next) {
    try {
      const reminders = await remindersService.list(req.user.id);
      sendSuccess(res, { reminders });
    } catch (err) {
      next(err);
    }
  },

  async parse(req, res, next) {
    try {
      const parsed = await remindersService.parseNaturalLanguage(
        req.user.id,
        req.body.text,
        req.body.timezone,
        req.requestId
      );
      sendSuccess(res, parsed);
    } catch (err) {
      next(err);
    }
  },

  async create(req, res, next) {
    try {
      const reminder = await remindersService.create(req.user.id, req.body);
      sendSuccess(res, reminder, 201);
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      const detail = await remindersService.getOne(req.user.id, String(req.params.id));
      sendSuccess(res, detail);
    } catch (err) {
      next(err);
    }
  },

  async update(req, res, next) {
    try {
      const reminder = await remindersService.update(req.user.id, String(req.params.id), req.body);
      sendSuccess(res, reminder);
    } catch (err) {
      next(err);
    }
  },

  async complete(req, res, next) {
    try {
      const reminder = await remindersService.complete(req.user.id, String(req.params.id));
      sendSuccess(res, reminder);
    } catch (err) {
      next(err);
    }
  },

  async deleteOne(req, res, next) {
    try {
      const result = await remindersService.remove(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },
};
