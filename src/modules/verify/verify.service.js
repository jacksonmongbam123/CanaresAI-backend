import { twilioRestAdapter } from '../../services/telephony/twilioRest.adapter.js';

/**
 * Twilio Verify — phone-number OTP. Stateless on our side: Twilio's Verify
 * service tracks the challenge, we just relay start/check calls to it.
 */
export const verifyService = {
  async start(phoneNumber, channel) {
    const result = await twilioRestAdapter.startVerification({ to: phoneNumber, channel });
    return { status: result.status };
  },

  async check(phoneNumber, code) {
    const result = await twilioRestAdapter.checkVerification({ to: phoneNumber, code });
    return { valid: result.valid, status: result.status };
  },
};
