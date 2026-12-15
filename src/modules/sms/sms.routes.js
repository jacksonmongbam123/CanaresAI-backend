import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { smsController } from './controllers/sms.controller.js';
import { sendSmsSchema } from './validators/sms.validator.js';

const router = Router();

router.use(authenticate);
router.get('/', smsController.list);
router.post('/send', validate({ body: sendSmsSchema }), smsController.send);

export default router;
