import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { webhookRateLimiter } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { personalCallsController } from './controllers/personalCalls.controller.js';
import {
  registerDeviceSchema,
  reportDeviceEventSchema,
  updatePersonalCallSettingsSchema,
} from './validators/personalCalls.validator.js';

const router = Router();

// The phone's background receiver reports here with its own device token
// (see personalCalls.service.js#authenticateDevice), so this one route sits
// in front of the session check below.
router.post(
  '/device-events',
  webhookRateLimiter,
  validate({ body: reportDeviceEventSchema }),
  personalCallsController.deviceEvent
);

router.use(authenticate);
router.get('/status', personalCallsController.status);
router.put('/settings', validate({ body: updatePersonalCallSettingsSchema }), personalCallsController.updateSettings);
router.post('/device', validate({ body: registerDeviceSchema }), personalCallsController.registerDevice);
router.delete('/device', personalCallsController.unregisterDevice);

export default router;
