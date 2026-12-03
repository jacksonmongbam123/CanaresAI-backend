import { CollectionRepository } from '../../utils/store.js';
import { UserSettingsModel } from './models/userSettings.model.js';

export const UserSettingsRepository = new CollectionRepository('userSettings', UserSettingsModel);
