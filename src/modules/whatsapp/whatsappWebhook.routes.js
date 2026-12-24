import { Router } from 'express';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { whatsappController } from './controllers/whatsapp.controller.js';

const router = Router();

router.use(webhookRateLimiter);
// Meta verifies the URL with a GET, then delivers messages with POSTs.
router.get('/', whatsappController.verifyWebhook);
router.post('/', whatsappController.receiveWebhook);

// Twilio, as a second WhatsApp provider alongside Meta above — no GET
// handshake step (Twilio webhooks are configured by pasting the URL into the
// Console, not verified by a challenge request), just the two POSTs.
router.post('/twilio', whatsappController.receiveTwilioWebhook);
router.post('/twilio/status', whatsappController.receiveTwilioStatusWebhook);

export default router;
