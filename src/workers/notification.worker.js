import { UserRepository } from '../modules/auth/auth.repository.js';
import {
  DevicePushTokenRepository,
  NotificationDeliveryRepository,
  NotificationRepository,
} from '../modules/notifications/notifications.repository.js';
import { sendMail } from '../services/email/mailer.js';
import { expoPushAdapter } from '../services/push/expo-push.adapter.js';
import { logger } from '../utils/logger.js';

// Mirrors ANDROID_NOTIFICATION_CHANNELS in the frontend's src/lib/permissions.ts
// — the id strings must match exactly on both sides. Notification.type values
// without an explicit mapping (document, ocr) fall back to 'default', which
// the app also creates, rather than silently landing on Android's own
// undocumented default channel.
const ANDROID_CHANNEL_BY_TYPE = {
  reminder: 'reminders',
  calendar: 'events',
  call: 'calls',
  system: 'important',
};

async function processEmailDelivery(delivery) {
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
    { _id: String(delivery._id) },
    sent ? { status: 'delivered', deliveredAt: new Date().toISOString() } : { status: 'failed' }
  );
  logger.debug('Notification email delivery processed', { deliveryId: String(delivery._id), sent });
}

/**
 * Pushes go to every device the user is currently registered on (most people
 * have one phone, but nothing here assumes that). A single delivery row can
 * fan out to several Expo push messages; the row is marked delivered as long
 * as at least one device actually accepted it.
 */
async function processPushDelivery(delivery) {
  const [notification, tokens] = await Promise.all([
    NotificationRepository.findOne({ _id: String(delivery.notificationId) }),
    DevicePushTokenRepository.findMany({ userId: String(delivery.userId) }),
  ]);

  let sent = false;
  if (!notification) {
    logger.warn('Push delivery skipped: notification no longer exists', {
      deliveryId: String(delivery._id),
      notificationId: String(delivery.notificationId),
    });
  } else if (!tokens.length) {
    // The most common reason this fires silently: the device never actually
    // registered a push token with the backend (e.g. the native app granted
    // the OS permission but registerForPushNotifications()'s own request
    // failed afterwards — no EAS project id, or the Expo push token mint
    // itself errored) — see pushNotifications.ts for every reason that call
    // can come back empty.
    logger.warn('Push delivery skipped: no device token registered for this user', {
      deliveryId: String(delivery._id),
      userId: String(delivery.userId),
    });
  } else {
    const messages = tokens.map((t) => ({
      to: t.token,
      title: notification.title,
      body: notification.body,
      sound: 'default',
      priority: 'high',
      // Android-only — ignored by Expo on iOS. Must match one of the channel
      // ids the app actually creates (src/lib/permissions.ts,
      // ANDROID_NOTIFICATION_CHANNELS) or Android silently falls back to its
      // own default channel with no custom importance/sound.
      channelId: ANDROID_CHANNEL_BY_TYPE[notification.type] ?? 'default',
      data: {
        notificationId: String(notification._id),
        type: notification.type,
        metadata: notification.metadata ?? {},
      },
    }));

    const receipts = await expoPushAdapter.send(messages);
    sent = receipts.some((r) => r.status === 'ok');

    // Surface *why* a send failed — previously only a bare `sent: false` was
    // logged, which made a systemic failure (e.g. this EAS project missing
    // its Android FCM credentials, so Expo's push gateway can mint tokens
    // but can never actually hand them to FCM) indistinguishable from any
    // other cause, for every single notification, forever.
    const failures = receipts.filter((r) => r.status !== 'ok');
    if (failures.length) {
      logger.warn('Expo push send reported failures', {
        deliveryId: String(delivery._id),
        failures: failures.map((r) => ({ message: r.message, details: r.details })),
      });
    }

    // Expo's own signal that a token is dead (app uninstalled, device reset,
    // etc.) — stop sending to it rather than retrying it forever.
    await Promise.all(
      receipts.map((r, i) => {
        if (r.status === 'error' && r.details?.error === 'DeviceNotRegistered') {
          return DevicePushTokenRepository.deleteOne({ _id: tokens[i]._id }).catch(() => {});
        }
        return null;
      })
    );
  }

  await NotificationDeliveryRepository.updateOne(
    { _id: String(delivery._id) },
    sent ? { status: 'delivered', deliveredAt: new Date().toISOString() } : { status: 'failed' }
  );
  logger.debug('Notification push delivery processed', {
    deliveryId: String(delivery._id),
    sent,
    deviceCount: tokens.length,
  });
}

/** Routes one queued notification delivery (email or push) to its channel and records the outcome. */
export async function processNotificationJob(data) {
  const deliveryId = String(data.deliveryId || '');
  if (!deliveryId) return;

  const delivery = await NotificationDeliveryRepository.findOne({ _id: deliveryId });
  if (!delivery || delivery.status !== 'queued') return;

  if (delivery.channel === 'email') return processEmailDelivery(delivery);
  if (delivery.channel === 'push') return processPushDelivery(delivery);
}
