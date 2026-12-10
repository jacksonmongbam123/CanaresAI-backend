import { CollectionRepository } from '../../utils/store.js';
import {
  DevicePushTokenModel,
  NotificationDeliveryModel,
  NotificationModel,
  NotificationPreferenceModel,
} from './models/notifications.model.js';

export const NotificationRepository = new CollectionRepository('notifications', NotificationModel);
export const NotificationDeliveryRepository = new CollectionRepository(
  'notificationDeliveries',
  NotificationDeliveryModel
);
export const NotificationPreferenceRepository = new CollectionRepository(
  'notificationPreferences',
  NotificationPreferenceModel
);
export const DevicePushTokenRepository = new CollectionRepository(
  'devicePushTokens',
  DevicePushTokenModel
);
