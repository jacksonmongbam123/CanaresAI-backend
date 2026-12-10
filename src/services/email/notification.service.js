import {
  NotificationDeliveryRepository,
  NotificationPreferenceRepository,
  NotificationRepository,
} from '../../modules/notifications/notifications.repository.js';
import { QUEUES, SOCKET_EVENTS } from '../../constants/events.js';
import { enqueueJob } from '../../queues/producers/job.producer.js';
import { isMailConfigured } from './mailer.js';
import { emitToUser } from '../../sockets/events.js';
import { logger } from '../../utils/logger.js';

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
    if (prefs?.pushEnabled) channels.push('push');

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
