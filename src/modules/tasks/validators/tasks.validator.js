import { z } from 'zod';

const PRIORITY = z.enum(['low', 'medium', 'high']);
const STATUS = z.enum(['open', 'in_progress', 'review', 'completed', 'cancelled']);

export const createTaskSchema = z.object({
  title: z.string().min(1).max(240),
  description: z.string().max(5000).optional().default(''),
  priority: PRIORITY.optional().default('medium'),
  dueAtUtc: z.string().datetime().nullable().optional().default(null),
  // A subtask's own parent id — must be an existing top-level task of the
  // same user; checked in the service, not here.
  parentTaskId: z.string().min(1).nullable().optional().default(null),
});

export const updateTaskSchema = z.object({
  title: z.string().min(1).max(240).optional(),
  description: z.string().max(5000).optional(),
  priority: PRIORITY.optional(),
  status: STATUS.optional(),
  dueAtUtc: z.string().datetime().nullable().optional(),
});

export const listTasksSchema = z.object({
  // Substring search over title and description.
  q: z.string().max(200).optional(),
  status: STATUS.optional(),
  // Only top-level tasks (hides subtasks from the flat list; a task's
  // subtasks come back alongside it from getOne instead).
  topLevelOnly: z.coerce.boolean().optional().default(false),
  limit: z.coerce.number().int().min(1).max(500).optional().default(200),
});
