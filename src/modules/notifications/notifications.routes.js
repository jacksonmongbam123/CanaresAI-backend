import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { notificationsController } from './controllers/notifications.controller.js';
import { updatePreferencesSchema } from './validators/notifications.validator.js';

const router = Router();

router.use(authenticate);
router.get('/', notificationsController.list);
router.patch('/:id/read', notificationsController.markRead);
router.get('/preferences', notificationsController.getPreferences);
router.put(
  '/preferences',
  validate({ body: updatePreferencesSchema }),
  notificationsController.updatePreferences
);

export default router;
