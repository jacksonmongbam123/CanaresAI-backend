import { CollectionRepository } from '../../utils/store.js';
import { WhatsappConversationModel, WhatsappMessageModel } from './models/whatsapp.model.js';

export const WhatsappConversationRepository = new CollectionRepository(
  'whatsappConversations',
  WhatsappConversationModel
);
export const WhatsappMessageRepository = new CollectionRepository(
  'whatsappMessages',
  WhatsappMessageModel
);
