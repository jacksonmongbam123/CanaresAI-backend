import crypto from 'node:crypto';
import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { auditService } from '../../../services/audit/audit.service.js';
import { sendMail } from '../../../services/email/mailer.js';
import { generateRandomToken, hashPassword, sha256, verifyPassword } from '../../../utils/crypto.js';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../../../utils/jwt.js';
import { generateObjectId } from '../../../utils/store.js';
import { NotificationPreferenceRepository } from '../../notifications/notifications.repository.js';
import { SubscriptionRepository } from '../../subscriptions/subscriptions.repository.js';
import { UserSettingsRepository } from '../../users/users.repository.js';
import {
  OtpVerificationRepository,
  PasswordResetRepository,
  RefreshTokenRepository,
  SessionRepository,
  UserRepository,
} from '../auth.repository.js';

function sanitizeUser(user) {
  return {
    id: String(user._id),
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    emailVerified: user.emailVerified,
    timezone: user.timezone,
    locale: user.locale,
    createdAt: user.createdAt,
  };
}

async function issueSessionTokens(user, meta) {
  const refreshExpires = new Date(Date.now() + env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);

  let sessionId = meta.existingSessionId;
  if (!sessionId) {
    const session = await SessionRepository.create({
      userId: String(user._id),
      userAgent: meta.userAgent ?? null,
      ipAddress: meta.ipAddress ?? null,
      revokedAt: null,
      expiresAt: refreshExpires.toISOString(),
    });
    sessionId = String(session._id);
  }

  const familyId = meta.familyId || generateObjectId();
  const tokenId = generateObjectId();

  const accessToken = signAccessToken({
    sub: String(user._id),
    email: user.email,
    role: user.role,
    sessionId,
  });

  const refreshToken = signRefreshToken({
    sub: String(user._id),
    sessionId,
    tokenId,
    familyId,
  });

  await RefreshTokenRepository.create({
    userId: String(user._id),
    sessionId,
    familyId,
    tokenHash: sha256(refreshToken),
    replacedByTokenHash: null,
    revokedAt: null,
    expiresAt: refreshExpires.toISOString(),
  });

  return { accessToken, refreshToken, sessionId };
}

export const authService = {
  async register(input, meta) {
    const normalizedEmail = input.email.trim().toLowerCase();
    const existing = await UserRepository.findOne({ email: normalizedEmail });
    if (existing) {
      throw new AppError(409, ERROR_CODES.CONFLICT, 'An account with this email already exists');
    }

    const totalUsers = await UserRepository.count();
    const role = totalUsers === 0 ? 'admin' : 'user';
    const passwordHash = await hashPassword(input.password);

    const user = await UserRepository.create({
      email: normalizedEmail,
      name: input.name.trim(),
      passwordHash,
      role,
      status: 'active',
      emailVerified: false,
      timezone: input.timezone,
      locale: input.locale,
    });

    await UserSettingsRepository.create({
      userId: String(user._id),
      theme: 'system',
      aiVoicePersona: 'Kore',
      recordingConsentDisclosure: true,
      dataRetentionDays: 90,
      defaultCalendarTimezone: input.timezone,
    });

    await NotificationPreferenceRepository.create({
      userId: String(user._id),
      inAppEnabled: true,
      emailEnabled: true,
      pushEnabled: false,
      quietHoursStart: null,
      quietHoursEnd: null,
    });

    const now = new Date();
    const nextMonth = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    await SubscriptionRepository.create({
      userId: String(user._id),
      planId: 'free',
      status: 'active',
      currentPeriodStart: now.toISOString(),
      currentPeriodEnd: nextMonth.toISOString(),
      providerCustomerId: null,
    });

    const otpCode = String(crypto.randomInt(100000, 999999));
    await OtpVerificationRepository.create({
      userId: String(user._id),
      email: normalizedEmail,
      purpose: 'email_verification',
      codeHash: sha256(otpCode),
      consumedAt: null,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });

    // Not awaited: a slow or missing mail server must not block sign-up
    void sendMail({
      to: normalizedEmail,
      subject: 'Your verification code',
      text: `Your verification code is ${otpCode}. It expires in 15 minutes.`,
    });

    const tokens = await issueSessionTokens(user, meta);
    await auditService.record({
      actorUserId: String(user._id),
      action: 'auth.register',
      targetType: 'user',
      targetId: String(user._id),
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
    });

    return {
      user: sanitizeUser(user),
      ...tokens,
      verificationHint: env.NODE_ENV !== 'production' ? { otpCode } : undefined,
    };
  },

  async login(input, meta) {
    const normalizedEmail = input.email.trim().toLowerCase();
    const user = await UserRepository.findOne({ email: normalizedEmail });
    if (!user || user.status !== 'active') {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Invalid email or password');
    }

    const valid = await verifyPassword(input.password, user.passwordHash);
    if (!valid) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Invalid email or password');
    }

    const tokens = await issueSessionTokens(user, meta);
    await auditService.record({
      actorUserId: String(user._id),
      action: 'auth.login',
      targetType: 'session',
      targetId: tokens.sessionId,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
    });

    return {
      user: sanitizeUser(user),
      ...tokens,
    };
  },

  async logout(userId, sessionId, requestId) {
    const now = new Date().toISOString();
    await SessionRepository.updateOne({ _id: sessionId, userId }, { revokedAt: now });
    await RefreshTokenRepository.updateMany({ sessionId, userId, revokedAt: null }, { revokedAt: now });
    await auditService.record({
      actorUserId: userId,
      action: 'auth.logout',
      targetType: 'session',
      targetId: sessionId,
      requestId,
    });
    return { loggedOut: true };
  },

  async refresh(refreshToken, meta) {
    let payload;
    try {
      payload = verifyRefreshToken(refreshToken);
    } catch {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Invalid or expired refresh token');
    }

    const tokenHash = sha256(refreshToken);
    const stored = await RefreshTokenRepository.findOne({ tokenHash });
    if (!stored) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Refresh token not recognized');
    }

    // Reuse detection: if already revoked or replaced, revoke the entire token family + session
    if (stored.revokedAt || stored.replacedByTokenHash) {
      const now = new Date().toISOString();
      await RefreshTokenRepository.updateMany({ familyId: stored.familyId }, { revokedAt: now });
      await SessionRepository.updateOne({ _id: stored.sessionId }, { revokedAt: now });
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Refresh token reuse detected; session revoked');
    }

    if (new Date(stored.expiresAt).getTime() <= Date.now()) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Refresh token has expired');
    }

    const session = await SessionRepository.findById(stored.sessionId);
    if (!session || session.revokedAt) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Session is no longer active');
    }

    const user = await UserRepository.findById(payload.sub);
    if (!user || user.status !== 'active') {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'User account inactive');
    }

    const nextTokens = await issueSessionTokens(user, {
      ...meta,
      existingSessionId: stored.sessionId,
      familyId: stored.familyId,
    });

    await RefreshTokenRepository.updateOne(
      { _id: stored._id },
      {
        revokedAt: new Date().toISOString(),
        replacedByTokenHash: sha256(nextTokens.refreshToken),
      }
    );

    return {
      user: sanitizeUser(user),
      ...nextTokens,
    };
  },

  async verifyEmail(email, code) {
    const normalizedEmail = email.trim().toLowerCase();
    const record = await OtpVerificationRepository.findOne({
      email: normalizedEmail,
      codeHash: sha256(code),
      consumedAt: null,
    });

    if (!record || new Date(record.expiresAt).getTime() <= Date.now()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid or expired verification code');
    }

    const now = new Date().toISOString();
    await OtpVerificationRepository.updateOne({ _id: record._id }, { consumedAt: now });
    const updatedUser = await UserRepository.updateOne(
      { _id: record.userId },
      { emailVerified: true }
    );

    return { verified: true, user: updatedUser ? sanitizeUser(updatedUser) : null };
  },

  async forgotPassword(email) {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await UserRepository.findOne({ email: normalizedEmail });
    if (!user || user.status !== 'active') {
      return { sent: true };
    }

    const rawToken = generateRandomToken(24);
    await PasswordResetRepository.create({
      userId: String(user._id),
      tokenHash: sha256(rawToken),
      consumedAt: null,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    });

    void sendMail({
      to: normalizedEmail,
      subject: 'Reset your password',
      text: [
        'A password reset was requested for your account.',
        `Reset link: ${env.APP_URL.replace(/\/+$/, '')}/reset-password?token=${rawToken}`,
        `Reset code: ${rawToken}`,
        'The link expires in 30 minutes. If you did not ask for this, you can ignore this email.',
      ].join('\n\n'),
    });

    return {
      sent: true,
      resetHint: env.NODE_ENV !== 'production' ? { token: rawToken } : undefined,
    };
  },

  async resetPassword(token, newPassword) {
    const record = await PasswordResetRepository.findOne({
      tokenHash: sha256(token),
      consumedAt: null,
    });
    if (!record || new Date(record.expiresAt).getTime() <= Date.now()) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid or expired password reset token');
    }

    const now = new Date().toISOString();
    const passwordHash = await hashPassword(newPassword);
    await PasswordResetRepository.updateOne({ _id: record._id }, { consumedAt: now });
    await UserRepository.updateOne({ _id: record.userId }, { passwordHash });

    // Revoke all existing sessions on password reset
    await SessionRepository.updateMany({ userId: record.userId, revokedAt: null }, { revokedAt: now });
    await RefreshTokenRepository.updateMany({ userId: record.userId, revokedAt: null }, { revokedAt: now });

    await auditService.record({
      actorUserId: record.userId,
      action: 'auth.password_reset',
      targetType: 'user',
      targetId: record.userId,
    });

    return { reset: true };
  },

  async getCurrentUser(userId) {
    const user = await UserRepository.findById(userId);
    if (!user) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
    }
    return sanitizeUser(user);
  },
};
