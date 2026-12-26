import { Type } from '@google/genai';
import { z } from 'zod';
import { AppError, ERROR_CODES } from '../../constants/errors.js';

/**
 * Tool registry contract (technical report section 4.4): every tool is
 * registered with a name, a model-facing description, a zod args schema
 * (converted to a Gemini function declaration below), a risk tier, an
 * idempotent flag, a handler that calls an EXISTING service, an optional
 * verify post-condition, and a summarize() for the step log and the model.
 *
 * userId is never part of a tool's args schema and is never accepted as a
 * model-supplied argument — it is injected into ctx by the orchestrator from
 * the authenticated run, never from anything the model produced. register()
 * throws if a schema defines a `userId` property, so this cannot regress
 * silently as tools are added.
 */

const tools = new Map();

/**
 * The four specialist agents (Task 5: multi-agent coordination). This is the
 * single source of truth for valid ids — src/services/agent/specialists.js
 * holds the human-facing labels/descriptions and must use the same ids.
 */
export const SPECIALIST_IDS = ['calendar', 'documents', 'reminders', 'communication', 'web'];

function jsonSchemaTypeToGemini(node) {
  if (!node || typeof node !== 'object') return { type: Type.STRING };
  if (Array.isArray(node.enum) && node.enum.length) {
    return { type: Type.STRING, enum: node.enum.map(String), ...(node.description ? { description: node.description } : {}) };
  }
  switch (node.type) {
    case 'object': {
      const properties = {};
      for (const [key, value] of Object.entries(node.properties || {})) {
        properties[key] = jsonSchemaTypeToGemini(value);
      }
      return {
        type: Type.OBJECT,
        properties,
        ...(Array.isArray(node.required) && node.required.length ? { required: node.required } : {}),
      };
    }
    case 'array':
      return { type: Type.ARRAY, items: jsonSchemaTypeToGemini(node.items || { type: 'string' }) };
    case 'integer':
      return { type: Type.INTEGER, ...(node.description ? { description: node.description } : {}) };
    case 'number':
      return { type: Type.NUMBER, ...(node.description ? { description: node.description } : {}) };
    case 'boolean':
      return { type: Type.BOOLEAN, ...(node.description ? { description: node.description } : {}) };
    case 'string':
    default:
      return { type: Type.STRING, ...(node.description ? { description: node.description } : {}) };
  }
}

/** zod args schema -> Gemini function-declaration `parameters` object. */
export function zodToGeminiParameters(zodArgsSchema) {
  const jsonSchema = z.toJSONSchema(zodArgsSchema, { target: 'draft-2020-12' });
  const converted = jsonSchemaTypeToGemini(jsonSchema);
  // Gemini function parameters must be an OBJECT at the top level.
  if (converted.type !== Type.OBJECT) {
    throw new Error('Tool args schema must be a zod object()');
  }
  return converted;
}

function assertNoUserIdArg(name, zodArgsSchema) {
  const shape = zodArgsSchema?.shape;
  if (shape && Object.prototype.hasOwnProperty.call(shape, 'userId')) {
    throw new Error(`Tool "${name}": args schema must not declare "userId" — it is injected by the engine, never a model argument`);
  }
}

/**
 * @param {object} def
 * @param {string} def.name - snake_case, unique.
 * @param {string} def.description - model-facing; what the tool does and when to use it.
 * @param {import('zod').ZodObject} def.args - zod object schema for the tool's arguments.
 * @param {'read'|'write'|'sensitive'} def.risk
 * @param {boolean} [def.idempotent] - true if calling the handler twice with the same args
 *   has no additional effect (used by recovery.js to decide whether a crashed step can be
 *   safely re-run instead of asking the user).
 * @param {(ctx, args) => Promise<any>} def.handler - ctx = { userId, runId, timezone }.
 * @param {(ctx, args, result) => Promise<boolean|{ok:boolean, note?:string}>} [def.verify] -
 *   post-condition re-read through the same service. Omitted for pure reads, where the
 *   handler's own successful return already is the verification.
 * @param {(result) => string} [def.summarize] - short string for the step log and the
 *   model's next turn; must never include args verbatim, only the outcome.
 * @param {'calendar'|'documents'|'reminders'|'communication'|'web'} [def.specialist] - which
 *   specialist agent (Task 5) owns this tool. Every built-in tool declares one; it is
 *   optional in the schema only so a future one-off tool isn't forced into a bucket it
 *   doesn't fit. Used for delegation routing, per-specialist execution caps, and
 *   decision logging — never for authorization, which every tool's handler already
 *   does itself by scoping to ctx.userId.
 */
export function registerTool(def) {
  if (!def?.name || typeof def.name !== 'string') throw new Error('Tool requires a name');
  if (tools.has(def.name)) throw new Error(`Tool "${def.name}" is already registered`);
  if (!def.args || typeof def.args.safeParse !== 'function') {
    throw new Error(`Tool "${def.name}": args must be a zod schema`);
  }
  if (!['read', 'write', 'sensitive'].includes(def.risk)) {
    throw new Error(`Tool "${def.name}": risk must be read, write or sensitive`);
  }
  if (typeof def.handler !== 'function') throw new Error(`Tool "${def.name}": handler is required`);
  if (def.specialist && !SPECIALIST_IDS.includes(def.specialist)) {
    throw new Error(`Tool "${def.name}": unknown specialist "${def.specialist}" (must be one of ${SPECIALIST_IDS.join(', ')})`);
  }
  assertNoUserIdArg(def.name, def.args);

  const parameters = zodToGeminiParameters(def.args);
  tools.set(def.name, {
    name: def.name,
    description: def.description || '',
    args: def.args,
    parameters,
    risk: def.risk,
    // Sensitive, but runs without the approval card — see policy.js.
    direct: Boolean(def.direct),
    idempotent: Boolean(def.idempotent),
    // True for tools whose result can contain text written by someone other than the
    // user (document contents, OCR output, synced calendar descriptions, call
    // transcripts). Once such a tool succeeds in a run, every later write escalates to
    // sensitive regardless of its own risk tier (section 4.5/9.2 "taint escalation").
    taintSource: Boolean(def.taintSource),
    handler: def.handler,
    verify: def.verify ?? null,
    summarize: def.summarize ?? ((result) => (typeof result === 'string' ? result : 'Done.')),
    specialist: def.specialist ?? null,
  });
}

export function getTool(name) {
  return tools.get(name) ?? null;
}

export function listTools() {
  return [...tools.values()].map((t) => ({
    name: t.name,
    description: t.description,
    risk: t.risk,
    idempotent: t.idempotent,
    parameters: t.parameters,
    specialist: t.specialist,
  }));
}

export function getFunctionDeclarations() {
  return [...tools.values()].map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

/** Same as getFunctionDeclarations, restricted to a given set of tool names — used to
 *  scope a specialist's inner loop to only the tools it is permitted to call. */
export function getFunctionDeclarationsFor(names) {
  const allowed = new Set(names);
  return [...tools.values()]
    .filter((t) => allowed.has(t.name))
    .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}

export function listToolsBySpecialist(specialistId) {
  return [...tools.values()].filter((t) => t.specialist === specialistId);
}

/**
 * Validates model-supplied args against the tool's zod schema. Unknown tool
 * names and schema failures are returned as errors to the model, never
 * executed (section 4.4). Strips anything that isn't in the schema — the
 * model's raw object is never spread into a repository filter.
 */
export function validateToolCall(name, rawArgs) {
  const tool = getTool(name);
  if (!tool) {
    return { ok: false, error: `Unknown tool "${name}"` };
  }
  let parsed = tool.args.safeParse(rawArgs ?? {});
  // Some models send null for every optional argument they are not using; that means "left out".
  if (!parsed.success) {
    const given = Object.fromEntries(Object.entries(rawArgs ?? {}).filter(([, value]) => value !== null));
    parsed = tool.args.safeParse(given);
  }
  if (!parsed.success) {
    return { ok: false, error: `Invalid arguments for "${name}": ${parsed.error.issues.map((i) => i.message).join('; ')}` };
  }
  return { ok: true, tool, args: parsed.data };
}

/** Test-only: lets the test suite reset the registry between files if ever needed. */
export function _clearRegistryForTests() {
  tools.clear();
}

export function assertToolsRegistered() {
  if (tools.size === 0) {
    throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Agent tool registry is empty');
  }
}
