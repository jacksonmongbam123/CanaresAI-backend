import { AgentMessageRepository } from '../../modules/agent/agent.repository.js';
import { getFunctionDeclarations } from './registry.js';
import { currentDateTimePrompt, SYSTEM_RULES, specialistRoutingPrompt } from './prompts.js';

const SHORT_TERM_WINDOW = 20;

/**
 * Builds the `contents` array for the first model turn of a run: the user's
 * short-term message window (the model-facing memory the report calls for —
 * long-term memory extraction is deferred past this phase) plus the new goal.
 * Tool-call/response turns are appended by the orchestrator as the loop runs;
 * this only builds the starting point.
 */
export async function buildInitialContents(thread, goal) {
  const recent = await AgentMessageRepository.findMany(
    { threadId: String(thread._id) },
    { sort: { createdAt: -1 }, limit: SHORT_TERM_WINDOW }
  );
  const ordered = recent.slice().reverse();

  const contents = [];
  if (thread.summary) {
    contents.push({ role: 'user', parts: [{ text: `(Earlier conversation summary: ${thread.summary})` }] });
  }
  for (const msg of ordered) {
    contents.push({ role: msg.role === 'assistant' ? 'model' : 'user', parts: [{ text: msg.content }] });
  }
  contents.push({ role: 'user', parts: [{ text: goal }] });
  return contents;
}

/** `plan` is the run's own plan (Task 5: may carry a per-step specialist tag) — purely
 *  advisory, see prompts.js. Omitting it keeps the original single-agent behavior.
 *  `timezone` is the run's user's own timezone (User.timezone) — computed fresh by the
 *  caller per turn and passed in here rather than looked up inside this function, so
 *  this stays a pure, easily-tested string builder; see currentDateTimePrompt(). */
export function buildSystemInstruction({ plan, timezone } = {}) {
  const parts = [{ text: SYSTEM_RULES }, { text: currentDateTimePrompt(timezone) }];
  const routing = specialistRoutingPrompt(plan);
  if (routing) parts.push({ text: routing });
  return { parts };
}

export function getToolDeclarations() {
  return getFunctionDeclarations();
}
