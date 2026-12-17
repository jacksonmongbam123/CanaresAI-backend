import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { validate } from '../../middleware/validate.js';
import { tasksController } from './controllers/tasks.controller.js';
import { createTaskSchema, listTasksSchema, updateTaskSchema } from './validators/tasks.validator.js';

const router = Router();

router.use(authenticate);
router.get('/', validate({ query: listTasksSchema }), tasksController.list);
router.post('/', validate({ body: createTaskSchema }), tasksController.create);
router.get('/:id', tasksController.getOne);
router.put('/:id', validate({ body: updateTaskSchema }), tasksController.update);
router.patch('/:id/complete', tasksController.complete);
router.delete('/:id', tasksController.deleteOne);

export default router;
