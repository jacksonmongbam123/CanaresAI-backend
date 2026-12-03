import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { documentChatController } from './controllers/documentChat.controller.js';
import { askQuestionSchema, createChatSchema } from './validators/documentChat.validator.js';

const router = Router();

router.use(authenticate);
router.post('/', validate({ body: createChatSchema }), documentChatController.create);
router.get('/', documentChatController.list);
router.get('/:id', documentChatController.getOne);
router.post('/:id/messages', validate({ body: askQuestionSchema }), documentChatController.askQuestion);
router.delete('/:id', documentChatController.deleteOne);

export default router;
