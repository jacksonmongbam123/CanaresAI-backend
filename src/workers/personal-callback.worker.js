import { personalCallsService } from '../modules/personal-calls/services/personalCalls.service.js';

/**
 * Fires when the wait after a declined/unanswered call on the user's own SIM
 * is over (two minutes by default for an unanswered one). The service does
 * the work — and re-checks everything first — see
 * personalCalls.service.js#processCallbackJob.
 */
export async function processPersonalCallbackJob(data) {
  await personalCallsService.processCallbackJob(data);
}
