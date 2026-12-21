import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';
import { logger } from '../../utils/logger.js';
import { encryptSensitiveText } from '../../utils/crypto.js';
import { CallSettingsRepository } from '../../modules/call-assistant/callAssistant.repository.js';

const API = 'https://api.twilio.com/2010-04-01';

function assertMainAccountConfigured() {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) {
    throw new AppError(
      503,
      ERROR_CODES.SERVICE_UNAVAILABLE,
      'Twilio is not configured. Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.'
    );
  }
}

function basicAuth(sid, token) {
  return `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
}

function toForm(body) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  return params;
}

/** Plain fetch + HTTP Basic Auth, matching twilioRestAdapter — no `twilio` SDK dependency. */
async function twilioRequest(path, { method = 'GET', auth, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: auth,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: body ? toForm(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const message = payload?.message || `Twilio request failed with HTTP ${res.status}`;
    logger.warn({
      message: 'Twilio subaccount provisioning request rejected',
      path,
      status: res.status,
      code: payload?.code,
      twilioMessage: payload?.message,
    });
    throw new AppError(
      502,
      ERROR_CODES.MESSAGING_PROVIDER_ERROR,
      payload?.code ? `(#${payload.code}) ${message}` : message
    );
  }
  return payload;
}

export const subaccountProvisioningService = {
  /**
   * One Twilio subaccount per customer business, created under CAPL's own
   * main (reseller) account — this is what lets CanaresAI be resold to
   * separate companies instead of every customer sharing the one number
   * twilioRestAdapter and telephony.adapter.js use today. Each subaccount
   * gets its own number, usage and billing data, and can be suspended or
   * closed independently without touching anyone else's.
   *
   * `userId` stays today's tenant boundary — CallSettings is already 1:1
   * per user, so no separate Organization/Business record is introduced;
   * one CanaresAI login is one resold customer business.
   */
  async provisionForUser(userId, { friendlyName, country = 'IN', areaCode } = {}) {
    assertMainAccountConfigured();

    const existing = await CallSettingsRepository.findOne({ userId });
    if (existing?.telephonyStatus === 'active') {
      return { phoneNumber: existing.assignedPhoneNumber, subaccountSid: existing.telephonySubaccountSid };
    }
    await CallSettingsRepository.updateOne({ userId }, { telephonyStatus: 'provisioning' }, { upsert: true });

    try {
      const mainAuth = basicAuth(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
      const sub = await twilioRequest('/Accounts.json', {
        method: 'POST',
        auth: mainAuth,
        body: { FriendlyName: friendlyName || `customer-${userId}` },
      });
      const subAuth = basicAuth(sub.sid, sub.auth_token);

      const search = await twilioRequest(
        `/Accounts/${sub.sid}/AvailablePhoneNumbers/${country}/Local.json${
          areaCode ? `?AreaCode=${areaCode}` : ''
        }`,
        { auth: subAuth }
      );
      const candidate = search.available_phone_numbers?.[0];
      if (!candidate) {
        throw new AppError(
          502,
          ERROR_CODES.MESSAGING_PROVIDER_ERROR,
          `No available Twilio numbers for ${country}${areaCode ? ` area ${areaCode}` : ''}`
        );
      }

      const number = await twilioRequest(`/Accounts/${sub.sid}/IncomingPhoneNumbers.json`, {
        method: 'POST',
        auth: subAuth,
        body: {
          PhoneNumber: candidate.phone_number,
          VoiceUrl: `${env.APP_URL}/telephony/incoming`,
          VoiceMethod: 'POST',
          StatusCallback: `${env.APP_URL}/telephony/status`,
          StatusCallbackMethod: 'POST',
        },
      });

      await CallSettingsRepository.updateOne(
        { userId },
        {
          assignedPhoneNumber: number.phone_number,
          telephonySubaccountSid: sub.sid,
          telephonyAuthTokenEncrypted: encryptSensitiveText(sub.auth_token),
          telephonyPhoneNumberSid: number.sid,
          telephonyStatus: 'active',
        }
      );
      return { phoneNumber: number.phone_number, subaccountSid: sub.sid };
    } catch (err) {
      await CallSettingsRepository.updateOne({ userId }, { telephonyStatus: 'failed' });
      throw err;
    }
  },

  /** Releases the number and closes the subaccount when a customer offboards. */
  async closeForUser(userId) {
    assertMainAccountConfigured();
    const settings = await CallSettingsRepository.findOne({ userId });
    if (!settings?.telephonySubaccountSid) return;
    const mainAuth = basicAuth(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
    await twilioRequest(`/Accounts/${settings.telephonySubaccountSid}.json`, {
      method: 'POST',
      auth: mainAuth,
      body: { Status: 'closed' },
    });
    await CallSettingsRepository.updateOne(
      { userId },
      { telephonyStatus: 'closed', assignedPhoneNumber: null }
    );
  },
};
