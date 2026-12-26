import { Type } from '@google/genai';
import { aiGateway } from '../ai/ai.gateway.js';
import { logger } from '../../utils/logger.js';
import { SPECIALIST_IDS } from './registry.js';

const planSchema = {
  type: Type.OBJECT,
  properties: {
    multiStep: { type: Type.BOOLEAN, description: 'True if this request plausibly needs more than one tool call.' },
    steps: {
      type: Type.ARRAY,
      description: 'Ordered, short plan. Empty for a single-step or purely conversational request.',
      items: {
        type: Type.OBJECT,
        properties: {
          description: { type: Type.STRING, description: 'What this step accomplishes, in a few words.' },
          riskHint: { type: Type.STRING, enum: ['read', 'write', 'sensitive'], description: 'Best guess at this step\'s risk tier.' },
          specialist: {
            type: Type.STRING,
            // Sourced from the registry (registry.js), not hardcoded, after a hardcoded
            // copy of this same list elsewhere (agent.model.js's specialistId enum)
            // caused "AgentStep validation failed: specialistId: `web` is not a valid
            // enum value" the moment the 'web' specialist's first real run tried to
            // record a step against it -- two independent copies of one list silently
            // drifted the moment a new specialist was added. One list, everywhere.
            enum: SPECIALIST_IDS,
            description:
              'Which specialist agent owns this step: Calendar (availability/events), Documents (documents/notes/OCR), ' +
              'Reminders, Communication (calls, notifying the user), or Web (public web search). Omit if no specialist clearly applies.',
          },
        },
        required: ['description'],
      },
    },
  },
  required: ['multiStep', 'steps'],
};

export function needsPlan(goal) {
  const text = String(goal || '');
  return text.length > 160 || /\b(then|after that|afterwards|first|research|compare|plan)\b/i.test(text);
}

/**
 * Cheap, conditional planning call (report section 4.3 item 3). A failure
 * here must never block the run — the orchestrator loop works fine without
 * a plan, which just stops being shown to the user as structure. This is
 * the same fail-open approach already used elsewhere in this codebase for
 * non-critical structured calls.
 */
export async function planGoal(goal, { userId, requestId, runId, earlier } = {}) {
  // A plan is only a hint. For an everyday one-line request it costs a whole extra
  // model call, in time and in quota, before anything starts.
  if (!needsPlan(goal)) return { multiStep: false, steps: [] };
  try {
    const res = await aiGateway.generateStructuredOutput(
      planSchema,
      (earlier ? 'Earlier in this conversation:\n' + earlier + '\nPlan for the task being discussed.\n' : '') +
      `User request: "${goal}"\n\nDecide whether this plausibly needs multiple tool calls, and if so, sketch a short ordered plan.`,
      { userId, requestId, operation: 'agent.plan', thinkingLevel: 'LOW' }
    );
    return res.output;
  } catch (err) {
    logger.warn('Agent planning call failed; continuing without a structured plan', {
      runId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { multiStep: false, steps: [] };
  }
}
