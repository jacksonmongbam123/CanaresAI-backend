import { Router } from 'express';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { subscriptionsController } from './controllers/subscriptions.controller.js';

const router = Router();

router.use(webhookRateLimiter);
router.post('/', subscriptionsController.razorpayWebhook);

export default router;
