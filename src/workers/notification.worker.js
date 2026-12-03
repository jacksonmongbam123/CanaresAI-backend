import { UserRepository } from '../modules/auth/auth.repository.js';
import {
  NotificationDeliveryRepository,
  NotificationRepository,
} from '../modules/notifications/notifications.repository.js';
import { sendMail } from '../services/email/mailer.js';
import { logger } from '../utils/logger.js';

/** Sends the email for one queued notification delivery and records the outcome. */
export async function processNotificationJob(data) {
  const deliveryId = String(data.deliveryId || '');
  if (!deliveryId) return;

  const delivery = await NotificationDeliveryRepository.findOne({ _id: deliveryId });
  if (!delivery || delivery.status !== 'queued' || delivery.channel !== 'email') return;

  const [notification, user] = await Promise.all([
    NotificationRepository.findOne({ _id: String(delivery.notificationId) }),
    UserRepository.findById(String(delivery.userId)),
  ]);

  let sent = false;
  if (notification && user && user.status === 'active') {
    const result = await sendMail({
      to: user.email,
      subject: notification.title,
      text: `${notification.body}\n\nYou are receiving this because email notifications are switched on in your account.`,
    });
    sent = result.sent;
  }

  await NotificationDeliveryRepository.updateOne(
    { _id: deliveryId },
    sent ? { status: 'delivered', deliveredAt: new Date().toISOString() } : { status: 'failed' }
  );
  logger.debug('Notification email delivery processed', { deliveryId, sent });
}
