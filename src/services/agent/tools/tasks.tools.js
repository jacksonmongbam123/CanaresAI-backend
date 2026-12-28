import { z } from 'zod';
import { registerTool } from '../registry.js';
import { tasksService } from '../../../modules/tasks/services/tasks.service.js';

export function registerTasksTools() {
  registerTool({
    name: 'tasks.list',
    specialist: 'reminders',
    description:
      "Search/list the user's tasks (to-dos), optionally filtered by status. Omit the query to list open tasks first, " +
      'highest priority and soonest due first. Each task shows its id, title, status, priority, due date, and whether ' +
      "it's a subtask (parentTaskId) or has any of its own.",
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
      'Create a task (to-do) for the user, with an optional priority and due date. Pass parentTaskId to create it as ' +
      'a subtask of an existing task.',
    risk: 'write',
    idempotent: false,
    args: z.object({
      title: z.string().min(1).max(200),
      description: z.string().max(2000).optional(),
      priority: z.enum(['low', 'medium', 'high']).optional(),
      dueAtUtc: z.string().datetime({ offset: true }).nullable().optional(),
      parentTaskId: z.string().min(1).nullable().optional(),
    }),
    async handler(ctx, args) {
      const task = await tasksService.create(ctx.userId, args);
      return { id: String(task._id), title: task.title, status: task.status, priority: task.priority };
    },
    async verify(ctx, _args, result) {
      const found = await tasksService.getOne(ctx.userId, result.id).catch(() => null);
      return found ? { ok: true } : { ok: false, note: 'Task not found on re-read after creation.' };
    },
    summarize(result) {
      return `Created task "${result.title}" (${result.priority} priority).`;
    },
  });

  registerTool({
    name: 'tasks.update',
    specialist: 'reminders',
    description:
      "Update one of the user's tasks by id — title, description, priority, status, or due date. Only the fields " +
      'provided are changed. Use status "completed" to mark it done, or tasks.complete for that specifically.',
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
