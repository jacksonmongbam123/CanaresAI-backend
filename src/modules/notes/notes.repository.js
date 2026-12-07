import { CollectionRepository } from '../../utils/store.js';
import { NoteModel } from './models/notes.model.js';

export const NoteRepository = new CollectionRepository('notes', NoteModel);
