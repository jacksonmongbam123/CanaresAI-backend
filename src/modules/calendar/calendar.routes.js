import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { calendarController } from './controllers/calendar.controller.js';
import { connectGoogleNativeSchema, createEventSchema, updateEventSchema } from './validators/calendar.validator.js';

const router = Router();

router.get('/google/callback', calendarController.googleCallback);

router.use(authenticate);
router.get('/events', calendarController.listEvents);
router.post('/events', validate({ body: createEventSchema }), calendarController.createEvent);
router.put('/events/:id', validate({ body: updateEventSchema }), calendarController.updateEvent);
router.delete('/events/:id', calendarController.deleteEvent);
router.get('/connections', calendarController.listConnections);
router.get('/google/connect', calendarController.googleConnect);
router.post(
  '/google/connect-native',
  validate({ body: connectGoogleNativeSchema }),
  calendarController.connectNative
);
router.post('/sync', calendarController.sync);

export default router;
