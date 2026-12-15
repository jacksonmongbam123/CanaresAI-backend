import { CollectionRepository } from '../../utils/store.js';
import { SmsMessageModel } from './models/sms.model.js';

export const SmsMessageRepository = new CollectionRepository('smsMessages', SmsMessageModel);
