import { SOCKET_EVENTS } from '../constants/events.js';
import {
  CalendarConnectionRepository,
  CalendarEventRepository,
  CalendarSyncLogRepository,
} from '../modules/calendar/calendar.repository.js';
import { calendarAdapter } from '../services/calendar/calendar.adapter.js';
import { emitToUser } from '../sockets/events.js';
import { decryptSensitiveText } from '../utils/crypto.js';
import { logger } from '../utils/logger.js';

export async function processCalendarSyncJob(data) {
  const userId = String(data.userId || '');
  const connectionId = String(data.connectionId || '');
  if (!userId || !connectionId) return;

  const conn = await CalendarConnectionRepository.findOne({ _id: connectionId, userId });
  if (!conn || conn.status !== 'active') return;

  const syncLog = await CalendarSyncLogRepository.create({
    userId,
    connectionId,
    status: 'started',
    eventsPulled: 0,
    eventsPushed: 0,
    errorMessage: null,
  });

  try {
    let accessToken = conn.accessToken;
    const isExpired =
      !conn.accessTokenExpiresAt ||
      new Date(conn.accessTokenExpiresAt).getTime() <= Date.now() + 60_000;

    if (!accessToken || isExpired) {
      const refreshToken = decryptSensitiveText(conn.encryptedRefreshToken);
      const refreshed = await calendarAdapter.refreshGoogleAccessToken(refreshToken);
      accessToken = refreshed.accessToken;
      await CalendarConnectionRepository.updateOne(
        { _id: connectionId, userId },
        {
          accessToken,
          accessTokenExpiresAt: new Date(Date.now() + refreshed.expiresIn * 1000).toISOString(),
        }
      );
    }

    // Google returns events in pages; the next sync token only arrives with the last page
    let syncToken = conn.syncToken || null;
    let pageToken;
    let nextSyncToken = null;
    const items = [];
    for (let page = 0; page < 40; page++) {
      let remote;
      try {
        remote = await calendarAdapter.fetchGoogleEvents({ accessToken, syncToken, pageToken });
      } catch (err) {
        if (err?.syncTokenExpired && syncToken) {
          // Expired sync token: forget it and pull everything again
          syncToken = null;
          pageToken = undefined;
          items.length = 0;
          continue;
        }
        throw err;
      }
      items.push(...(remote.items || []));
      nextSyncToken = remote.nextSyncToken ?? nextSyncToken;
      pageToken = remote.nextPageToken;
      if (!pageToken) break;
    }

    let pulled = 0;
    for (const item of items) {
      const existing = await CalendarEventRepository.findOne({
        userId,
        source: 'google',
        externalEventId: item.id,
      });

      // Deleted events arrive with only an id and status: mark the local copy cancelled
      if (item.status === 'cancelled') {
        if (existing) {
          await CalendarEventRepository.updateOne({ _id: existing._id, userId }, { status: 'cancelled' });
          pulled++;
        }
        continue;
      }

      const startIso = item.start?.dateTime || item.start?.date;
      const endIso = item.end?.dateTime || item.end?.date;
      if (!startIso || !endIso) continue;

      const payload = {
        userId,
        title: item.summary || '(Untitled Event)',
        description: item.description || '',
        startAt: new Date(startIso).toISOString(),
        endAt: new Date(endIso).toISOString(),
        timezone: item.start?.timeZone || 'UTC',
        source: 'google',
        externalEventId: item.id,
        recurrenceRule: item.recurrence?.[0] ?? null,
        exceptions: [],
        status: 'confirmed',
      };

      if (existing) {
        // A pull that moves startAt earns the event a fresh "starting soon"
        // reminder, same as an edit made in-app (see calendar.service.js).
        const startMoved = new Date(payload.startAt).getTime() !== new Date(existing.startAt).getTime();
        await CalendarEventRepository.updateOne(
          { _id: existing._id, userId },
          { ...payload, ...(startMoved ? { reminderSentAt: null } : {}) }
        );
      } else {
        await CalendarEventRepository.create({ ...payload, reminderSentAt: null });
      }
      pulled++;
    }

    await CalendarConnectionRepository.updateOne(
      { _id: connectionId, userId },
      {
        syncToken: nextSyncToken ?? syncToken,
        lastSyncedAt: new Date().toISOString(),
      }
    );

    await CalendarSyncLogRepository.updateOne(
      { _id: syncLog._id },
      { status: 'completed', eventsPulled: pulled }
    );

    emitToUser(userId, SOCKET_EVENTS.CALENDAR_UPDATED, { action: 'synced', eventsPulled: pulled });
    logger.info('Calendar sync worker completed', { userId, eventsPulled: pulled });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await CalendarSyncLogRepository.updateOne(
      { _id: syncLog._id },
      { status: 'failed', errorMessage }
    );
    logger.error('Calendar sync worker failed', { userId, error: errorMessage });
  }
}
