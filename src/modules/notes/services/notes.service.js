import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { NoteRepository } from '../notes.repository.js';

/**
 * Every query is scoped by userId, including the lookups behind update and
 * delete: a note id alone must never be enough to reach someone else's note.
 */

/**
 * Search runs in the service rather than the query, because the standalone
 * store does not understand $or or a RegExp and silently returns everything
 * when handed one — the filter would work against MongoDB and quietly fail
 * everywhere else. A user's notes are capped at 500, so matching in memory
 * costs nothing and behaves identically on both backends.
 */
function matches(note, q) {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return (
    String(note.title ?? '').toLowerCase().includes(needle) ||
    String(note.body ?? '').toLowerCase().includes(needle)
  );
}

async function ownedOrThrow(userId, noteId) {
  const note = await NoteRepository.findOne({ _id: noteId, userId });
  if (!note) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Note not found');
  return note;
}

export const notesService = {
  async list(userId, { q, limit = 200 } = {}) {
    const notes = await NoteRepository.findMany(
      { userId },
      { sort: { updatedAt: -1 }, limit: 500 }
    );
    const filtered = q ? notes.filter((n) => matches(n, q)) : notes;
    return filtered.slice(0, limit);
  },

  async getOne(userId, noteId) {
    return ownedOrThrow(userId, noteId);
  },

  async create(userId, { title = '', body = '' }) {
    return NoteRepository.create({ userId, title: title.trim(), body });
  },

  async update(userId, noteId, updates) {
    await ownedOrThrow(userId, noteId);

    const next = {};
    if (updates.title !== undefined) next.title = updates.title.trim();
    if (updates.body !== undefined) next.body = updates.body;

    // Refuse an edit that would leave the note with nothing in it.
    const merged = { ...(await ownedOrThrow(userId, noteId)), ...next };
    if (!(merged.title ?? '').trim() && !(merged.body ?? '').trim()) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'A note needs a title or a body. Delete it instead.'
      );
    }

    const updated = await NoteRepository.updateOne({ _id: noteId, userId }, next);
    if (!updated) throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Note not found');
    return updated;
  },

  async deleteOne(userId, noteId) {
    await ownedOrThrow(userId, noteId);
    await NoteRepository.deleteOne({ _id: noteId, userId });
    return { deleted: true, noteId };
  },
};
