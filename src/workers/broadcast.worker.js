import { broadcastsService } from '../modules/broadcasts/broadcasts.service.js';

export async function processBroadcastJob({ broadcastId }) {
  await broadcastsService.deliver(broadcastId);
}
