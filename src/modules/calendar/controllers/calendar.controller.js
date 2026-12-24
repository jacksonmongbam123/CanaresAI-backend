import jwt from 'jsonwebtoken';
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

  /** `?popup=1` means the frontend opened this flow in a popup window
   * rather than redirecting the full tab (see the frontend's
   * useGoogleCalendarConnect.web.ts) — carried through to googleCallback
   * below via the signed state JWT, since that's the only thing Google's
   * redirect is guaranteed to echo back unchanged. */
  async googleConnect(req, res, next) {
    try {
      const popup = req.query.popup === '1';
      const result = calendarService.startGoogleOAuth(req.user.id, { popup });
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
   *
   * Forwards a `popup=1` flag on to that redirect whenever the state JWT
   * carries one (see startGoogleOAuth above) — the frontend's /events page
   * uses that to close itself immediately instead of showing the full app.
   * This uses jwt.decode (unverified) purely to recover that flag, even on
   * a failure path below; calendarService.handleGoogleCallback is still the
   * one that verifies the signature before trusting anything else in it.
   */
  async googleCallback(req, res) {
    const eventsUrl = `${env.FRONTEND_WEB_URL.replace(/\/+$/, '')}/events`;
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    let popup = false;
    try {
      const decoded = jwt.decode(state);
      popup = !!(decoded && typeof decoded === 'object' && decoded.popup);
    } catch {
      // Unreadable state — falls through to a normal (non-popup) redirect;
      // handleGoogleCallback below reports the real error either way.
    }
    const popupSuffix = popup ? '&popup=1' : '';
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : '';
      if (!code || !state) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Missing OAuth code or state parameter');
      }
      await calendarService.handleGoogleCallback(code, state);
      res.redirect(302, `${eventsUrl}?calendar=connected${popupSuffix}`);
    } catch (err) {
      const message = err instanceof AppError ? err.message : 'Could not connect Google Calendar.';
      logger.warn('Google Calendar OAuth callback failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      res.redirect(302, `${eventsUrl}?calendar=error&message=${encodeURIComponent(message)}${popupSuffix}`);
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
