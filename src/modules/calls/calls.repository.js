import { CollectionRepository } from '../../utils/store.js';
import {
  CallContactModel,
  CallEventModel,
  CallModel,
  CallSummaryModel,
  CallTranscriptModel,
} from './models/calls.model.js';

export const CallRepository = new CollectionRepository('calls', CallModel);
export const CallContactRepository = new CollectionRepository('callContacts', CallContactModel);
export const CallEventRepository = new CollectionRepository('callEvents', CallEventModel);
export const CallTranscriptRepository = new CollectionRepository('callTranscripts', CallTranscriptModel);
export const CallSummaryRepository = new CollectionRepository('callSummaries', CallSummaryModel);
