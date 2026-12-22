import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';

export const calendarAdapter = {
  isGoogleConfigured() {
    return Boolean(
      env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET && env.GOOGLE_OAUTH_REDIRECT_URI
    );
  },

  isGoogleSigninConfigured() {
    return Boolean(env.GOOGLE_SIGNIN_WEB_CLIENT_ID && env.GOOGLE_SIGNIN_WEB_CLIENT_SECRET);
  },

  /**
   * Exchanges the one-time serverAuthCode the app's native GoogleSignin
   * (configured with offlineAccess + the calendar scope) hands back after
   * the device's own account picker, for a refresh/access token pair — the
   * native counterpart of exchangeGoogleCode below, used by
   * /calendar/google/connect-native instead of the browser-redirect flow.
   * redirect_uri is deliberately omitted: a serverAuthCode minted by a
   * mobile/native flow (not a redirect) is exchanged with no redirect_uri
   * at all, and Google rejects the exchange if one is sent.
   */
  async exchangeGoogleServerAuthCode(serverAuthCode) {
    if (!this.isGoogleSigninConfigured()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Google Sign-In OAuth credentials are not configured');
    }

    const body = new URLSearchParams({
      code: serverAuthCode,
      client_id: env.GOOGLE_SIGNIN_WEB_CLIENT_ID,
      client_secret: env.GOOGLE_SIGNIN_WEB_CLIENT_SECRET,
      grant_type: 'authorization_code',
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new AppError(502, ERROR_CODES.INTERNAL_ERROR, `Google server-auth-code exchange failed: ${errText}`);
    }

    const json = await res.json();
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      expiresIn: json.expires_in,
      scope: json.scope,
    };
  },

  buildGoogleAuthUrl(state) {
    if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_REDIRECT_URI) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Google Calendar OAuth credentials (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_REDIRECT_URI) are not configured.'
      );
    }

    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', env.GOOGLE_OAUTH_CLIENT_ID);
    url.searchParams.set('redirect_uri', env.GOOGLE_OAUTH_REDIRECT_URI);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('scope', 'https://www.googleapis.com/auth/calendar');
    url.searchParams.set('state', state);
    return url.toString();
  },

  async exchangeGoogleCode(code) {
    if (!this.isGoogleConfigured()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Google OAuth credentials are not configured');
    }

    const body = new URLSearchParams({
      code,
      client_id: env.GOOGLE_OAUTH_CLIENT_ID,
      client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
      redirect_uri: env.GOOGLE_OAUTH_REDIRECT_URI,
      grant_type: 'authorization_code',
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new AppError(502, ERROR_CODES.INTERNAL_ERROR, `Google token exchange failed: ${errText}`);
    }

    const json = await res.json();
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token,
      expiresIn: json.expires_in,
      scope: json.scope,
    };
  },

  async refreshGoogleAccessToken(refreshToken) {
    if (!this.isGoogleConfigured()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Google OAuth credentials are not configured');
    }

    const body = new URLSearchParams({
      refresh_token: refreshToken,
      client_id: env.GOOGLE_OAUTH_CLIENT_ID,
      client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
      grant_type: 'refresh_token',
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

    if (!res.ok) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Google refresh token expired or revoked');
    }

    const json = await res.json();
    return { accessToken: json.access_token, expiresIn: json.expires_in };
  },

  /**
   * Google wants a date-only object for an all-day entry and a dateTime for a
   * timed one. The app stores both as ISO instants, so a whole-day span that
   * starts and ends at midnight UTC is treated as all-day.
   */
  toGoogleEventTimes(startIso, endIso, timezone) {
    const start = new Date(startIso);
    const end = new Date(endIso);
    const DAY = 86400000;
    const midnightUtc = (d) =>
      d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
    const allDay =
      midnightUtc(start) && midnightUtc(end) && (end - start) % DAY === 0 && end > start;

    if (allDay) {
      return {
        start: { date: start.toISOString().slice(0, 10) },
        end: { date: end.toISOString().slice(0, 10) },
      };
    }
    return {
      start: { dateTime: start.toISOString(), timeZone: timezone || 'UTC' },
      end: { dateTime: end.toISOString(), timeZone: timezone || 'UTC' },
    };
  },

  async insertGoogleEvent({ accessToken, event }) {
    const res = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });
    if (!res.ok) {
      const detail = await res.text();
      throw new AppError(502, ERROR_CODES.INTERNAL_ERROR, `Google Calendar insert failed (HTTP ${res.status}): ${detail}`);
    }
    return res.json();
  },

  async patchGoogleEvent({ accessToken, externalEventId, event }) {
    const res = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(externalEventId)}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      }
    );
    if (!res.ok) {
      const detail = await res.text();
      throw new AppError(502, ERROR_CODES.INTERNAL_ERROR, `Google Calendar update failed (HTTP ${res.status}): ${detail}`);
    }
    return res.json();
  },

  async deleteGoogleEvent({ accessToken, externalEventId }) {
    const res = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(externalEventId)}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${accessToken}` } }
    );
    // 410 means it is already gone, which is the outcome we wanted.
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      const detail = await res.text();
      throw new AppError(502, ERROR_CODES.INTERNAL_ERROR, `Google Calendar delete failed (HTTP ${res.status}): ${detail}`);
    }
    return { deleted: true };
  },

  async fetchGoogleEvents(params) {
    const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    url.searchParams.set('singleEvents', 'false');
    url.searchParams.set('maxResults', '250');
    if (params.pageToken) {
      url.searchParams.set('pageToken', params.pageToken);
    }
    if (params.syncToken) {
      url.searchParams.set('syncToken', params.syncToken);
    } else {
      const timeMin = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      url.searchParams.set('timeMin', timeMin);
    }

    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${params.accessToken}` },
    });

    if (res.status === 410) {
      // The saved sync token has expired; the caller must start a full sync
      const err = new AppError(409, ERROR_CODES.CONFLICT, 'Google Calendar sync token expired');
      err.syncTokenExpired = true;
      throw err;
    }
    if (!res.ok) {
      throw new AppError(502, ERROR_CODES.INTERNAL_ERROR, `Google Calendar sync failed (HTTP ${res.status})`);
    }

    return res.json();
  },
};
