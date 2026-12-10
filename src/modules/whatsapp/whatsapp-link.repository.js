import { CollectionRepository } from '../../utils/store.js';
import { WhatsappLinkModel } from './models/whatsapp-link.model.js';

export const WhatsappLinkRepository = new CollectionRepository('whatsappLinks', WhatsappLinkModel);
