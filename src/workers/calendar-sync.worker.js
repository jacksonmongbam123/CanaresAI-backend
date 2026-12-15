import { SOCKET_EVENTS } from '../constants/events.js';
import {
  CalendarConnectionRepository,
  CalendarEventRepository,
  CalendarSyncLogRepository,
} from '../modules/calendar/calendar.repository.js';
import { calendarAdapter } from '../services/calendar/calendar.adapter.js';
import { notificationService } from '../services/email/notification.service.js';
import { emitToUser } from '../sockets/events.js';
import { decryptSensitiveText } from '../utils/crypto.js';
import { formatClockTime } from '../utils/timezone.js';
import { logger } from '../utils/logger.js';

export async function processCalendarSyncJob(data) {
  const userId = String(data.userId || '');
  const connectionId = String(data.connectionId || '');
  if (!userId || !connectionId) return;

  const conn = await CalendarConnectionRepository.findOne({ _id: connectionId, userId });
  if (!conn || conn.status !== 'active') return;
  // A brand-new connection's first sync pulls the person's entire existing
  // calendar — every item arrives as "new" from this worker's point of view,
  // but none of it is actually new information to them. Only once a
  // connection has synced before does "new event" mean what it says.
  const isFirstSync = !conn.lastSyncedAt;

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
          // Only once per event, and only for one that was actually live —
          // a cancellation Google redelivers on a later sync (same id,
          // still status: cancelled) must not re-notify; the idempotency
          // key alone would already catch that, but checking the prior
          // status here avoids even attempting the dispatch for the common
          // steady-state case of an already-cancelled event reappearing in
          // an incremental sync page.
          if (existing.status !== 'cancelled') {
            await notificationService.dispatch({
              userId,
              type: 'calendar',
              title: `Cancelled: ${existing.title}`,
              body: `This event was cancelled on your calendar.`,
              idempotencyKey: `evt-cancelled:${item.id}`,
              metadata: { eventId: String(existing._id) },
            });
          }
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
        // Google's incremental sync (syncToken) only returns items that
        // actually changed upstream, so an existing item reappearing here is
        // a real edit, not a no-op re-list — except after an expired
        // syncToken forces a full re-pull (see the catch above), which
        // reappears every event whether changed or not. The idempotencyKey
        // folds in the fields that matter (start/end/title), so a full
        // re-pull of an unchanged event is a no-op dispatch, while a genuine
        // reschedule or rename still gets its own notification.
        await notificationService.dispatch({
          userId,
          type: 'calendar',
          title: `Updated: ${payload.title}`,
          body: `Now starts at ${formatClockTime(payload.startAt, payload.timezone)}.`,
          idempotencyKey: `evt-updated:${item.id}:${payload.startAt}:${payload.endAt}:${payload.title}`,
          metadata: { eventId: String(existing._id) },
        });
      } else {
        const created = await CalendarEventRepository.create({ ...payload, reminderSentAt: null });
        if (!isFirstSync) {
          await notificationService.dispatch({
            userId,
            type: 'calendar',
            title: `New event: ${payload.title}`,
            body: `Starts ${formatClockTime(payload.startAt, payload.timezone)}.`,
            idempotencyKey: `evt-new:${item.id}`,
            metadata: { eventId: String(created._id) },
          });
        }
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
