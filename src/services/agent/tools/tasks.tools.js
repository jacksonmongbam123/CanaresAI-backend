import { z } from 'zod';
import { registerTool } from '../registry.js';
import { tasksService } from '../../../modules/tasks/services/tasks.service.js';

/** The words the Tasks screen uses for each status. */
const BOARD = 'On the Tasks board "To do" is open, "In progress" is in_progress, "Review" is review and "Done" is completed.';

export function registerTasksTools() {
  registerTool({
    name: 'tasks.list',
    specialist: 'reminders',
    description:
      "Search/list the user's tasks (to-dos), optionally filtered by status. Omit the query to list open tasks first, " +
      'highest priority and soonest due first. Each task shows its id, title, status, priority, due date, and whether ' +
      "it's a subtask (parentTaskId) or has any of its own. Use it to find the id of a task the user names, or to report " +
      `progress. ${BOARD}`,
    risk: 'read',
    idempotent: true,
    args: z.object({
      q: z.string().max(200).optional(),
      status: z.enum(['open', 'in_progress', 'review', 'completed', 'cancelled']).optional(),
      limit: z.number().int().positive().max(100).optional(),
    }),
    async handler(ctx, args) {
      const tasks = await tasksService.list(ctx.userId, {
        q: args.q,
        status: args.status,
        limit: args.limit ?? 30,
      });
      return tasks.map((t) => ({
        id: String(t._id),
        title: t.title,
        description: t.description ?? '',
        status: t.status,
        priority: t.priority,
        dueAtUtc: t.dueAtUtc,
        parentTaskId: t.parentTaskId ? String(t.parentTaskId) : null,
      }));
    },
    summarize(result) {
      return `Found ${result.length} task(s).`;
    },
  });

  registerTool({
    name: 'tasks.create',
    specialist: 'reminders',
    description:
      'Create a task (to-do) for the user, with optional notes (description), priority, due date and status. Pass ' +
      'subtasks (their titles) to create the steps with it, or parentTaskId to add one subtask to an existing task. ' +
      BOARD,
    risk: 'write',
    idempotent: false,
    args: z.object({
      title: z.string().min(1).max(200),
      description: z.string().max(2000).optional(),
      priority: z.enum(['low', 'medium', 'high']).optional(),
      dueAtUtc: z.string().datetime({ offset: true }).nullable().optional(),
      parentTaskId: z.string().min(1).nullable().optional(),
      status: z.enum(['open', 'in_progress', 'review', 'completed']).optional(),
      subtasks: z.array(z.string().trim().min(1).max(200)).max(15).optional(),
    }),
    async handler(ctx, args) {
      const { status, subtasks = [], ...input } = args;
      let task = await tasksService.create(ctx.userId, input);
      for (const title of subtasks) {
        await tasksService.create(ctx.userId, { title, parentTaskId: String(task._id) });
      }
      if (status && status !== 'open') task = await tasksService.update(ctx.userId, String(task._id), { status });
      return { id: String(task._id), title: task.title, status: task.status, priority: task.priority, subtasks: subtasks.length };
    },
    async verify(ctx, _args, result) {
      const found = await tasksService.getOne(ctx.userId, result.id).catch(() => null);
      return found ? { ok: true } : { ok: false, note: 'Task not found on re-read after creation.' };
    },
    summarize(result) {
      const steps = result.subtasks ? ` with ${result.subtasks} subtask(s)` : '';
      return `Created task "${result.title}" (${result.priority} priority)${steps}.`;
    },
  });

  registerTool({
    name: 'tasks.update',
    specialist: 'reminders',
    description:
      "Update one of the user's tasks by id — title, description, priority, status, or due date. Only the fields " +
      'provided are changed, and status moves it between board columns. Get the id from tasks.list first. ' +
      BOARD,
    risk: 'write',
    idempotent: false,
    args: z.object({
      taskId: z.string().min(1),
      title: z.string().min(1).max(240).optional(),
      description: z.string().max(5000).optional(),
      priority: z.enum(['low', 'medium', 'high']).optional(),
      status: z.enum(['open', 'in_progress', 'review', 'completed', 'cancelled']).optional(),
      dueAtUtc: z.string().datetime({ offset: true }).nullable().optional(),
    }),
    async handler(ctx, args) {
      const { taskId, ...updates } = args;
      const updated = await tasksService.update(ctx.userId, taskId, updates);
      return { id: String(updated._id), title: updated.title, status: updated.status };
    },
    async verify(ctx, args, result) {
      const found = await tasksService.getOne(ctx.userId, result.id).catch(() => null);
      if (!found) return { ok: false, note: 'Task not found on re-read after update.' };
      if (args.status && found.task.status !== args.status) return { ok: false, note: 'Status does not reflect the update.' };
      return { ok: true };
    },
    summarize(result) {
      return `Updated task "${result.title}" (status: ${result.status}).`;
    },
  });

  registerTool({
    name: 'tasks.complete',
    specialist: 'reminders',
    description: "Mark one of the user's tasks as completed.",
    risk: 'write',
    idempotent: true,
    args: z.object({ taskId: z.string().min(1) }),
    async handler(ctx, args) {
      const updated = await tasksService.complete(ctx.userId, args.taskId);
      return { id: String(updated._id), title: updated.title, status: updated.status };
    },
    async verify(ctx, args) {
      const found = await tasksService.getOne(ctx.userId, args.taskId).catch(() => null);
      return found?.task.status === 'completed' ? { ok: true } : { ok: false, note: 'Task is not marked completed on re-read.' };
    },
    summarize(result) {
      return `Marked task "${result.title}" as completed.`;
    },
  });

  registerTool({
    name: 'tasks.delete',
    specialist: 'reminders',
    description: "Permanently delete one of the user's tasks by id, along with any of its subtasks.",
    risk: 'sensitive',
    idempotent: true,
    args: z.object({ taskId: z.string().min(1) }),
    async handler(ctx, args) {
      return tasksService.remove(ctx.userId, args.taskId);
    },
    async verify(ctx, args) {
      const stillThere = await tasksService.getOne(ctx.userId, args.taskId).then(() => true).catch(() => false);
      return stillThere ? { ok: false, note: 'Task still present after deletion.' } : { ok: true };
    },
    summarize() {
      return 'Deleted the task.';
    },
  });
}
