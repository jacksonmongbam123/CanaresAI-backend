import { NotificationDeliveryRepository } from '../modules/notifications/notifications.repository.js';
import { logger } from '../utils/logger.js';

export async function processNotificationJob(data) {
  const deliveryId = String(data.deliveryId || '');
  if (!deliveryId) return;

  await NotificationDeliveryRepository.updateOne(
    { _id: deliveryId },
    { status: 'delivered', deliveredAt: new Date().toISOString() }
  );
  logger.debug('Notification delivery worker completed', { deliveryId });
}
