import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { appointmentsController } from './controllers/appointments.controller.js';
import { requestBookingSchema } from './validators/appointments.validator.js';

const router = Router();

router.use(authenticate);
router.get('/', appointmentsController.list);
router.post('/', validate({ body: requestBookingSchema }), appointmentsController.create);
router.get('/:id', appointmentsController.getOne);

export default router;
