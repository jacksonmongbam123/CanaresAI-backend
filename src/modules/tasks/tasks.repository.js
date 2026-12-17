import { CollectionRepository } from '../../utils/store.js';
import { TaskModel } from './models/tasks.model.js';

export const TaskRepository = new CollectionRepository('tasks', TaskModel);
