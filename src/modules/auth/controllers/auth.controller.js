import { sendSuccess } from '../../../utils/response.js';
import { authService } from '../services/auth.service.js';

export const authController = {
  async register(req, res, next) {
    try {
      const result = await authService.register(req.body, {
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
        requestId: req.requestId,
      });
      sendSuccess(res, result, 201);
    } catch (err) {
      next(err);
    }
  },

  async login(req, res, next) {
    try {
      const result = await authService.login(req.body, {
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
        requestId: req.requestId,
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async logout(req, res, next) {
    try {
      const result = await authService.logout(req.user.id, req.user.sessionId, req.requestId);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async refresh(req, res, next) {
    try {
      const result = await authService.refresh(req.body.refreshToken, {
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async verifyEmail(req, res, next) {
    try {
      const result = await authService.verifyEmail(req.body.email, req.body.code);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async resendVerification(req, res, next) {
    try {
      const result = await authService.resendEmailVerification(req.body.email);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async forgotPassword(req, res, next) {
    try {
      const result = await authService.forgotPassword(req.body.email);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async resetPassword(req, res, next) {
    try {
      const result = await authService.resetPassword(req.body.token, req.body.newPassword);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async phoneOtpStart(req, res, next) {
    try {
      const result = await authService.requestPhoneOtp(req.body.phoneNumber);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async phoneOtpVerify(req, res, next) {
    try {
      const result = await authService.verifyPhoneOtp(
        req.body.phoneNumber,
        req.body.code,
        {
          userAgent: req.header('user-agent'),
          ipAddress: req.ip,
          requestId: req.requestId,
        },
        req.body.name
      );
      sendSuccess(res, result, result.isNewUser ? 201 : 200);
    } catch (err) {
      next(err);
    }
  },

  async phoneLinkStart(req, res, next) {
    try {
      sendSuccess(res, await authService.requestPhoneLink(req.user.id, req.body.phoneNumber));
    } catch (err) {
      next(err);
    }
  },

  async phoneLinkVerify(req, res, next) {
    try {
      const result = await authService.confirmPhoneLink(req.user.id, req.body.phoneNumber, req.body.code, {
        ipAddress: req.ip,
        requestId: req.requestId,
      });
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async googleSignIn(req, res, next) {
    try {
      const result = await authService.googleSignIn(req.body.idToken, {
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
        requestId: req.requestId,
      });
      sendSuccess(res, result, result.isNewUser ? 201 : 200);
    } catch (err) {
      next(err);
    }
  },

  async debugSmtp(req, res, next) {
    try {
      const result = await authService.testSmtp(req.query.to, req.query.key);
      sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  },

  async me(req, res, next) {
    try {
      const user = await authService.getCurrentUser(req.user.id);
      sendSuccess(res, { user });
    } catch (err) {
      next(err);
    }
  },
};
