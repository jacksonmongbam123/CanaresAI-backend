import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { generateRandomToken, hashPassword } from '../../../utils/crypto.js';
import { auditService } from '../../../services/audit/audit.service.js';
import { RefreshTokenRepository, SessionRepository, UserRepository } from '../../auth/auth.repository.js';
import { CalendarEventRepository } from '../../calendar/calendar.repository.js';
import { DocumentRepository } from '../../documents/documents.repository.js';
import { ReminderRepository } from '../../reminders/reminders.repository.js';
import { UserSettingsRepository } from '../users.repository.js';

export const usersService = {
  async getProfile(userId) {
    const user = await UserRepository.findById(userId);
    if (!user) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
    return {
      id: String(user._id),
      email: user.email,
      name: user.name,
      role: user.role,
      status: user.status,
      emailVerified: user.emailVerified,
      phoneNumber: user.phoneNumber ?? null,
      phoneVerified: Boolean(user.phoneVerified),
      timezone: user.timezone,
      locale: user.locale,
      createdAt: user.createdAt,
    };
  },

  async updateProfile(userId, data) {
    const updated = await UserRepository.updateOne({ _id: userId }, data);
    if (!updated) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
    return {
      id: String(updated._id),
      email: updated.email,
      name: updated.name,
      role: updated.role,
      timezone: updated.timezone,
      locale: updated.locale,
    };
  },

  async getSettings(userId) {
    let settings = await UserSettingsRepository.findOne({ userId });
    if (!settings) {
      settings = await UserSettingsRepository.create({
        userId,
        theme: 'system',
        aiVoicePersona: 'Kore',
        recordingConsentDisclosure: true,
        dataRetentionDays: 90,
        defaultCalendarTimezone: 'UTC',
      });
    }
    return settings;
  },

  async updateSettings(userId, data) {
    await this.getSettings(userId);
    return UserSettingsRepository.updateOne({ userId }, data);
  },

  async exportUserData(userId) {
    const [profile, settings, documents, reminders, events] = await Promise.all([
      this.getProfile(userId),
      this.getSettings(userId),
      DocumentRepository.findMany({ userId }),
      ReminderRepository.findMany({ userId }),
      CalendarEventRepository.findMany({ userId }),
    ]);

    return {
      exportedAt: new Date().toISOString(),
      profile,
      settings,
      counts: {
        documents: documents.length,
        reminders: reminders.length,
        calendarEvents: events.length,
      },
      documents: documents.map(({ storageKey: _omit, ...rest }) => rest),
      reminders,
      calendarEvents: events,
    };
  },

  async deleteAccount(userId, requestId) {
    const now = new Date().toISOString();
    // Release the email address and personal details so the person can sign up again later
    await UserRepository.updateOne(
      { _id: userId },
      {
        status: 'deleted',
        email: `deleted-${userId}@deleted.invalid`,
        name: 'Deleted user',
        passwordHash: await hashPassword(generateRandomToken(24)),
      }
    );
    await SessionRepository.updateMany({ userId, revokedAt: null }, { revokedAt: now });
    await RefreshTokenRepository.updateMany({ userId, revokedAt: null }, { revokedAt: now });
    await auditService.record({
      actorUserId: userId,
      action: 'users.account_deletion_requested',
      targetType: 'user',
      targetId: userId,
      requestId,
    });
    return { deleted: true, status: 'deleted' };
  },
};
