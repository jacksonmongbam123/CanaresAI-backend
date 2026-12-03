import { CollectionRepository } from '../../utils/store.js';
import {
  DocumentAnalysisModel,
  DocumentChunkModel,
  DocumentModel,
  DocumentPageModel,
} from './models/document.model.js';

export const DocumentRepository = new CollectionRepository('documents', DocumentModel);
export const DocumentPageRepository = new CollectionRepository('documentPages', DocumentPageModel);
export const DocumentChunkRepository = new CollectionRepository('documentChunks', DocumentChunkModel);
export const DocumentAnalysisRepository = new CollectionRepository('documentAnalysis', DocumentAnalysisModel);
