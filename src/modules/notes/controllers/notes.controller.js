import { sendSuccess } from '../../../utils/response.js';
import { notesService } from '../services/notes.service.js';

/**
 * Express 4 does not catch rejected promises from a handler, so every async
 * controller forwards its error to next().
 */
export const notesController = {
  async list(req, res, next) {
    try {
      const notes = await notesService.list(req.user.id, {
        q: req.query.q,
        limit: req.query.limit,
      });
      sendSuccess(res, { notes });
    } catch (err) {
      next(err);
    }
  },

  async getOne(req, res, next) {
    try {
      sendSuccess(res, { note: await notesService.getOne(req.user.id, String(req.params.id)) });
    } catch (err) {
      next(err);
    }
  },

  async create(req, res, next) {
    try {
      sendSuccess(res, { note: await notesService.create(req.user.id, req.body) }, 201);
    } catch (err) {
      next(err);
    }
  },

  async update(req, res, next) {
    try {
      const note = await notesService.update(req.user.id, String(req.params.id), req.body);
      sendSuccess(res, { note });
    } catch (err) {
      next(err);
    }
  },

  async deleteOne(req, res, next) {
    try {
      sendSuccess(res, await notesService.deleteOne(req.user.id, String(req.params.id)));
    } catch (err) {
      next(err);
    }
  },
};
