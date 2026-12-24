import { z } from 'zod';
import { timezoneSchema } from '../../../utils/timezone.js';

export const registerSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(128),
  name: z.string().min(2).max(100),
  timezone: timezoneSchema.optional().default('UTC'),
  locale: z.string().min(2).max(16).optional().default('en-US'),
});

export const loginSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(128),
});

export const refreshSchema = z.object({
  refreshToken: z.string().min(10),
});

export const verifyEmailSchema = z.object({
  email: z.string().email(),
  code: z.string().length(6),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

export const resendVerificationSchema = z.object({
  email: z.string().email(),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(16),
  newPassword: z.string().min(8).max(128),
});

export const phoneOtpStartSchema = z.object({
  phoneNumber: z.string().min(8).max(20),
});

// Twilio Verify's default code length is 6 digits but a Verify Service can be
// configured for 4-10; our own dev-mode fallback always issues 6.
export const phoneOtpVerifySchema = z.object({
  phoneNumber: z.string().min(8).max(20),
  code: z.string().min(4).max(10),
  name: z.string().min(1).max(100).optional(),
});

// A signed-in account confirming its own mobile number (POST /auth/phone/link/*).
export const phoneLinkStartSchema = z.object({
  phoneNumber: z.string().min(8).max(20),
});

export const phoneLinkVerifySchema = z.object({
  phoneNumber: z.string().min(8).max(20),
  code: z.string().min(4).max(10),
});

// A Google ID token (JWT) is comfortably over 100 characters in practice;
// this floor is just to reject obviously-wrong input before it reaches
// Google's tokeninfo endpoint.
export const googleSignInSchema = z.object({
  idToken: z.string().min(50),
});
