import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { callAssistantController } from './controllers/callAssistant.controller.js';
import {
  createFaqSchema,
  evaluateCallerUtteranceSchema,
  updateCallSettingsSchema,
} from './validators/callAssistant.validator.js';

const router = Router();

router.use(authenticate);
router.get('/', callAssistantController.getSettings);
router.put('/', validate({ body: updateCallSettingsSchema }), callAssistantController.updateSettings);
router.post('/faqs', validate({ body: createFaqSchema }), callAssistantController.addFaq);
router.delete('/faqs/:id', callAssistantController.deleteFaq);
router.post(
  '/assist-intent',
  validate({ body: evaluateCallerUtteranceSchema }),
  callAssistantController.evaluateIntent
);

export default router;
