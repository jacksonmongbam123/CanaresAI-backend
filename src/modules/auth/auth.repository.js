import { CollectionRepository } from '../../utils/store.js';
import {
  OtpVerificationModel,
  PasswordResetModel,
  RefreshTokenModel,
  SessionModel,
  UserModel,
} from './models/auth.model.js';

export const UserRepository = new CollectionRepository('users', UserModel);
export const SessionRepository = new CollectionRepository('sessions', SessionModel);
export const RefreshTokenRepository = new CollectionRepository('refreshTokens', RefreshTokenModel);
export const OtpVerificationRepository = new CollectionRepository('otpVerifications', OtpVerificationModel);
export const PasswordResetRepository = new CollectionRepository('passwordResets', PasswordResetModel);
