import jwt from 'jsonwebtoken';
import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { QUEUES, SOCKET_EVENTS } from '../../../constants/events.js';
import { enqueueJob } from '../../../queues/producers/job.producer.js';
import { calendarAdapter } from '../../../services/calendar/calendar.adapter.js';
import { emitToUser } from '../../../sockets/events.js';
import { encryptSensitiveText } from '../../../utils/crypto.js';
import {
  CalendarConnectionRepository,
  CalendarEventRepository,
} from '../calendar.repository.js';

function sanitizeConnection(conn) {
  const { encryptedRefreshToken: _omitRefresh, accessToken: _omitAccess, ...safe } = conn;
  return safe;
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

    const created = await CalendarEventRepository.create({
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
      status: 'confirmed',
    });

    emitToUser(userId, SOCKET_EVENTS.CALENDAR_UPDATED, { action: 'created', event: created });

    return {
      event: created,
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

    const updated = await CalendarEventRepository.updateOne(
      { _id: eventId, userId },
      {
        ...updates,
        ...(updates.startAt ? { startAt: nextStart.toISOString() } : {}),
        ...(updates.endAt ? { endAt: nextEnd.toISOString() } : {}),
      }
    );
    emitToUser(userId, SOCKET_EVENTS.CALENDAR_UPDATED, { action: 'updated', event: updated });
    return updated;
  },

  async deleteEvent(userId, eventId) {
    const deleted = await CalendarEventRepository.deleteOne({ _id: eventId, userId });
    if (!deleted) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Calendar event not found');
    emitToUser(userId, SOCKET_EVENTS.CALENDAR_UPDATED, { action: 'deleted', eventId });
    return { deleted: true, eventId };
  },

  async listConnections(userId) {
    const connections = await CalendarConnectionRepository.findMany({ userId });
    return {
      googleOAuthConfigured: calendarAdapter.isGoogleConfigured(),
      connections: connections.map(sanitizeConnection),
    };
  },

  startGoogleOAuth(userId) {
    const state = jwt.sign({ sub: userId, purpose: 'google_calendar_oauth' }, env.JWT_ACCESS_SECRET, {
      expiresIn: '10m',
    });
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
    const expiresAt = new Date(Date.now() + (Number(tokens.expiresIn) || 3600) * 1000).toISOString();

    const existing = await CalendarConnectionRepository.findOne({
      userId: payload.sub,
      provider: 'google',
    });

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
        { _id: existing._id, userId: payload.sub },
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
      userId: payload.sub,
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
