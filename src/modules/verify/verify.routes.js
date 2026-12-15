import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { verifyController } from './verify.controller.js';
import { checkVerificationSchema, startVerificationSchema } from './verify.validator.js';

const router = Router();

router.use(authenticate);
router.post('/start', validate({ body: startVerificationSchema }), verifyController.start);
router.post('/check', validate({ body: checkVerificationSchema }), verifyController.check);

export default router;
