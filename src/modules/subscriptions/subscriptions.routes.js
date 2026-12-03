import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { subscriptionsController } from './controllers/subscriptions.controller.js';
import { changePlanSchema } from './validators/subscriptions.validator.js';

const router = Router();

router.get('/plans', subscriptionsController.listPlans);
router.use(authenticate);
router.get('/current', subscriptionsController.getCurrent);
router.post('/change-plan', validate({ body: changePlanSchema }), subscriptionsController.changePlan);

export default router;
