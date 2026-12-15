import { Router } from 'express';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { smsController } from './controllers/sms.controller.js';

const router = Router();

router.use(webhookRateLimiter);
router.post('/inbound', smsController.webhookInbound);
router.post('/status', smsController.webhookStatus);

export default router;
