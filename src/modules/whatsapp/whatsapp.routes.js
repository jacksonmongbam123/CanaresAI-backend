import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { whatsappController } from './controllers/whatsapp.controller.js';
import {
  conversationParamsSchema,
  embeddedSignupCompleteSchema,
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
router.delete(
  '/conversations/:phone',
  validate({ params: conversationParamsSchema }),
  whatsappController.deleteConversation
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

// Meta Embedded Signup: a customer business connecting their own WABA
// through CanaresAI. /config has no secrets in it — it's what the signup
// page (hosted separately, see whatsapp-embedded-signup.service.js) reads
// to initialise the Facebook JS SDK.
router.get('/embedded-signup/config', whatsappController.embeddedSignupConfig);
router.get('/embedded-signup/accounts', whatsappController.listEmbeddedSignupAccounts);
router.post(
  '/embedded-signup/complete',
  validate({ body: embeddedSignupCompleteSchema }),
  whatsappController.completeEmbeddedSignup
);

export default router;
