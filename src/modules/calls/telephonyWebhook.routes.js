import { Router } from 'express';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { callsController } from './controllers/calls.controller.js';

const router = Router();

router.use(webhookRateLimiter);
router.post('/incoming', callsController.webhookIncoming);
router.post('/gather', callsController.webhookGather);
router.post('/status', callsController.webhookStatus);
router.post('/recording', callsController.webhookRecording);
router.post('/transcription', callsController.webhookTranscription);
router.get('/audio/:token', callsController.webhookTtsAudio);

export default router;
