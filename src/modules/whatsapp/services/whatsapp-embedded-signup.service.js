import crypto from 'node:crypto';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { logger } from '../../../utils/logger.js';
import { whatsappAdapter } from '../../../services/whatsapp/whatsapp.adapter.js';
import { WhatsappTenantAccountRepository } from '../whatsapp-tenant-account.repository.js';
import { env } from '../../../../config/env.js';

/**
 * Meta Embedded Signup: a customer business connects their own WhatsApp
 * number through our app. The frontend page runs the Facebook JS SDK's
 * FB.login({ config_id: ... }) popup, which on success hands back:
 *  - a one-time `code` (via the login callback), and
 *  - `waba_id` + `phone_number_id` (via a 'WA_EMBEDDED_SIGNUP' postMessage
 *    event Meta's iframe sends to the page, not the login callback) —
 *    see the signup page for both listeners.
 * Both are required: the code proves the grant happened; the ids say what
 * was actually granted (the code alone names no WABA or number).
 *
 * This only records the connection (whatsapp-tenant-account.model.js).
 * Routing actual inbound/outbound messages to the right tenant by
 * phoneNumberId — so each customer's conversations stay separate from
 * every other's and from CanaresAI's own number — is a further change to
 * whatsapp.service.js and the webhook handler, not done here.
 */
export const whatsappEmbeddedSignupService = {
  isConfigured() {
    return Boolean(env.HAS_WHATSAPP_EMBEDDED_SIGNUP);
  },

  publicConfig() {
    if (!env.HAS_WHATSAPP_EMBEDDED_SIGNUP) {
      return { configured: false, appId: null, configId: null, graphVersion: env.WHATSAPP_GRAPH_VERSION };
    }
    return {
      configured: true,
      appId: env.WHATSAPP_APP_ID,
      configId: env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID,
      graphVersion: env.WHATSAPP_GRAPH_VERSION,
    };
  },

  async listForUser(userId) {
    return WhatsappTenantAccountRepository.findMany({ userId }, { sort: { createdAt: -1 } });
  },

  /**
   * Runs the three Graph calls Meta's docs describe as "finish the signup"
   * (subscribe the webhook, register the number) and saves the connection.
   * Each step's failure is recorded on the saved record rather than only
   * thrown, since a customer who got through Meta's own popup should see
   * *why* the connection still isn't usable, not just a 500.
   */
  async completeSignup({ userId, code, wabaId, phoneNumberId }) {
    if (!env.HAS_WHATSAPP_EMBEDDED_SIGNUP) {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        'Embedded Signup is not configured on the server yet.'
      );
    }

    const existing = await WhatsappTenantAccountRepository.findOne({ phoneNumberId });
    if (existing && String(existing.userId) !== String(userId)) {
      throw new AppError(
        409,
        ERROR_CODES.CONFLICT,
        'This WhatsApp number is already connected to a different CanaresAI account.'
      );
    }

    const record =
      existing ??
      (await WhatsappTenantAccountRepository.create({
        userId,
        wabaId,
        phoneNumberId,
        status: 'pending',
      }));

    // The exchanged token is used only for the two calls below; ongoing
    // messaging for this tenant uses the System User token (see
    // whatsappAdapter.subscribeWabaWebhook/registerPhoneNumber's own doc
    // comments) — but exchange still runs first, since its success is what
    // actually proves Meta considers this `code` valid for this WABA.
    let token;
    try {
      token = await whatsappAdapter.exchangeEmbeddedSignupCode(code);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await WhatsappTenantAccountRepository.updateOne({ _id: record._id }, { lastError: message });
      throw err;
    }

    try {
      await whatsappAdapter.subscribeWabaWebhook(wabaId, token);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('Embedded Signup: webhook subscription failed', { wabaId, error: message });
      await WhatsappTenantAccountRepository.updateOne({ _id: record._id }, { lastError: message });
      throw err;
    }

    try {
      // A 6-digit PIN Meta requires for two-step verification on this
      // number. Re-registering an already-registered number answers with
      // an error naming that, which is not a real failure here — the
      // number is in the state we wanted either way.
      const pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      await whatsappAdapter.registerPhoneNumber(phoneNumberId, pin, token);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/already registered/i.test(message)) {
        logger.warn('Embedded Signup: number registration failed', { phoneNumberId, error: message });
        await WhatsappTenantAccountRepository.updateOne({ _id: record._id }, { lastError: message });
        throw err;
      }
    }

    let details = {};
    try {
      details = await whatsappAdapter.getPhoneNumberDetails(phoneNumberId, token);
    } catch (err) {
      // Cosmetic only (verified_name/display_phone_number) — the connection
      // itself is already good at this point, so this alone must not fail it.
      logger.warn('Embedded Signup: could not fetch phone number details', {
        phoneNumberId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return WhatsappTenantAccountRepository.updateOne(
      { _id: record._id },
      {
        status: 'active',
        connectedAt: new Date().toISOString(),
        webhookSubscribedAt: new Date().toISOString(),
        displayPhoneNumber: details.display_phone_number ?? record.displayPhoneNumber ?? null,
        verifiedName: details.verified_name ?? record.verifiedName ?? null,
        lastError: null,
      }
    );
  },
};
