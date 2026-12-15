import mongoose, { Schema } from 'mongoose';

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
    name: { type: String, required: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['user', 'admin', 'super_admin'], default: 'user' },
    status: { type: String, enum: ['active', 'suspended', 'deleted'], default: 'active' },
    emailVerified: { type: Boolean, default: false },
    // Set once a person signs in/up with phone OTP instead of email+password.
    // sparse so the unique index ignores the many users who have no phone on file.
    phoneNumber: { type: String, default: null, trim: true, index: true, unique: true, sparse: true },
    phoneVerified: { type: Boolean, default: false },
    timezone: { type: String, default: 'UTC' },
    locale: { type: String, default: 'en-US' },
  },
  { timestamps: true }
);

const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    userAgent: { type: String, default: null },
    ipAddress: { type: String, default: null },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
sessionSchema.index({ userId: 1, createdAt: -1 });

const refreshTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sessionId: { type: Schema.Types.ObjectId, ref: 'Session', required: true, index: true },
    familyId: { type: String, required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    replacedByTokenHash: { type: String, default: null },
    revokedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

const otpVerificationSchema = new Schema(
  {
    // Optional for 'phone_login': that code is issued before any user record
    // exists (first-time sign-up) or without an email on file at all.
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: false, default: null, index: true },
    email: { type: String, required: false, default: null, lowercase: true, trim: true },
    phoneNumber: { type: String, required: false, default: null, trim: true, index: true },
    purpose: { type: String, enum: ['email_verification', 'phone_login'], default: 'email_verification' },
    codeHash: { type: String, required: true },
    consumedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
otpVerificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const passwordResetSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    consumedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
passwordResetSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const UserModel = mongoose.models.User || mongoose.model('User', userSchema, 'users');
export const SessionModel = mongoose.models.Session || mongoose.model('Session', sessionSchema, 'sessions');
export const RefreshTokenModel =
  mongoose.models.RefreshToken || mongoose.model('RefreshToken', refreshTokenSchema, 'refreshTokens');
export const OtpVerificationModel =
  mongoose.models.OtpVerification || mongoose.model('OtpVerification', otpVerificationSchema, 'otpVerifications');
export const PasswordResetModel =
  mongoose.models.PasswordReset || mongoose.model('PasswordReset', passwordResetSchema, 'passwordResets');
