import {
  NotificationDeliveryRepository,
  NotificationPreferenceRepository,
  NotificationRepository,
} from '../../modules/notifications/notifications.repository.js';
import { SOCKET_EVENTS } from '../../constants/events.js';
import { emitToUser } from '../../sockets/events.js';
import { logger } from '../../utils/logger.js';

export const notificationService = {
  async dispatch(params) {
    const existing = await NotificationRepository.findOne({
      userId: params.userId,
      idempotencyKey: params.idempotencyKey,
    });
    if (existing) return;

    const notification = await NotificationRepository.create({
      userId: params.userId,
      type: params.type,
      title: params.title,
      body: params.body,
      readAt: null,
      idempotencyKey: params.idempotencyKey,
      metadata: params.metadata ?? {},
    });

    const prefs = await NotificationPreferenceRepository.findOne({ userId: params.userId });
    const channels = ['in_app'];
    if (prefs?.emailEnabled) channels.push('email');
    if (prefs?.pushEnabled) channels.push('push');

    for (const channel of channels) {
      await NotificationDeliveryRepository.create({
        userId: params.userId,
        notificationId: String(notification._id),
        channel,
        status: channel === 'in_app' ? 'delivered' : 'queued',
        deliveredAt: channel === 'in_app' ? new Date().toISOString() : null,
      });
    }

    emitToUser(params.userId, SOCKET_EVENTS.NOTIFICATION_NEW, notification);
    logger.info('Notification dispatched', {
      userId: params.userId,
      type: params.type,
      channels,
    });
  },
};
