import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { TaskRepository } from '../tasks.repository.js';

const PRIORITY_WEIGHT = { high: 3, medium: 2, low: 1 };
const OPEN_STATUSES = ['open', 'in_progress', 'review'];

function matches(task, q) {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return (
    String(task.title ?? '').toLowerCase().includes(needle) ||
    String(task.description ?? '').toLowerCase().includes(needle)
  );
}

/** Open tasks first (then by priority, then soonest due), done/cancelled last. */
function sortTasks(tasks) {
  return [...tasks].sort((a, b) => {
    const aOpen = OPEN_STATUSES.includes(a.status) ? 0 : 1;
    const bOpen = OPEN_STATUSES.includes(b.status) ? 0 : 1;
    if (aOpen !== bOpen) return aOpen - bOpen;
    const aPri = PRIORITY_WEIGHT[a.priority] ?? 2;
    const bPri = PRIORITY_WEIGHT[b.priority] ?? 2;
    if (aPri !== bPri) return bPri - aPri;
    const aDue = a.dueAtUtc ? new Date(a.dueAtUtc).getTime() : Infinity;
    const bDue = b.dueAtUtc ? new Date(b.dueAtUtc).getTime() : Infinity;
    return aDue - bDue;
  });
}

async function ownedOrThrow(userId, taskId) {
  const task = await TaskRepository.findOne({ _id: taskId, userId });
  if (!task) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Task not found');
  return task;
}

export const tasksService = {
  /**
   * Flat list of a user's tasks (subtasks included by default, each carrying
   * its own parentTaskId so the caller can nest them; pass topLevelOnly to
   * hide subtasks entirely — getOne is the way to fetch one task with just
   * its own subtasks attached).
   */
  async list(userId, { q, status, topLevelOnly, limit = 200 } = {}) {
    const filter = { userId };
    if (status) filter.status = status;
    if (topLevelOnly) filter.parentTaskId = null;

    const tasks = await TaskRepository.findMany(filter, { sort: { createdAt: -1 }, limit: 1000 });
    const filtered = q ? tasks.filter((t) => matches(t, q)) : tasks;
    return sortTasks(filtered).slice(0, limit);
  },

  async getOne(userId, taskId) {
    const task = await ownedOrThrow(userId, taskId);
    const subtasks = await TaskRepository.findMany(
      { userId, parentTaskId: taskId },
      { sort: { createdAt: 1 }, limit: 200 }
    );
    return { task, subtasks: sortTasks(subtasks) };
  },

  async create(userId, input) {
    let parentTaskId = input.parentTaskId || null;
    if (parentTaskId) {
      const parent = await TaskRepository.findOne({ _id: parentTaskId, userId });
      if (!parent) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Parent task not found');
      // One level deep only: a subtask of a subtask is flattened onto the
      // same top-level parent, rather than silently building a chain no UI
      // here is designed to show.
      if (parent.parentTaskId) parentTaskId = String(parent.parentTaskId);
    }

    return TaskRepository.create({
      userId,
      title: input.title.trim(),
      description: input.description ?? '',
      priority: input.priority ?? 'medium',
      status: 'open',
      dueAtUtc: input.dueAtUtc ?? null,
      completedAt: null,
      parentTaskId,
    });
  },

  async update(userId, taskId, updates) {
    await ownedOrThrow(userId, taskId);
    const next = { ...updates };
    if (updates.title !== undefined) next.title = updates.title.trim();
    if (updates.status === 'completed') next.completedAt = new Date().toISOString();
    if (updates.status && updates.status !== 'completed') next.completedAt = null;

    const updated = await TaskRepository.updateOne({ _id: taskId, userId }, next);
    if (!updated) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Task not found');
    return updated;
  },

  async complete(userId, taskId) {
    await ownedOrThrow(userId, taskId);
    return TaskRepository.updateOne(
      { _id: taskId, userId },
      { status: 'completed', completedAt: new Date().toISOString() }
    );
  },

  async remove(userId, taskId) {
    await ownedOrThrow(userId, taskId);
    // Deleting a parent task takes its subtasks with it — an orphaned
    // subtask with no parent to show it under would be unreachable from
    // the flat list's topLevelOnly view and from getOne alike.
    await TaskRepository.deleteMany({ userId, parentTaskId: taskId });
    await TaskRepository.deleteOne({ _id: taskId, userId });
    return { deleted: true, taskId };
  },

  /** Open (not completed/cancelled) tasks due today or earlier, for the morning briefing. */
  async dueTodayOrOverdue(userId, dayEndUtcIso) {
    const tasks = await TaskRepository.findMany(
      { userId, status: { $in: OPEN_STATUSES }, dueAtUtc: { $ne: null, $lte: dayEndUtcIso } },
      { sort: { dueAtUtc: 1 }, limit: 50 }
    );
    return sortTasks(tasks);
  },
};
