import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { notesController } from './controllers/notes.controller.js';
import { createNoteSchema, listNotesSchema, updateNoteSchema } from './validators/notes.validator.js';

const router = Router();

router.use(authenticate);
router.get('/', validate({ query: listNotesSchema }), notesController.list);
router.post('/', validate({ body: createNoteSchema }), notesController.create);
router.get('/:id', notesController.getOne);
router.put('/:id', validate({ body: updateNoteSchema }), notesController.update);
router.delete('/:id', notesController.deleteOne);

export default router;
