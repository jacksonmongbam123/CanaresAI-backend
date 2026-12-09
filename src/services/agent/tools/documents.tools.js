import { z } from 'zod';
import { registerTool } from '../registry.js';
import { documentsService } from '../../../modules/documents/services/documents.service.js';
import { retrieveChunks } from '../../../modules/document-chat/services/documentChat.service.js';

export function registerDocumentsTools() {
  registerTool({
    name: 'documents.list',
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
    name: 'documents.get_summary',
    description: 'Get the stored summary and classification for one of the user\'s documents by id.',
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({ documentId: z.string().min(1) }),
    async handler(ctx, args) {
      const { document, analysis } = await documentsService.getDocument(ctx.userId, args.documentId);
      return {
        id: String(document._id),
        name: document.name,
        status: document.status,
        summary: document.summary,
        classification: document.classification,
        actionItems: analysis?.actionItems ?? [],
        topics: analysis?.topics ?? [],
      };
    },
    summarize(result) {
      return result.summary ? `Summary for "${result.name}" retrieved.` : `"${result.name}" has no summary yet (status: ${result.status}).`;
    },
  });

  registerTool({
    name: 'documents.search',
    description:
      'Search across one or more of the user\'s documents for passages relevant to a query. Returns the best-matching excerpts with document name, page and a relevance score — the same retrieval document chat uses.',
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
}
