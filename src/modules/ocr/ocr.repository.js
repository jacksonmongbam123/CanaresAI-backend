import { CollectionRepository } from '../../utils/store.js';
import { OcrJobModel, OcrResultModel } from './models/ocr.model.js';

export const OcrJobRepository = new CollectionRepository('ocrJobs', OcrJobModel);
export const OcrResultRepository = new CollectionRepository('ocrResults', OcrResultModel);
