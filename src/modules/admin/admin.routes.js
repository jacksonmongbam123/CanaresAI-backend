import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authorize } from '../../middleware/authorize.js';
import { validate } from '../../middleware/validate.js';
import { adminController } from './controllers/admin.controller.js';
import { updateUserStatusSchema } from './validators/admin.validator.js';

const router = Router();

router.use(authenticate, authorize('admin', 'super_admin'));
router.get('/metrics', adminController.metrics);
router.get('/users', adminController.listUsers);
router.patch('/users/:id', validate({ body: updateUserStatusSchema }), adminController.updateUser);
router.get('/audit-logs', adminController.auditLogs);
router.get('/webhook-events', adminController.webhookEvents);

export default router;
