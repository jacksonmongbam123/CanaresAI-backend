import { CollectionRepository } from '../../utils/store.js';
import { DocumentChatModel, DocumentMessageModel } from './models/documentChat.model.js';

export const DocumentChatRepository = new CollectionRepository('documentChats', DocumentChatModel);
export const DocumentMessageRepository = new CollectionRepository('documentMessages', DocumentMessageModel);
