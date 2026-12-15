import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { notificationsController } from './controllers/notifications.controller.js';
import {
  registerPushTokenSchema,
  unregisterPushTokenSchema,
  updatePreferencesSchema,
} from './validators/notifications.validator.js';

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
router.post(
  '/push-token',
  validate({ body: registerPushTokenSchema }),
  notificationsController.registerPushToken
);
router.delete(
  '/push-token',
  validate({ body: unregisterPushTokenSchema }),
  notificationsController.unregisterPushToken
);
router.get('/push-status', notificationsController.getPushStatus);
router.post('/test-push', notificationsController.sendTestNotification);

export default router;
