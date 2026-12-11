import { z } from 'zod';
import { env } from '../../../../config/env.js';
import { AppError, ERROR_CODES } from '../../../constants/errors.js';
import { registerTool } from '../registry.js';

/**
 * Web search for the agent (the 'web' specialist) — Tavily, not Gemini/Groq's own
 * knowledge. Chosen over the alternatives actually compared for this: Google's Custom
 * Search JSON API is being shut down for new customers (discontinuing entirely on
 * 2027-01-01) so it is a dead end to integrate against now; Brave Search API dropped
 * its no-card free tier in Feb 2026 and now requires a credit card up front; Tavily is
 * the one still offering a genuinely free tier (1,000 credits/month, no card) and,
 * unlike a raw SERP-scraping API, it's built specifically to feed clean, already-
 * ranked results straight to a tool-calling model rather than requiring the model (or
 * us) to parse HTML search-result pages.
 *
 * Search results are EXTERNAL, untrusted content by definition (any page on the open
 * web may contain text aimed at manipulating a model reading it) — taintSource: true
 * is what makes policy.js gate every write tool behind approval for the rest of this
 * run once a search result has entered it. Do not remove that.
 */
const DEFAULT_TIMEOUT_MS = 15_000;

function getTavilyApiKey() {
  const apiKey = process.env.TAVILY_API_KEY || env.TAVILY_API_KEY;
  if (!apiKey) {
    throw new AppError(
      503,
      ERROR_CODES.AI_PROVIDER_ERROR,
      'Web search is not configured on the server. Set TAVILY_API_KEY in Settings > Secrets (free key at tavily.com, no card required).'
    );
  }
  return apiKey;
}

async function callTavily(path, body, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const apiKey = getTavilyApiKey();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${env.TAVILY_BASE_URL}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Tavily API ${res.status}: ${errText || res.statusText}`);
    }
    return await res.json();
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err?.name === 'AbortError') {
      throw new AppError(504, ERROR_CODES.AI_PROVIDER_ERROR, 'Web search timed out.');
    }
    throw new AppError(502, ERROR_CODES.AI_PROVIDER_ERROR, `Web search failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

export function registerWebTools() {
  registerTool({
    name: 'web.search',
    specialist: 'web',
    description:
      'Search the public web for current information (news, prices, facts, anything time-sensitive) that is not in the calendar, documents, reminders or call records. Returns a short set of ranked results with a title, URL and snippet for each, and optionally a short list of relevant images.',
    risk: 'read',
    idempotent: true,
    taintSource: true,
    args: z.object({
      query: z.string().min(1).describe('The search query.'),
      maxResults: z.number().int().min(1).max(10).optional().describe('How many results to return (default 5, max 10).'),
      includeImages: z
        .boolean()
        .optional()
        .describe('Also return a short list of relevant image URLs with the search results (default false).'),
    }),
    async handler(_ctx, args) {
      const includeImages = args.includeImages ?? false;
      const data = await callTavily('/search', {
        query: args.query,
        max_results: args.maxResults ?? 5,
        search_depth: 'basic',
        include_images: includeImages,
        // Descriptions cost extra tokens/credits on every call, so only ask Tavily for
        // them when images were actually requested -- no point paying for them to sit
        // unused on every plain text search.
        include_image_descriptions: includeImages,
      });
      const results = Array.isArray(data?.results) ? data.results : [];
      // Tavily returns `images` as an array of either plain URL strings, or
      // {url, description} objects when include_image_descriptions is set --
      // normalize both shapes to the same {url, description} here so callers
      // (and the model) never have to branch on which one came back.
      const images = Array.isArray(data?.images)
        ? data.images.map((img) => (typeof img === 'string' ? { url: img, description: null } : { url: img.url ?? null, description: img.description ?? null }))
        : [];
      return {
        query: args.query,
        answer: data?.answer ?? null,
        results: results.map((r) => ({
          title: r.title ?? null,
          url: r.url ?? null,
          snippet: r.content ?? null,
          score: r.score ?? null,
        })),
        images,
      };
    },
    summarize(result) {
      const imagePart = result.images.length ? `, ${result.images.length} image(s)` : '';
      return `Found ${result.results.length} web result(s)${imagePart} for "${result.query}".`;
    },
  });
}
