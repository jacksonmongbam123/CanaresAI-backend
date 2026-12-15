import {
  NotificationDeliveryRepository,
  NotificationPreferenceRepository,
  NotificationRepository,
} from '../../modules/notifications/notifications.repository.js';
import { UserRepository } from '../../modules/auth/auth.repository.js';
import { QUEUES, SOCKET_EVENTS } from '../../constants/events.js';
import { enqueueJob } from '../../queues/producers/job.producer.js';
import { isMailConfigured } from './mailer.js';
import { emitToUser } from '../../sockets/events.js';
import { logger } from '../../utils/logger.js';

/**
 * quietHoursStart/End are "HH:mm" 24h strings in the user's own timezone
 * (not UTC) — a person sets "22:00"-"07:00" meaning their local night,
 * wherever they are. Handles the overnight-wrap case (start > end) the way
 * every quiet-hours feature has to: 22:00-07:00 covers 22:00 through
 * midnight AND midnight through 07:00.
 */
function isWithinQuietHours(start, end, timezone) {
  if (!start || !end) return false;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone || 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const nowMinutes =
    Number(parts.find((p) => p.type === 'hour')?.value ?? 0) * 60 +
    Number(parts.find((p) => p.type === 'minute')?.value ?? 0);

  const toMinutes = (hhmm) => {
    const [h, m] = String(hhmm).split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const startMin = toMinutes(start);
  const endMin = toMinutes(end);
  if (startMin === endMin) return false;
  return startMin < endMin
    ? nowMinutes >= startMin && nowMinutes < endMin
    : nowMinutes >= startMin || nowMinutes < endMin;
}

// Default true so an existing pushEnabled user keeps getting every
// reminder/calendar/call push they already get today — these only narrow
// what pushEnabled already turned on, the same way quiet hours narrows it.
const CATEGORY_PREF_KEY = { reminder: 'reminderEnabled', calendar: 'calendarEnabled', call: 'callEnabled' };

export const notificationService = {
  async dispatch(params) {
    const existing = await NotificationRepository.findOne({
      userId: params.userId,
      idempotencyKey: params.idempotencyKey,
    });
    if (existing) return;

    let notification;
    try {
      notification = await NotificationRepository.create({
        userId: params.userId,
        type: params.type,
        title: params.title,
        body: params.body,
        readAt: null,
        idempotencyKey: params.idempotencyKey,
        metadata: params.metadata ?? {},
      });
    } catch (err) {
      // Two workers raced on the same idempotency key: the other one already delivered it
      if (err?.code === 11000) return;
      throw err;
    }

    const prefs = await NotificationPreferenceRepository.findOne({ userId: params.userId });
    const channels = ['in_app'];
    // Email is only queued when an SMTP server is configured, so deliveries never sit "queued" forever
    if (prefs?.emailEnabled && isMailConfigured()) channels.push('email');

    if (prefs?.pushEnabled) {
      const categoryKey = CATEGORY_PREF_KEY[params.type];
      const categoryAllowed = categoryKey ? prefs[categoryKey] !== false : true;

      const user = await UserRepository.findById(params.userId);
      const quiet =
        !params.bypassQuietHours &&
        isWithinQuietHours(prefs.quietHoursStart, prefs.quietHoursEnd, user?.timezone);
      // Quiet hours and the per-category toggle both suppress push
      // specifically — the phone shouldn't buzz at 2am, or for a category
      // someone has turned off — never the notification itself: it still
      // lands in_app (and by email, above) exactly as it would any other
      // time. This is why either case is simply left out of `channels`
      // rather than queued and then dropped: no push delivery row is ever
      // created for it, so nothing can be mismarked "delivered" for a send
      // that was deliberately skipped.
      if (!categoryAllowed) {
        logger.info('Push suppressed by category preference', { userId: params.userId, type: params.type });
      } else if (quiet) {
        logger.info('Push suppressed by quiet hours', { userId: params.userId, type: params.type });
      } else {
        channels.push('push');
      }
    }

    for (const channel of channels) {
      const delivery = await NotificationDeliveryRepository.create({
        userId: params.userId,
        notificationId: String(notification._id),
        channel,
        status: channel === 'in_app' ? 'delivered' : 'queued',
        deliveredAt: channel === 'in_app' ? new Date().toISOString() : null,
      });
      if (channel === 'email') {
        await enqueueJob(
          QUEUES.NOTIFICATION,
          'send-notification-email',
          { deliveryId: String(delivery._id) },
          { jobId: `notif-email-${String(delivery._id)}` }
        );
      }
      if (channel === 'push') {
        await enqueueJob(
          QUEUES.NOTIFICATION,
          'send-notification-push',
          { deliveryId: String(delivery._id) },
          { jobId: `notif-push-${String(delivery._id)}` }
        );
      }
    }

    emitToUser(params.userId, SOCKET_EVENTS.NOTIFICATION_NEW, notification);
    logger.info('Notification dispatched', {
      userId: params.userId,
      type: params.type,
      channels,
    });
  },
};
