import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { whatsappController } from './controllers/whatsapp.controller.js';
import { conversationParamsSchema, sendMessageSchema } from './validators/whatsapp.validator.js';

const router = Router();

router.use(authenticate);
router.get('/status', whatsappController.status);
router.get('/conversations', whatsappController.listConversations);
router.get(
  '/conversations/:phone/messages',
  validate({ params: conversationParamsSchema }),
  whatsappController.listMessages
);
router.post('/send', validate({ body: sendMessageSchema }), whatsappController.sendMessage);

export default router;
