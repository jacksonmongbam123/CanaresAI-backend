import jwt from 'jsonwebtoken';
import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES, SOCKET_EVENTS } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { calendarAdapter } from '../../../services/calendar/calendar.adapter.js';
import { emitToUser } from '../../../sockets/events.js';
import { decryptSensitiveText, encryptSensitiveText } from '../../../utils/crypto.js';
import { logger } from '../../../utils/logger.js';
import {
  CalendarConnectionRepository,
  CalendarEventRepository,
} from '../calendar.repository.js';

function sanitizeConnection(conn) {
  const { encryptedRefreshToken: _omitRefresh, accessToken: _omitAccess, ...safe } = conn;
  return safe;
}

/**
 * An access token good for the next minute, refreshing it when needed, or
 * null when the user has no active Google connection. Writes to Google are
 * best-effort: a user with no connection still gets their local event.
 */
export async function getGoogleAccessToken(userId) {
  const conn = await CalendarConnectionRepository.findOne({ userId, provider: 'google', status: 'active' });
  if (!conn) return null;

  const expired =
    !conn.accessTokenExpiresAt || new Date(conn.accessTokenExpiresAt).getTime() <= Date.now() + 60_000;
  if (conn.accessToken && !expired) return conn.accessToken;

  const refreshed = await calendarAdapter.refreshGoogleAccessToken(
    decryptSensitiveText(conn.encryptedRefreshToken)
  );
  await CalendarConnectionRepository.updateOne(
    { _id: conn._id, userId },
    {
      accessToken: refreshed.accessToken,
      accessTokenExpiresAt: new Date(Date.now() + refreshed.expiresIn * 1000).toISOString(),
    }
  );
  return refreshed.accessToken;
}

function findOverlappingEvents(candidateStart, candidateEnd, events, excludeEventId) {
  return events.filter((evt) => {
    if (evt.status === 'cancelled') return false;
    if (excludeEventId && String(evt._id) === excludeEventId) return false;
    const s = new Date(evt.startAt);
    const e = new Date(evt.endAt);
    return candidateStart < e && candidateEnd > s;
  });
}

/**
 * Shared by both the browser-redirect flow (handleGoogleCallback) and the
 * native-picker flow (connectGoogleNative): turns a fresh token-exchange
 * result into a stored/updated CalendarConnection.
 */
async function saveGoogleConnection(userId, tokens) {
  const expiresAt = new Date(Date.now() + (Number(tokens.expiresIn) || 3600) * 1000).toISOString();

  const existing = await CalendarConnectionRepository.findOne({ userId, provider: 'google' });

  // Google only returns a refresh token on first consent. Keep the stored one on a
  // reconnect; an access token must never be saved in its place because it cannot refresh.
  let encryptedRefreshToken;
  if (tokens.refreshToken) {
    encryptedRefreshToken = encryptSensitiveText(tokens.refreshToken);
  } else if (existing?.encryptedRefreshToken) {
    encryptedRefreshToken = existing.encryptedRefreshToken;
  } else {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Google did not return a refresh token. Remove this app under your Google account permissions, then connect again.'
    );
  }

  if (existing) {
    const updated = await CalendarConnectionRepository.updateOne(
      { _id: existing._id, userId },
      {
        encryptedRefreshToken,
        accessToken: tokens.accessToken,
        accessTokenExpiresAt: expiresAt,
        status: 'active',
      }
    );
    return updated ? sanitizeConnection(updated) : null;
  }

  const created = await CalendarConnectionRepository.create({
    userId,
    provider: 'google',
    accountEmail: null,
    encryptedRefreshToken,
    accessToken: tokens.accessToken,
    accessTokenExpiresAt: expiresAt,
    syncToken: null,
    status: 'active',
    lastSyncedAt: null,
  });

  return sanitizeConnection(created);
}

export const calendarService = {
  async listEvents(userId) {
    const events = await CalendarEventRepository.findMany(
      { userId },
      { sort: { startAt: 1 }, limit: 250 }
    );

    return events.map((evt) => {
      const conflicts = findOverlappingEvents(
        new Date(evt.startAt),
        new Date(evt.endAt),
        events,
        String(evt._id)
      ).map((c) => ({ id: String(c._id), title: c.title, startAt: c.startAt, endAt: c.endAt }));

      return { ...evt, conflicts };
    });
  },

  async createEvent(userId, input) {
    const start = new Date(input.startAt);
    const end = new Date(input.endAt);
    if (end <= start) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Event endAt must be after startAt');
    }

    const existingEvents = await CalendarEventRepository.findMany({ userId, status: 'confirmed' });
    const conflicts = findOverlappingEvents(start, end, existingEvents);

    let created = await CalendarEventRepository.create({
      userId,
      title: input.title,
      description: input.description ?? '',
      startAt: start.toISOString(),
      endAt: end.toISOString(),
      timezone: input.timezone,
      source: 'internal',
      externalEventId: null,
      recurrenceRule: input.recurrenceRule ?? null,
      exceptions: [],
      reminderSentAt: null,
      callEscalationEnabled: input.callEscalationEnabled !== false,
      status: 'confirmed',
    });

    // Push to Google so the entry shows on the user's other devices. A
    // failure here must not lose the event, so it is logged and reported
    // rather than thrown.
    let pushedToGoogle = false;
    let pushError = null;
    try {
      const accessToken = await getGoogleAccessToken(userId);
      if (accessToken) {
        const remote = await calendarAdapter.insertGoogleEvent({
          accessToken,
          event: {
            summary: input.title,
            description: input.description ?? '',
            ...calendarAdapter.toGoogleEventTimes(start.toISOString(), end.toISOString(), input.timezone),
            ...(input.recurrenceRule ? { recurrence: [input.recurrenceRule] } : {}),
          },
        });
        const updated = await CalendarEventRepository.updateOne(
          { _id: created._id, userId },
          { source: 'google', externalEventId: remote.id }
        );
        if (updated) created = updated;
        pushedToGoogle = true;
      }
    } catch (err) {
      pushError = err instanceof Error ? err.message : String(err);
      logger.warn('Failed to push event to Google Calendar', { userId, error: pushError });
    }

    emitToUser(userId, SOCKET_EVENTS.CALENDAR_UPDATED, { action: 'created', event: created });

    return {
      event: created,
      pushedToGoogle,
      pushError,
      conflicts: conflicts.map((c) => ({
        id: String(c._id),
        title: c.title,
        startAt: c.startAt,
        endAt: c.endAt,
      })),
    };
  },

  async updateEvent(userId, eventId, updates) {
    const existing = await CalendarEventRepository.findOne({ _id: eventId, userId });
    if (!existing) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Calendar event not found');

    const nextStart = updates.startAt ? new Date(String(updates.startAt)) : new Date(existing.startAt);
    const nextEnd = updates.endAt ? new Date(String(updates.endAt)) : new Date(existing.endAt);
    if (nextEnd <= nextStart) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Event endAt must be after startAt');
    }

    // A reschedule earns its own "starting soon" notification — reset the
    // flag whenever startAt actually moves, not on every unrelated edit.
    const startMoved = updates.startAt && nextStart.getTime() !== new Date(existing.startAt).getTime();

    const updated = await CalendarEventRepository.updateOne(
      { _id: eventId, userId },
      {
        ...updates,
        ...(updates.startAt ? { startAt: nextStart.toISOString() } : {}),
        ...(updates.endAt ? { endAt: nextEnd.toISOString() } : {}),
        ...(startMoved ? { reminderSentAt: null } : {}),
      }
    );

    if (existing.externalEventId) {
      try {
        const accessToken = await getGoogleAccessToken(userId);
        if (accessToken) {
          await calendarAdapter.patchGoogleEvent({
            accessToken,
            externalEventId: existing.externalEventId,
            event: {
              ...(updates.title ? { summary: updates.title } : {}),
              ...(updates.description !== undefined ? { description: updates.description } : {}),
              ...calendarAdapter.toGoogleEventTimes(
                nextStart.toISOString(),
                nextEnd.toISOString(),
                updates.timezone || existing.timezone
              ),
            },
          });
        }
      } catch (err) {
        logger.warn('Failed to update event on Google Calendar', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    emitToUser(userId, SOCKET_EVENTS.CALENDAR_UPDATED, { action: 'updated', event: updated });
    return updated;
  },

  async deleteEvent(userId, eventId) {
    // Read it first: once deleted locally the Google id is gone with it.
    const existing = await CalendarEventRepository.findOne({ _id: eventId, userId });

    const deleted = await CalendarEventRepository.deleteOne({ _id: eventId, userId });
    if (!deleted) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Calendar event not found');

    if (existing?.externalEventId) {
      try {
        const accessToken = await getGoogleAccessToken(userId);
        if (accessToken) {
          await calendarAdapter.deleteGoogleEvent({
            accessToken,
            externalEventId: existing.externalEventId,
          });
        }
      } catch (err) {
        logger.warn('Failed to delete event on Google Calendar', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    emitToUser(userId, SOCKET_EVENTS.CALENDAR_UPDATED, { action: 'deleted', eventId });
    return { deleted: true, eventId };
  },

  async listConnections(userId) {
    const connections = await CalendarConnectionRepository.findMany({ userId });
    return {
      googleOAuthConfigured: calendarAdapter.isGoogleConfigured(),
      googleSigninConfigured: calendarAdapter.isGoogleSigninConfigured(),
      connections: connections.map(sanitizeConnection),
    };
  },

  /**
   * `popup` rides inside the signed state JWT, not as a separate query
   * param on the callback — Google's redirect_uri is fixed and only ever
   * echoes back `code` and `state` verbatim, so `state` is the only channel
   * guaranteed to survive the round trip to Google and back. It's what
   * tells googleCallback below whether to tell the frontend popup to close
   * itself (see calendar.controller.js's googleCallback).
   */
  startGoogleOAuth(userId, { popup = false } = {}) {
    const state = jwt.sign(
      { sub: userId, purpose: 'google_calendar_oauth', popup: !!popup },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '10m' }
    );
    const authUrl = calendarAdapter.buildGoogleAuthUrl(state);
    return { authUrl };
  },

  async handleGoogleCallback(code, state) {
    let payload;
    try {
      payload = jwt.verify(state, env.JWT_ACCESS_SECRET);
    } catch {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid or expired OAuth state parameter');
    }

    if (payload.purpose !== 'google_calendar_oauth') {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid OAuth state purpose');
    }

    const tokens = await calendarAdapter.exchangeGoogleCode(code);
    return saveGoogleConnection(payload.sub, tokens);
  },

  /**
   * Native counterpart of handleGoogleCallback: the app's own native
   * GoogleSignin account picker (no browser, see useGoogleCalendarConnect.ts
   * in the frontend repo) hands back a one-time serverAuthCode instead of a
   * redirect code+state pair — already tied to the authenticated user
   * making this request, so there's no state parameter to verify.
   */
  async connectGoogleNative(userId, serverAuthCode) {
    const tokens = await calendarAdapter.exchangeGoogleServerAuthCode(serverAuthCode);
    return saveGoogleConnection(userId, tokens);
  },

  async requestSync(userId, requestId) {
    const conn = await CalendarConnectionRepository.findOne({ userId, provider: 'google', status: 'active' });
    if (!conn) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'No active Google Calendar connection found');
    }

    await enqueueJob(
      QUEUES.CALENDAR_SYNC,
      'sync-google-calendar',
      { userId, connectionId: String(conn._id), requestId },
      { jobId: `cal-sync-${userId}-${Date.now()}` }
    );

    return { status: 'queued', connectionId: String(conn._id) };
  },

  async checkAvailability(userId, dateIso) {
    // The date can come from an AI-extracted value; fall back to today if it is not a real date
    let dayStart = new Date(dateIso);
    if (Number.isNaN(dayStart.getTime())) dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const events = await CalendarEventRepository.findMany({ userId, status: 'confirmed' });
    const dayEvents = events.filter((e) => {
      const s = new Date(e.startAt);
      const end = new Date(e.endAt);
      return s < dayEnd && end > dayStart;
    });

    return {
      date: dayStart.toISOString().slice(0, 10),
      busyCount: dayEvents.length,
      busySlots: dayEvents.map((e) => ({
        title: e.title,
        startAt: e.startAt,
        endAt: e.endAt,
        timezone: e.timezone,
      })),
    };
  },
};
