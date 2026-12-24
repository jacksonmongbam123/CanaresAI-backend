import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authRateLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { authController } from './controllers/auth.controller.js';
import {
  forgotPasswordSchema,
  googleSignInSchema,
  loginSchema,
  phoneLinkStartSchema,
  phoneLinkVerifySchema,
  phoneOtpStartSchema,
  phoneOtpVerifySchema,
  refreshSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from './validators/auth.validator.js';

const router = Router();

router.post('/register', authRateLimiter, validate({ body: registerSchema }), authController.register);
router.post('/login', authRateLimiter, validate({ body: loginSchema }), authController.login);
router.post('/logout', authenticate, authController.logout);
router.post('/refresh', authRateLimiter, validate({ body: refreshSchema }), authController.refresh);
router.post('/verify-email', authRateLimiter, validate({ body: verifyEmailSchema }), authController.verifyEmail);
router.post(
  '/resend-verification',
  authRateLimiter,
  validate({ body: resendVerificationSchema }),
  authController.resendVerification
);
router.post('/phone/start', authRateLimiter, validate({ body: phoneOtpStartSchema }), authController.phoneOtpStart);
router.post('/phone/verify', authRateLimiter, validate({ body: phoneOtpVerifySchema }), authController.phoneOtpVerify);
// A signed-in account (email or Google) confirming its own mobile number —
// required before the phone's missed/declined calls are acted on.
router.post(
  '/phone/link/start',
  authenticate,
  authRateLimiter,
  validate({ body: phoneLinkStartSchema }),
  authController.phoneLinkStart
);
router.post(
  '/phone/link/verify',
  authenticate,
  authRateLimiter,
  validate({ body: phoneLinkVerifySchema }),
  authController.phoneLinkVerify
);
router.post('/google', authRateLimiter, validate({ body: googleSignInSchema }), authController.googleSignIn);
router.post('/forgot-password', authRateLimiter, validate({ body: forgotPasswordSchema }), authController.forgotPassword);
router.post('/reset-password', authRateLimiter, validate({ body: resetPasswordSchema }), authController.resetPassword);
router.get('/me', authenticate, authController.me);
// Diagnostic only: GET /auth/debug-smtp?key=...&to=you@example.com — 404s unless
// SMTP_DEBUG_KEY is set on the server and matches. See auth.service.js#testSmtp.
router.get('/debug-smtp', authRateLimiter, authController.debugSmtp);

export default router;
