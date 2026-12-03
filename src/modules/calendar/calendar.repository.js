import { CollectionRepository } from '../../utils/store.js';
import {
  CalendarConnectionModel,
  CalendarEventModel,
  CalendarSyncLogModel,
} from './models/calendar.model.js';

export const CalendarConnectionRepository = new CollectionRepository(
  'calendarConnections',
  CalendarConnectionModel
);
export const CalendarEventRepository = new CollectionRepository(
  'calendarEvents',
  CalendarEventModel
);
export const CalendarSyncLogRepository = new CollectionRepository(
  'calendarSyncLogs',
  CalendarSyncLogModel
);
