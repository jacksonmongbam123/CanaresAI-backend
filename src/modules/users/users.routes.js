import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { usersController } from './controllers/users.controller.js';
import { updateProfileSchema, updateSettingsSchema } from './validators/users.validator.js';

const router = Router();

router.use(authenticate);
router.get('/profile', usersController.getProfile);
router.put('/profile', validate({ body: updateProfileSchema }), usersController.updateProfile);
router.delete('/account', usersController.deleteAccount);
router.get('/export', usersController.exportData);
router.get('/settings', usersController.getSettings);
router.put('/settings', validate({ body: updateSettingsSchema }), usersController.updateSettings);

export default router;
