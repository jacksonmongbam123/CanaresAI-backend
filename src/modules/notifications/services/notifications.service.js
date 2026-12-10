import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import {
  DevicePushTokenRepository,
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
        quietHoursStart: null,
        quietHoursEnd: null,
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
};
