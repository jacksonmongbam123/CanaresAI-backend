import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { remindersController } from './controllers/reminders.controller.js';
import {
  createReminderSchema,
  parseReminderSchema,
  updateReminderSchema,
} from './validators/reminders.validator.js';

const router = Router();

router.use(authenticate);
router.get('/', remindersController.list);
router.post('/', validate({ body: createReminderSchema }), remindersController.create);
router.post('/parse', validate({ body: parseReminderSchema }), remindersController.parse);
router.get('/:id', remindersController.getOne);
router.put('/:id', validate({ body: updateReminderSchema }), remindersController.update);
router.patch('/:id/complete', remindersController.complete);
router.delete('/:id', remindersController.deleteOne);

export default router;
