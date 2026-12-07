import { Router } from 'express';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { whatsappController } from './controllers/whatsapp.controller.js';

const router = Router();

router.use(webhookRateLimiter);
// Meta verifies the URL with a GET, then delivers messages with POSTs.
router.get('/', whatsappController.verifyWebhook);
router.post('/', whatsappController.receiveWebhook);

export default router;
