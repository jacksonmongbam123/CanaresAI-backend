import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import {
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
};
