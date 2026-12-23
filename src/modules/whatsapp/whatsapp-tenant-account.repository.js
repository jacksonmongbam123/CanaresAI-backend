import { CollectionRepository } from '../../utils/store.js';
import { WhatsappTenantAccountModel } from './models/whatsapp-tenant-account.model.js';

export const WhatsappTenantAccountRepository = new CollectionRepository(
  'whatsappTenantAccounts',
  WhatsappTenantAccountModel
);
