import { CollectionRepository } from '../../utils/store.js';
import { PaymentModel, PlanModel, SubscriptionModel, UsageLogModel } from './models/subscriptions.model.js';

export const PlanRepository = new CollectionRepository('plans', PlanModel);
export const SubscriptionRepository = new CollectionRepository('subscriptions', SubscriptionModel);
export const PaymentRepository = new CollectionRepository('payments', PaymentModel);
export const UsageLogRepository = new CollectionRepository('usageLogs', UsageLogModel);
