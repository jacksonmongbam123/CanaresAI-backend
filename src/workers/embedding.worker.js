import {
  DocumentChunkRepository,
  DocumentPageRepository,
} from '../modules/documents/documents.repository.js';
import { aiGateway } from '../services/ai/ai.gateway.js';
import { logger } from '../utils/logger.js';

function chunkTextSemantically(text, maxChunkSize = 680, overlap = 80) {
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buffer = '';

  for (const para of paragraphs) {
    if ((buffer + '\n\n' + para).trim().length <= maxChunkSize) {
      buffer = buffer ? `${buffer}\n\n${para}` : para;
    } else {
      if (buffer) chunks.push(buffer);
      if (para.length <= maxChunkSize) {
        buffer = para;
      } else {
        for (let i = 0; i < para.length; i += maxChunkSize - overlap) {
          chunks.push(para.slice(i, i + maxChunkSize));
        }
        buffer = '';
      }
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks.length ? chunks : [text.slice(0, maxChunkSize)];
}

export async function processEmbeddingJob(data) {
  const documentId = String(data.documentId || '');
  const userId = String(data.userId || '');
  const requestId = data.requestId ? String(data.requestId) : undefined;
  if (!documentId || !userId) return;

  const pages = await DocumentPageRepository.findMany(
    { documentId, userId },
    { sort: { pageNumber: 1 } }
  );
  if (pages.length === 0) return;

  await DocumentChunkRepository.deleteMany({ documentId, userId });

  const preparedChunks = [];
  let globalIndex = 0;

  for (const page of pages) {
    const pieces = chunkTextSemantically(page.text);
    for (const piece of pieces) {
      if (piece.trim().length === 0) continue;
      preparedChunks.push({
        pageNumber: page.pageNumber,
        chunkIndex: globalIndex++,
        text: piece,
      });
    }
  }

  // Batch embed in slices of 16
  const BATCH_SIZE = 16;
  for (let i = 0; i < preparedChunks.length; i += BATCH_SIZE) {
    const batch = preparedChunks.slice(i, i + BATCH_SIZE);
    let vectors = [];
    try {
      const embRes = await aiGateway.createEmbedding(
        batch.map((c) => c.text),
        { userId, requestId, operation: 'worker.embedChunks' }
      );
      vectors = embRes.output;
    } catch (err) {
      logger.warn('Embedding batch fallback to lexical-only chunks', {
        documentId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    for (let j = 0; j < batch.length; j++) {
      await DocumentChunkRepository.create({
        userId,
        documentId,
        pageNumber: batch[j].pageNumber,
        chunkIndex: batch[j].chunkIndex,
        text: batch[j].text,
        embedding: vectors[j] ?? [],
      });
    }
  }

  logger.info('Embedding worker completed', { documentId, chunkCount: preparedChunks.length });
}
