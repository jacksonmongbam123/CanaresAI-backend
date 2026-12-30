import { sendSuccess } from '../../../utils/response.js';
import { whatsappAdapter } from '../../../services/whatsapp/whatsapp.adapter.js';
import { telephonyAdapter } from '../../../services/telephony/telephony.adapter.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { whatsappLinkService } from '../services/whatsapp-link.service.js';
import { whatsappEmbeddedSignupService } from '../services/whatsapp-embedded-signup.service.js';
import { logger } from '../../../utils/logger.js';

/** Never return codeHash/pendingPhone-internals to the client. */
function sanitizeLink(link) {
  if (!link) return null;
  const { codeHash: _codeHash, ...safe } = link;
  return safe;
}

/**
 * Express 4 does not catch rejected promises from a handler, so every async
 * controller forwards its error to next() — otherwise a thrown AppError
 * becomes an unhandled rejection and takes the process down.
 */
export const whatsappController = {
  status(_req, res, next) {
    try {
      sendSuccess(res, whatsappService.status());
    } catch (err) {
      next(err);
    }
  },

  async listConversations(req, res, next) {
    try {
      sendSuccess(res, { conversations: await whatsappService.listConversations(req.user.id) });
    } catch (err) {
      next(err);
    }
  },

  async listMessages(req, res, next) {
    try {
      sendSuccess(res, await whatsappService.listMessages(req.user.id, req.params.phone));
    } catch (err) {
      next(err);
    }
  },

  async deleteConversation(req, res, next) {
    try {
      sendSuccess(res, await whatsappService.deleteConversation(req.user.id, req.params.phone));
    } catch (err) {
      next(err);
    }
  },

  async sendMessage(req, res, next) {
    try {
      const { reminder, ...input } = req.body;
      const message = reminder
        ? await whatsappService.sendReminder(req.user.id, input.to, reminder)
        : await whatsappService.sendMessage(req.user.id, input);
      sendSuccess(res, { message }, 201);
    } catch (err) {
      next(err);
    }
  },

  /** Task 7: the caller's own agent-channel link status, if any. */
  async getLink(req, res, next) {
    try {
      const link = await whatsappLinkService.getForUser(req.user.id);
      sendSuccess(res, { link: sanitizeLink(link) });
    } catch (err) {
      next(err);
    }
  },

  async requestLink(req, res, next) {
    try {
      const result = await whatsappLinkService.requestLink(req.user.id, req.body.phone);
      sendSuccess(res, result, 202);
    } catch (err) {
      next(err);
    }
  },

  async unlink(req, res, next) {
    try {
      const link = await whatsappLinkService.unlink(req.user.id);
      sendSuccess(res, { link: sanitizeLink(link) });
    } catch (err) {
      next(err);
    }
  },

  /** Task 7: in-app toggle for which agent events get pushed to WhatsApp. */
  async updateLinkNotifications(req, res, next) {
    try {
      const link = await whatsappLinkService.updateNotificationPrefs(req.user.id, req.body);
      sendSuccess(res, { link: sanitizeLink(link) });
    } catch (err) {
      next(err);
    }
  },

  /** What the signup page needs to init the Facebook JS SDK — no secret in it. */
  embeddedSignupConfig(_req, res, next) {
    try {
      sendSuccess(res, whatsappEmbeddedSignupService.publicConfig());
    } catch (err) {
      next(err);
    }
  },

  /** Every WhatsApp number the caller's account has connected via Embedded Signup. */
  async listEmbeddedSignupAccounts(req, res, next) {
    try {
      sendSuccess(res, { accounts: await whatsappEmbeddedSignupService.listForUser(req.user.id) });
    } catch (err) {
      next(err);
    }
  },

  /** Finishes the signup Meta's popup started: subscribe + register + save. */
  async completeEmbeddedSignup(req, res, next) {
    try {
      const account = await whatsappEmbeddedSignupService.completeSignup({
        userId: req.user.id,
        ...req.body,
      });
      sendSuccess(res, { account }, 201);
    } catch (err) {
      next(err);
    }
  },

  /** Meta's one-time GET handshake when the webhook URL is saved. */
  verifyWebhook(req, res, next) {
    try {
      const challenge = whatsappAdapter.verifyWebhookChallenge({
        mode: req.query['hub.mode'],
        token: req.query['hub.verify_token'],
        challenge: req.query['hub.challenge'],
      });
      if (challenge === null) {
        res.status(403).send('Forbidden');
        return;
      }
      // Meta expects the raw challenge string, not a JSON envelope.
      res.status(200).send(String(challenge));
    } catch (err) {
      next(err);
    }
  },

  receiveWebhook(req, res, next) {
    try {
      const valid = whatsappAdapter.verifySignature(req.rawBody, req.get('x-hub-signature-256'));
      if (!valid) {
        logger.warn('Rejected WhatsApp webhook with an invalid signature');
        res.status(401).json({ success: false, error: { code: 'WEBHOOK_VERIFICATION_FAILED' } });
        return;
      }

      // Acknowledge immediately: Meta retries anything slower than ~20s, and a
      // retry storm is worse than a late reply.
      res.status(200).json({ received: true });

      whatsappService.handleWebhook(req.body, req.requestId).catch((err) => {
        logger.error('WhatsApp webhook processing failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Twilio's inbound-message webhook for the WhatsApp-enabled number — same
   * shared code path as Meta's receiveWebhook above (whatsappService.handleWebhook),
   * just a different signature scheme and payload shape. Twilio's signature
   * covers the exact URL plus the already-parsed form fields (no raw-body
   * capture needed, unlike Meta's byte-exact HMAC), and telephonyAdapter's
   * verifier is the same one already used for the Calls/SMS Twilio webhooks.
   */
  receiveTwilioWebhook(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const valid = telephonyAdapter.verifyTwilioSignature({
        url: fullUrl,
        payload: req.body || {},
        signatureHeader: req.header('x-twilio-signature'),
      });
      if (!valid) {
        logger.warn('Rejected Twilio WhatsApp webhook with an invalid signature');
        res.status(401).json({ success: false, error: { code: 'WEBHOOK_VERIFICATION_FAILED' } });
        return;
      }

      // Acknowledge immediately: Twilio retries anything slower than ~15s, and a
      // retry storm is worse than a late reply (same reasoning as Meta's route).
      res.type('text/xml').status(200).send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');

      whatsappService.handleWebhook(req.body, req.requestId, 'twilio').catch((err) => {
        logger.error('Twilio WhatsApp webhook processing failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      next(err);
    }
  },

  /** Twilio's separate delivery-status webhook for the WhatsApp number (see
   *  whatsappService.handleStatusCallback's own doc comment for why this is
   *  a second route rather than folded into receiveTwilioWebhook above). */
  receiveTwilioStatusWebhook(req, res, next) {
    try {
      const fullUrl = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
      const valid = telephonyAdapter.verifyTwilioSignature({
        url: fullUrl,
        payload: req.body || {},
        signatureHeader: req.header('x-twilio-signature'),
      });
      if (!valid) {
        logger.warn('Rejected Twilio WhatsApp status webhook with an invalid signature');
        res.status(401).json({ success: false, error: { code: 'WEBHOOK_VERIFICATION_FAILED' } });
        return;
      }

      res.status(200).json({ received: true });

      whatsappService.handleStatusCallback(req.body, req.requestId).catch((err) => {
        logger.error('Twilio WhatsApp status webhook processing failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      next(err);
    }
  },
};
