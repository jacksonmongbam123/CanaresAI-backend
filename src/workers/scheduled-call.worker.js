import { callsService } from '../modules/calls/services/calls.service.js';

/** Dials a call the user asked for "in N minutes" once that time arrives. */
export async function processScheduledCallJob({ userId, phoneNumber, message }) {
  await callsService.placeOutboundCall(userId, { phoneNumber, message });
}
