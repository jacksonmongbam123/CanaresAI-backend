import { z } from 'zod';
import { registerTool } from '../registry.js';
import { documentsService } from '../../../modules/documents/services/documents.service.js';
import { answerFromChunks, retrieveChunks } from '../../../modules/document-chat/services/documentChat.service.js';

export function registerDocumentsTools() {
  registerTool({
    name: 'documents.list',
    specialist: 'documents',
    description: "List the user's uploaded documents (name, status, summary when available).",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const docs = await documentsService.listDocuments(ctx.userId);
      return docs.map((d) => ({
        id: String(d._id),
        name: d.name,
        status: d.status,
        summary: d.summary,
        classification: d.classification,
      }));
    },
    summarize(result) {
      return `Found ${result.length} document(s).`;
    },
  });

  registerTool({
    name: 'documents.get_info',
    specialist: 'documents',
    description:
      "Retrieve metadata and status for one of the user's documents by id — name, processing status, page count, and whether analysis has completed. " +
      "A status of 'completed' means its text WAS already extracted and indexed, even if pageCount came from this tool alone and no summary exists yet " +
      '(a summary can fail independently — see documents.summarize). This tool never returns the document\'s actual content. To find, quote, or answer ' +
      "anything about what's inside a document (a section, a clause, a figure, any specific wording), call documents.search or documents.ask on it — " +
      "do not conclude from this tool alone that nothing was extracted, and never confuse this with ocr.* (a separate feature for images uploaded through OCR, not for documents in this library).",
    risk: 'read',
    idempotent: true,
    args: z.object({ documentId: z.string().min(1) }),
    async handler(ctx, args) {
      const { document, pages, analysis } = await documentsService.getDocument(ctx.userId, args.documentId);
      return {
        id: String(document._id),
        name: document.name,
        status: document.status,
        mimeType: document.mimeType,
        pageCount: pages.length,
        classification: document.classification,
        hasAnalysis: Boolean(analysis),
      };
    },
    summarize(result) {
      return `"${result.name}": status ${result.status}, ${result.pageCount} page(s).`;
    },
  });

  registerTool({
    name: 'documents.summarize',
    specialist: 'documents',
    description:
      "Get the stored auto-generated summary, key topics, entities and action items for one of the user's documents by id. " +
      "This summary is best-effort and can be missing even for a fully-extracted, fully-searchable document — 'no summary yet' is not " +
      'evidence that extraction failed. For a specific section, clause, figure or wording, use documents.search or documents.ask instead.',
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({ documentId: z.string().min(1) }),
    async handler(ctx, args) {
      const summary = await documentsService.getSummary(ctx.userId, args.documentId);
      return summary;
    },
    summarize(result) {
      return result.summary ? `Summary retrieved (status: ${result.status}).` : `No summary yet (status: ${result.status}).`;
    },
  });

  registerTool({
    name: 'documents.search',
    specialist: 'documents',
    description:
      'The tool to use whenever you need to find, quote, or check for specific content inside one or more of the user\'s documents — a section number, ' +
      'a clause, a figure, a name, any particular wording. Searches the already-extracted, indexed text and returns the best-matching excerpts with ' +
      'document name, page and a relevance score — the same retrieval document chat uses. Call this (or documents.ask) before concluding a document ' +
      "has no usable text; documents.list/get_info/summarize only report metadata, never the document's actual content.",
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({
      documentIds: z.array(z.string().min(1)).min(1).max(20).describe('Which of the user\'s own document ids to search within.'),
      query: z.string().min(1).max(500),
    }),
    async handler(ctx, args) {
      const { topChunks, docNameMap, hadCandidates } = await retrieveChunks(ctx.userId, args.documentIds, args.query, {
        requestId: ctx.requestId,
      });
      if (!hadCandidates) {
        return { matches: [], note: 'The selected documents have no indexed content yet.' };
      }
      return {
        matches: topChunks.map((item) => ({
          documentId: String(item.chunk.documentId),
          documentName: docNameMap.get(String(item.chunk.documentId)) || 'Document',
          pageNumber: item.chunk.pageNumber,
          excerpt: item.chunk.text.slice(0, 500),
          score: Number(item.score.toFixed(4)),
        })),
      };
    },
    summarize(result) {
      return result.matches.length ? `Found ${result.matches.length} relevant passage(s).` : (result.note || 'No relevant passages found.');
    },
  });

  registerTool({
    name: 'documents.ask',
    specialist: 'documents',
    description:
      'Ask a question against one or more of the user\'s documents and get a grounded answer with cited sources, using the same retrieval-augmented generation document chat uses. Does not create a visible document-chat thread.',
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({
      documentIds: z.array(z.string().min(1)).min(1).max(20),
      question: z.string().min(1).max(500),
    }),
    async handler(ctx, args) {
      const { topChunks, docNameMap, hadCandidates } = await retrieveChunks(ctx.userId, args.documentIds, args.question, {
        requestId: ctx.requestId,
      });
      if (!hadCandidates) {
        return { answer: 'No indexed content is available yet for the selected documents.', sources: [] };
      }
      if (topChunks.length === 0) {
        return { answer: 'I could not find relevant passages in the selected documents to answer that question reliably.', sources: [] };
      }
      return answerFromChunks(ctx.userId, args.question, topChunks, docNameMap, { requestId: ctx.requestId });
    },
    summarize(result) {
      return result.answer.length > 140 ? `${result.answer.slice(0, 140)}…` : result.answer;
    },
  });
}
