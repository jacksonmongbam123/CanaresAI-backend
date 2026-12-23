import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { sendSuccess } from '../../../utils/response.js';
import { calendarService } from '../services/calendar.service.js';
import { env } from '../../../../config/env.js';
import { logger } from '../../../utils/logger.js';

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

  /**
   * Google lands the browser on THIS backend URL at the end of the
   * web/browser-redirect OAuth flow (it's what GOOGLE_OAUTH_REDIRECT_URI
   * points at) — not on the frontend. Answering with JSON here, as this
   * used to, leaves the person staring at raw API output instead of back
   * in the app, so this redirects to the frontend's events tab instead,
   * success or failure, rather than ever rendering a response itself.
   */
  async googleCallback(req, res) {
    const eventsUrl = `${env.FRONTEND_WEB_URL.replace(/\/+$/, '')}/events`;
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!code || !state) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Missing OAuth code or state parameter');
      }
      await calendarService.handleGoogleCallback(code, state);
      res.redirect(302, `${eventsUrl}?calendar=connected`);
    } catch (err) {
      const message = err instanceof AppError ? err.message : 'Could not connect Google Calendar.';
      logger.warn('Google Calendar OAuth callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      res.redirect(302, `${eventsUrl}?calendar=error&message=${encodeURIComponent(message)}`);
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
