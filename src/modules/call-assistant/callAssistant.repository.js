import { CollectionRepository } from '../../utils/store.js';
import { CallKnowledgeBaseModel, CallSettingsModel } from './models/callAssistant.model.js';

export const CallSettingsRepository = new CollectionRepository('callSettings', CallSettingsModel);
export const CallKnowledgeBaseRepository = new CollectionRepository(
  'callKnowledgeBases',
  CallKnowledgeBaseModel
);
