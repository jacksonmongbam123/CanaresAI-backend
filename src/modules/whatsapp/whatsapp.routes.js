import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { whatsappController } from './controllers/whatsapp.controller.js';
import {
  conversationParamsSchema,
  linkNotificationsSchema,
  requestLinkSchema,
  sendMessageSchema,
} from './validators/whatsapp.validator.js';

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

// Task 7: linking a personal WhatsApp number to this account as an agent channel.
// Distinct from the shared customer-support inbox above.
router.get('/link', whatsappController.getLink);
router.post('/link', validate({ body: requestLinkSchema }), whatsappController.requestLink);
router.delete('/link', whatsappController.unlink);
router.patch(
  '/link/notifications',
  validate({ body: linkNotificationsSchema }),
  whatsappController.updateLinkNotifications
);

export default router;
