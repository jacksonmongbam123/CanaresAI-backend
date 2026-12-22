import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { sendSuccess } from '../../../utils/response.js';
import { calendarService } from '../services/calendar.service.js';

export const calendarController = {
  async listEvents(req, res, next) {
    try {
      const events = await calendarService.listEvents(req.user.id);
      sendSuccess(res, { events });
    } catch (err) {
      next(err);
    }
  },

  async createEvent(req, res, next) {
    try {
      const result = await calendarService.createEvent(req.user.id, req.body);
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  },

  async updateEvent(req, res, next) {
    try {
      const event = await calendarService.updateEvent(req.user.id, String(req.params.id), req.body);
      sendSuccess(res, event);
    } catch (err) {
      next(err);
    }
  },

  async deleteEvent(req, res, next) {
    try {
      const result = await calendarService.deleteEvent(req.user.id, String(req.params.id));
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async listConnections(req, res, next) {
    try {
      const result = await calendarService.listConnections(req.user.id);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async googleConnect(req, res, next) {
    try {
      const result = calendarService.startGoogleOAuth(req.user.id);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async googleCallback(req, res, next) {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Missing OAuth code or state parameter');
      }
      const connection = await calendarService.handleGoogleCallback(code, state);
      sendSuccess(res, { connected: true, connection });
    } catch (err) {
      next(err);
    }
  },

  async connectNative(req, res, next) {
    try {
      const connection = await calendarService.connectGoogleNative(req.user.id, req.body.serverAuthCode);
      sendSuccess(res, { connected: true, connection });
    } catch (err) {
      next(err);
    }
  },

  async sync(req, res, next) {
    try {
      const result = await calendarService.requestSync(req.user.id, req.requestId);
      sendSuccess(res, result, 202);
    } catch (err) {
      next(err);
    }
  },
};
