import { sendSuccess } from '../../../utils/response.js';
import { whatsappAdapter } from '../../../services/whatsapp/whatsapp.adapter.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { logger } from '../../../utils/logger.js';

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

  async sendMessage(req, res, next) {
    try {
      const message = await whatsappService.sendMessage(req.user.id, req.body);
      sendSuccess(res, { message }, 201);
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
};
