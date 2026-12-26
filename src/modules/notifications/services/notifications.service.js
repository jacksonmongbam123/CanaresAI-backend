import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { notificationService } from '../../../services/email/notification.service.js';
import {
  DevicePushTokenRepository,
  NotificationDeliveryRepository,
  NotificationPreferenceRepository,
  NotificationRepository,
} from '../notifications.repository.js';

export const notificationsService = {
  async list(userId) {
    return NotificationRepository.findMany({ userId }, { sort: { createdAt: -1 }, limit: 100 });
  },

  async markRead(userId, notificationId) {
    const updated = await NotificationRepository.updateOne(
      { _id: notificationId, userId },
      { readAt: new Date().toISOString() }
    );
    if (!updated) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Notification not found');
    }
    return updated;
  },

  async getPreferences(userId) {
    let prefs = await NotificationPreferenceRepository.findOne({ userId });
    if (!prefs) {
      prefs = await NotificationPreferenceRepository.create({
        userId,
        inAppEnabled: true,
        emailEnabled: true,
        pushEnabled: false,
        reminderEnabled: true,
        calendarEnabled: true,
        callEnabled: true,
        whatsappEnabled: true,
        soundEnabled: true,
        vibrationEnabled: true,
        quietHoursStart: null,
        quietHoursEnd: null,
        morningBriefingEnabled: false,
        morningBriefingTime: '07:00',
        morningBriefingLastSentDate: null,
      });
    }
    return prefs;
  },

  async updatePreferences(userId, data) {
    await this.getPreferences(userId);
    return NotificationPreferenceRepository.updateOne({ userId }, data);
  },

  /**
   * A token belongs to whichever account most recently registered it (see the
   * model's own comment on why `token`, not `{ userId, token }`, is the unique
   * key) — so this is an upsert-by-token, not a plain insert.
   *
   * Registering a token is the user granting the OS permission prompt, which
   * is itself the opt-in gesture, so this also turns pushEnabled on for them
   * rather than leaving the toggle to default-false and the permission they
   * just granted to silently do nothing.
   */
  async registerPushToken(userId, { token, platform }) {
    const existing = await DevicePushTokenRepository.findOne({ token });
    const record = existing
      ? await DevicePushTokenRepository.updateOne(
          { _id: existing._id },
          { userId, platform: platform ?? existing.platform }
        )
      : await DevicePushTokenRepository.create({ userId, token, platform: platform ?? 'android' });

    await this.getPreferences(userId);
    await NotificationPreferenceRepository.updateOne({ userId }, { pushEnabled: true });

    return record;
  },

  async unregisterPushToken(token) {
    return DevicePushTokenRepository.deleteOne({ token });
  },

  /**
   * The settings screen needs to show four genuinely different things,
   * never collapse them into one "push enabled" badge: whether this
   * account has opted in (preference), whether a device is actually
   * registered to receive pushes, and what happened the last time one was
   * actually sent — "configured" (tokens exist) is not the same claim as
   * "delivered" (the last attempt actually reached a device), and neither
   * should be inferred from the OS permission alone.
   */
  async getPushStatus(userId) {
    const prefs = await this.getPreferences(userId);
    const deviceTokenCount = await DevicePushTokenRepository.count({ userId });
    const [lastDelivery] = await NotificationDeliveryRepository.findMany(
      { userId, channel: 'push' },
      { sort: { createdAt: -1 }, limit: 1 }
    );
    return {
      pushEnabledPreference: Boolean(prefs.pushEnabled),
      deviceTokenCount,
      lastPushDelivery: lastDelivery
        ? {
            status: lastDelivery.status,
            createdAt: lastDelivery.createdAt,
            deliveredAt: lastDelivery.deliveredAt,
          }
        : null,
    };
  },

  /**
   * Dispatches one real notification through the same pipeline every other
   * notification uses (reuses notificationService.dispatch — no parallel
   * send path) so a person can confirm end-to-end delivery on demand
   * instead of waiting for a real reminder/event/call to find out whether
   * push actually works for them.
   */
  async sendTestNotification(userId) {
    // bypassQuietHours: a person tapping "Send test notification" wants to
    // know whether push actually reaches this device right now, not have
    // the diagnostic itself silently swallowed by quiet hours and mistaken
    // for a real failure.
    await notificationService.dispatch({
      userId,
      type: 'system',
      title: 'Test notification',
      body: 'If you can see this, notifications are working on this device.',
      idempotencyKey: `test-push:${userId}:${Date.now()}`,
      metadata: { test: true },
      bypassQuietHours: true,
    });
    return { sent: true };
  },
};
