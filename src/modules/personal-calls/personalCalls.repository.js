import { CollectionRepository } from '../../utils/store.js';
import { PersonalCallDeviceModel, PersonalCallEventModel } from './models/personalCalls.model.js';

export const PersonalCallDeviceRepository = new CollectionRepository('personalCallDevices', PersonalCallDeviceModel);
export const PersonalCallEventRepository = new CollectionRepository('personalCallEvents', PersonalCallEventModel);
