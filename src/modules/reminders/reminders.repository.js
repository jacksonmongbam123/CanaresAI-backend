import { CollectionRepository } from '../../utils/store.js';
import { ReminderModel, ReminderOccurrenceModel } from './models/reminders.model.js';

export const ReminderRepository = new CollectionRepository('reminders', ReminderModel);
export const ReminderOccurrenceRepository = new CollectionRepository(
  'reminderOccurrences',
  ReminderOccurrenceModel
);
