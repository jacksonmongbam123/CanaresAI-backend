import { sendSuccess } from '../../../utils/response.js';
import { whatsappAdapter } from '../../../services/whatsapp/whatsapp.adapter.js';
import { whatsappService } from '../services/whatsapp.service.js';
import { logger } from '../../../utils/logger.js';

export const whatsappController = {
  async status(req, res) {
    sendSuccess(res, whatsappService.status());
  },

  async listConversations(req, res) {
    sendSuccess(res, { conversations: await whatsappService.listConversations() });
  },

  async listMessages(req, res) {
    sendSuccess(res, await whatsappService.listMessages(req.params.phone));
  },

  async sendMessage(req, res) {
    const message = await whatsappService.sendMessage(req.user.id, req.body);
    sendSuccess(res, { message }, 201);
  },

  /** Meta's one-time GET handshake when the webhook URL is saved. */
  async verifyWebhook(req, res) {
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
  },

  async receiveWebhook(req, res) {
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
  },
};
