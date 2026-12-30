import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { isMongoConnected } from '../../../../config/database.js';
import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { auditService } from '../../../services/audit/audit.service.js';
import { sendMail, sendTestMail } from '../../../services/email/mailer.js';
import { twilioRestAdapter } from '../../../services/telephony/twilioRest.adapter.js';
import { generateRandomToken, hashPassword, sha256, verifyPassword } from '../../../utils/crypto.js';
import { logger } from '../../../utils/logger.js';
import { normalizePhoneNumber } from '../../../utils/phone.js';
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
    phoneNumber: user.phoneNumber ?? null,
    phoneVerified: Boolean(user.phoneVerified),
    timezone: user.timezone,
    locale: user.locale,
    createdAt: user.createdAt,
  };
}

/** A phone-only sign-up still needs a unique email to satisfy the User
 *  schema; this placeholder is never sent mail (emailEnabled is set to
 *  false for these accounts) and follows the same throwaway-address
 *  convention users.service.js already uses for deleted accounts. */
/**
 * One-time-per-boot self-heal for accounts created while the User model gave
 * `phoneNumber` a default of null (see auth.model.js): the field is removed
 * from every user that holds an explicit null, so the sparse unique index
 * stops counting them and email sign-up works again for everyone after the
 * first. Safe to run on every startup — once the nulls are gone it matches
 * nothing. On MongoDB it matches only a stored null (`$type: 'null'`), never a
 * user who simply has no phone, and leaves `updatedAt` alone, so a restart
 * does not appear to modify every account.
 */
export async function repairNullUserPhones() {
  let count = 0;
  if (isMongoConnected()) {
    const result = await UserRepository.mongooseModel.updateMany(
      { phoneNumber: mongoose.trusted({ $type: 'null' }) },
      { $unset: { phoneNumber: '' } },
      { timestamps: false }
    );
    count = result.modifiedCount ?? 0;
  } else {
    count = await UserRepository.updateMany({ phoneNumber: null }, { $unset: { phoneNumber: '' } });
  }
  if (count > 0) {
    logger.info('Removed an explicit null phoneNumber from user accounts', { count });
  }
  return count;
}

function phoneNumberTakenError() {
  return new AppError(
    409,
    ERROR_CODES.CONFLICT,
    'This mobile number already belongs to another account. Sign in with that number instead, or use a different one.'
  );
}

/** A number can be on one account only (the User model's unique index). */
async function assertPhoneNumberFree(normalized, userId) {
  const owner = await UserRepository.findOne({ phoneNumber: normalized });
  if (owner && String(owner._id) !== String(userId)) throw phoneNumberTakenError();
}

function syntheticEmailForPhone(phoneNumber) {
  const digits = phoneNumber.replace(/[^0-9]/g, '');
  return `phone-${digits}@phone.canaresai.local`;
}

/** Sets up the same companion records register() creates — settings,
 *  notification preferences, a free-plan subscription — for a user created
 *  via phone OTP instead of email+password. */
/** An account made by the superadmin for a tenant: verified, with no session started. */
export async function createManagedAccount({ email, name, password, tenantId, timezone = 'Asia/Kolkata' }) {
  const normalized = email.trim().toLowerCase();
  if (await UserRepository.findOne({ email: normalized })) {
    throw new AppError(409, ERROR_CODES.CONFLICT, 'An account with this email already exists');
  }
  const user = await UserRepository.create({
    email: normalized,
    name: name.trim(),
    passwordHash: await hashPassword(password),
    role: 'user',
    status: 'active',
    emailVerified: true,
    tenantId,
    timezone,
    locale: 'en-US',
  });
  await provisionNewUserDefaults(user, { emailEnabled: true });
  return sanitizeUser(user);
}

/**
 * The accounts named in SUPERADMIN_EMAILS become superadmins at start-up. Only a
 * verified account or the first administrator, so that registering somebody
 * else's address is not enough.
 */
export async function promoteSuperAdmins() {
  const emails = String(process.env.SUPERADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const email of emails) {
    const user = await UserRepository.findOne({ email });
    if (!user || user.role === 'super_admin') continue;
    if (!user.emailVerified && user.role !== 'admin') {
      logger.warn('SUPERADMIN_EMAILS account is not verified, so it was not promoted');
      continue;
    }
    await UserRepository.updateOne({ _id: user._id }, { role: 'super_admin' });
    logger.info('Superadmin promoted', { userId: String(user._id) });
  }
}

async function provisionNewUserDefaults(user, { emailEnabled }) {
  await UserSettingsRepository.create({
    userId: String(user._id),
    theme: 'system',
    aiVoicePersona: 'Kore',
    recordingConsentDisclosure: true,
    dataRetentionDays: 90,
    defaultCalendarTimezone: user.timezone,
  });

  await NotificationPreferenceRepository.create({
    userId: String(user._id),
    inAppEnabled: true,
    emailEnabled,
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
}

const LOST_ANSWER_MS = 24 * 60 * 60 * 1000;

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

    await provisionNewUserDefaults(user, { emailEnabled: true });

    // No verification code is created or emailed here. The frontend always
    // lands a fresh sign-up on verify-email immediately after this call,
    // and that screen's own mount effect calls resendEmailVerification() to
    // send the first code — resendEmailVerification() is also what every
    // other path back to verify-email (Settings' "Verify now", the
    // app-launch redirect for an already-unverified session) relies on to
    // get a live code. Sending one here too used to mean two separate
    // emails for a single sign-up, with the second (from the mount effect)
    // silently invalidating the first via resendEmailVerification()'s own
    // "consume any outstanding code" step — confusing even though only the
    // second code actually worked.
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
    // The one exception: the app asked, the answer never reached it (a slow or
    // restarting server), and it asks again with the same token. Its successor has
    // then never been used, so that one is retired and a fresh one is issued.
    const unused = stored.replacedByTokenHash
      ? await RefreshTokenRepository.findOne({ tokenHash: stored.replacedByTokenHash })
      : null;
    const lostAnswer = unused && !unused.revokedAt && Date.now() - new Date(stored.revokedAt).getTime() < LOST_ANSWER_MS;
    if (lostAnswer) {
      await RefreshTokenRepository.updateOne({ _id: unused._id }, { revokedAt: new Date().toISOString() });
    } else if (stored.revokedAt || stored.replacedByTokenHash) {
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
        revokedAt: stored.revokedAt ?? new Date().toISOString(),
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

  /** Re-sends the sign-up verification code — the register() one expires in
   *  15 minutes, and until now there was no way to get a fresh one short of
   *  registering again. Same email-enumeration guard as forgotPassword:
   *  always answer { sent: true } whether or not the address exists, and
   *  likewise whether or not it's already verified. */
  async resendEmailVerification(email) {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await UserRepository.findOne({ email: normalizedEmail });
    if (!user || user.status !== 'active' || user.emailVerified) {
      return { sent: true };
    }

    // Consume any still-outstanding code first so only the newest one sent
    // can ever be entered — otherwise an old email sitting in an inbox
    // would keep working after a newer one was requested.
    const now = new Date().toISOString();
    await OtpVerificationRepository.updateMany(
      { userId: String(user._id), purpose: 'email_verification', consumedAt: null },
      { consumedAt: now }
    );

    const otpCode = String(crypto.randomInt(100000, 999999));
    await OtpVerificationRepository.create({
      userId: String(user._id),
      email: normalizedEmail,
      purpose: 'email_verification',
      codeHash: sha256(otpCode),
      consumedAt: null,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });

    void sendMail({
      to: normalizedEmail,
      subject: 'Your verification code',
      text: `Your verification code is ${otpCode}. It expires in 15 minutes.`,
    });

    return {
      sent: true,
      verificationHint: env.NODE_ENV !== 'production' ? { otpCode } : undefined,
    };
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

  /** Starts phone-OTP sign-in/sign-up. Uses real Twilio Verify when a
   *  Verify Service is configured; otherwise falls back to a locally
   *  generated code that is written to the server logs (not texted),
   *  so the flow is still end-to-end testable before a Verify Service
   *  has been set up in the Twilio console. */
  async requestPhoneOtp(phoneNumber) {
    const normalized = phoneNumber.trim();

    if (env.HAS_TWILIO_VERIFY) {
      const result = await twilioRestAdapter.startVerification({ to: normalized, channel: 'sms' });
      return { status: result.status, devMode: false };
    }

    const otpCode = String(crypto.randomInt(100000, 999999));
    await OtpVerificationRepository.create({
      userId: null,
      email: null,
      phoneNumber: normalized,
      purpose: 'phone_login',
      codeHash: sha256(otpCode),
      consumedAt: null,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    // Twilio Verify isn't configured yet (TWILIO_VERIFY_SERVICE_SID unset) —
    // logged in full so phone sign-in can be tested from the Render log
    // viewer until a Verify Service exists. Intentionally not under the
    // 'otp' key: the logger redacts that key, and this one is meant to be read.
    logger.warn(`[dev-otp] Twilio Verify not configured — phone login code for ${normalized} is ${otpCode} (valid 10 min)`);

    return { status: 'pending', devMode: true };
  },

  /** Verifies a phone OTP and signs the person in, creating their account
   *  on first success. Mirrors login()/register() for everything after
   *  identity is established — same session issuance, same companion
   *  records, same audit trail. */
  async verifyPhoneOtp(phoneNumber, code, meta, displayName) {
    const normalized = phoneNumber.trim();
    let valid = false;

    if (env.HAS_TWILIO_VERIFY) {
      const result = await twilioRestAdapter.checkVerification({ to: normalized, code });
      valid = result.valid;
    } else {
      const record = await OtpVerificationRepository.findOne({
        phoneNumber: normalized,
        purpose: 'phone_login',
        codeHash: sha256(code),
        consumedAt: null,
      });
      valid = Boolean(record && new Date(record.expiresAt).getTime() > Date.now());
      if (valid) {
        await OtpVerificationRepository.updateOne({ _id: record._id }, { consumedAt: new Date().toISOString() });
      }
    }

    if (!valid) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid or expired code');
    }

    let user = await UserRepository.findOne({ phoneNumber: normalized });
    let isNewUser = false;

    if (!user) {
      isNewUser = true;
      const totalUsers = await UserRepository.count();
      const role = totalUsers === 0 ? 'admin' : 'user';
      const passwordHash = await hashPassword(generateRandomToken(24));

      user = await UserRepository.create({
        email: syntheticEmailForPhone(normalized),
        name: (displayName && displayName.trim()) || `User ${normalized.slice(-4)}`,
        passwordHash,
        role,
        status: 'active',
        emailVerified: false,
        phoneNumber: normalized,
        phoneVerified: true,
        timezone: 'UTC',
        locale: 'en-US',
      });

      // No real email on file for a phone-only account, so email notifications stay off.
      await provisionNewUserDefaults(user, { emailEnabled: false });
    } else if (!user.phoneVerified) {
      user = (await UserRepository.updateOne({ _id: user._id }, { phoneVerified: true })) || user;
    }

    if (user.status !== 'active') {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Account is not active');
    }

    const tokens = await issueSessionTokens(user, meta);
    await auditService.record({
      actorUserId: String(user._id),
      action: isNewUser ? 'auth.phone_signup' : 'auth.phone_login',
      targetType: 'session',
      targetId: tokens.sessionId,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
    });

    return { user: sanitizeUser(user), isNewUser, ...tokens };
  },

  /**
   * Starts confirming a mobile number for an account that is ALREADY signed
   * in (by email or Google) — unlike requestPhoneOtp above, which is how a
   * person signs in with a number in the first place. The backend needs a
   * confirmed number on the account before it will act on that phone's
   * missed/declined calls (see modules/personal-calls).
   *
   * Same delivery as phone sign-in: Twilio Verify when configured, otherwise
   * a code written to the server log. A dev-mode code is stored with purpose
   * 'phone_link' and this user's id, so it can never be replayed as a login.
   */
  async requestPhoneLink(userId, phoneNumber) {
    const normalized = normalizePhoneNumber(phoneNumber);
    if (!normalized) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Enter a valid mobile number with its country code, e.g. +919876543210.'
      );
    }
    const user = await UserRepository.findById(userId);
    if (!user) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');

    if (user.phoneNumber === normalized && user.phoneVerified) {
      return { status: 'approved', devMode: false, alreadyVerified: true, phoneNumber: normalized };
    }
    await assertPhoneNumberFree(normalized, userId);

    if (env.HAS_TWILIO_VERIFY) {
      const result = await twilioRestAdapter.startVerification({ to: normalized, channel: 'sms' });
      return { status: result.status, devMode: false, alreadyVerified: false, phoneNumber: normalized };
    }

    const otpCode = String(crypto.randomInt(100000, 999999));
    await OtpVerificationRepository.create({
      userId,
      email: null,
      phoneNumber: normalized,
      purpose: 'phone_link',
      codeHash: sha256(otpCode),
      consumedAt: null,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    // Same convention as requestPhoneOtp: meant to be read from the log.
    logger.warn(`[dev-otp] Twilio Verify not configured — phone link code for ${normalized} is ${otpCode} (valid 10 min)`);
    return { status: 'pending', devMode: true, alreadyVerified: false, phoneNumber: normalized };
  },

  /** Checks the code and, only then, puts the number on the account. */
  async confirmPhoneLink(userId, phoneNumber, code, meta = {}) {
    const normalized = normalizePhoneNumber(phoneNumber);
    if (!normalized) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Enter a valid mobile number with its country code.');
    }
    const user = await UserRepository.findById(userId);
    if (!user) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');

    let valid = false;
    if (env.HAS_TWILIO_VERIFY) {
      const result = await twilioRestAdapter.checkVerification({ to: normalized, code });
      valid = result.valid;
    } else {
      const record = await OtpVerificationRepository.findOne({
        userId,
        phoneNumber: normalized,
        purpose: 'phone_link',
        codeHash: sha256(code),
        consumedAt: null,
      });
      valid = Boolean(record && new Date(record.expiresAt).getTime() > Date.now());
      if (valid) {
        await OtpVerificationRepository.updateOne({ _id: record._id }, { consumedAt: new Date().toISOString() });
      }
    }
    if (!valid) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid or expired code');
    }

    // Checked again: someone else may have claimed the number while the code was out.
    await assertPhoneNumberFree(normalized, userId);
    let updated;
    try {
      updated = await UserRepository.updateOne({ _id: user._id }, { phoneNumber: normalized, phoneVerified: true });
    } catch (err) {
      if (err?.code === 11000) throw phoneNumberTakenError();
      throw err;
    }

    await auditService.record({
      actorUserId: String(user._id),
      action: 'auth.phone_linked',
      targetType: 'user',
      targetId: String(user._id),
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
    });

    return { verified: true, user: sanitizeUser(updated || { ...user, phoneNumber: normalized, phoneVerified: true }) };
  },

  /** Verifies a Google ID token and signs the person in, creating their
   *  account on first success — mirrors verifyPhoneOtp()/login() for
   *  everything after identity is established. Uses Google's tokeninfo
   *  endpoint rather than a client library: it's a plain signed-JWT check
   *  (same trust model), and this codebase already talks to Google's APIs
   *  with raw fetch elsewhere (see calendar.adapter.js). */
  async googleSignIn(idToken, meta) {
    const allowedAudiences = [env.GOOGLE_SIGNIN_WEB_CLIENT_ID, env.GOOGLE_SIGNIN_ANDROID_CLIENT_ID].filter(Boolean);
    if (allowedAudiences.length === 0) {
      throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Google sign-in is not configured on the backend yet');
    }

    let payload;
    try {
      const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
      if (!res.ok) {
        throw new Error(`tokeninfo responded ${res.status}`);
      }
      payload = await res.json();
    } catch (err) {
      logger.warn('Google ID token verification failed', { error: err.message });
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Could not verify that Google sign-in — please try again');
    }

    if (!allowedAudiences.includes(payload.aud)) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'This Google sign-in was not issued for this app');
    }
    if (!payload.email || payload.email_verified !== 'true') {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Your Google account has no verified email to sign in with');
    }

    const normalizedEmail = payload.email.trim().toLowerCase();
    let user = await UserRepository.findOne({ email: normalizedEmail });
    let isNewUser = false;

    if (!user) {
      isNewUser = true;
      const totalUsers = await UserRepository.count();
      const role = totalUsers === 0 ? 'admin' : 'user';
      // Google-only accounts never use a local password; this placeholder
      // is unguessable and unused, same convention as phone sign-up above.
      const passwordHash = await hashPassword(generateRandomToken(24));

      user = await UserRepository.create({
        email: normalizedEmail,
        name: (payload.name && payload.name.trim()) || normalizedEmail.split('@')[0],
        passwordHash,
        role,
        status: 'active',
        emailVerified: true,
        timezone: 'UTC',
        locale: 'en-US',
      });

      await provisionNewUserDefaults(user, { emailEnabled: true });
    } else if (!user.emailVerified) {
      // Google already verified this address even if our own sign-up flow
      // never got a code confirmed for it.
      user = (await UserRepository.updateOne({ _id: user._id }, { emailVerified: true })) || user;
    }

    if (user.status !== 'active') {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Account is not active');
    }

    const tokens = await issueSessionTokens(user, meta);
    await auditService.record({
      actorUserId: String(user._id),
      action: isNewUser ? 'auth.google_signup' : 'auth.google_login',
      targetType: 'session',
      targetId: tokens.sessionId,
      ipAddress: meta.ipAddress,
      requestId: meta.requestId,
    });

    return { user: sanitizeUser(user), isNewUser, ...tokens };
  },

  async getCurrentUser(userId) {
    const user = await UserRepository.findById(userId);
    if (!user) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
    }
    return sanitizeUser(user);
  },

  /** Diagnostic for GET /auth/debug-smtp — see mailer.js's sendTestMail for
   *  why this exists: register()/resendEmailVerification() fire-and-forget
   *  their emails, so an SMTP misconfiguration never surfaces anywhere.
   *  Gated on SMTP_DEBUG_KEY so it 404s (not 401/403, to avoid confirming
   *  the route exists) when that env var is unset or doesn't match. */
  async testSmtp(to, key) {
    if (!env.SMTP_DEBUG_KEY || key !== env.SMTP_DEBUG_KEY) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Not found');
    }
    return sendTestMail(to);
  },
};
