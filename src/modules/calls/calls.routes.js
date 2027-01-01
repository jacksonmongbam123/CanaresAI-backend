import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { callsController } from './controllers/calls.controller.js';
import { bulkContactsSchema, createContactSchema, placeCallSchema, simulateCallSchema } from './validators/calls.validator.js';

const router = Router();

router.use(authenticate);
router.get('/contacts', callsController.listContacts);
router.post('/contacts', validate({ body: createContactSchema }), callsController.createContact);
router.post('/contacts/bulk', validate({ body: bulkContactsSchema }), callsController.createContacts);
router.delete('/contacts/:id', callsController.deleteContact);

router.post('/outbound', validate({ body: placeCallSchema }), callsController.placeCall);
router.post('/simulate', validate({ body: simulateCallSchema }), callsController.simulate);
router.get('/', callsController.list);
router.get('/:id', callsController.getOne);
router.delete('/:id', callsController.deleteCall);
router.get('/:id/transcript', callsController.transcript);
router.get('/:id/summary', callsController.summary);
router.get('/:id/recording-link', callsController.recordingLink);
router.post('/:id/summarize', callsController.summarize);

export default router;
