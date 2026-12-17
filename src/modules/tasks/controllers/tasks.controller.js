import { sendSuccess } from '../../../utils/response.js';
import { tasksService } from '../services/tasks.service.js';

export const tasksController = {
  async list(req, res, next) {
    try {
      const tasks = await tasksService.list(req.user.id, {
        q: req.query.q,
        status: req.query.status,
        topLevelOnly: req.query.topLevelOnly,
        limit: req.query.limit,
      });
      sendSuccess(res, { tasks });
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      sendSuccess(res, await tasksService.getOne(req.user.id, String(req.params.id)));
    } catch (err) {
      next(err);
    }
  },

  async create(req, res, next) {
    try {
      const task = await tasksService.create(req.user.id, req.body);
      sendSuccess(res, { task }, 201);
    } catch (err) {
      next(err);
    }
  },

  async update(req, res, next) {
    try {
      const task = await tasksService.update(req.user.id, String(req.params.id), req.body);
      sendSuccess(res, { task });
    } catch (err) {
      next(err);
    }
  },

  async complete(req, res, next) {
    try {
      const task = await tasksService.complete(req.user.id, String(req.params.id));
      sendSuccess(res, { task });
    } catch (err) {
      next(err);
    }
  },

  async deleteOne(req, res, next) {
    try {
      sendSuccess(res, await tasksService.remove(req.user.id, String(req.params.id)));
    } catch (err) {
      next(err);
    }
  },
};
