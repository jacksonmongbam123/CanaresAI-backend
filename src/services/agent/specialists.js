/**
 * Multi-agent coordination (Task 5). The Main Orchestrator (orchestrator.js) is still
 * the only component that talks to the model turn-by-turn and the only place a
 * write/sensitive tool is ever actually executed outside a bounded, read-only inner
 * loop — see delegate.tools.js for exactly where the line is drawn and why. This file
 * is the catalogue: what a "specialist" is, which tools it owns, and which of those
 * are safe for its own inner loop to run directly versus merely propose.
 *
 * Deliberately not here: a second AI client, a second model, or a copy of any
 * calendar/documents/reminders/calls/notify service. Every specialist is just a named
 * subset of the SAME tool registry, executed by the SAME aiGateway the single-agent
 * engine already used — see AGENT.md "Multi-agent coordination" for the reasoning.
 */
import { listTools, SPECIALIST_IDS } from './registry.js';

export const SPECIALISTS = {
  calendar: {
    id: 'calendar',
    label: 'Calendar',
    description: "Checks the user's availability and manages their calendar events.",
  },
  documents: {
    id: 'documents',
    label: 'Documents',
    description:
      "Searches and reads the user's uploaded documents and notes, and separately the user's OCR jobs (a distinct feature for images uploaded through " +
      'OCR specifically) — and answers questions grounded in whichever of those the request is actually about.',
  },
  reminders: {
    id: 'reminders',
    label: 'Reminders',
    description: "Creates, updates, completes and removes the user's reminders, tasks and daily planner entries.",
  },
  communication: {
    id: 'communication',
    label: 'Communication',
    description:
      "Reads the user's call summaries, transcripts and caller intent, can notify the user of something themselves, and handles Circle: " +
      'friends, friend requests, groups, and reminders, calls, events or tasks for them.',
  },
  web: {
    id: 'web',
    label: 'Web',
    description:
      'Searches the public web for current information not already in the calendar, documents, reminders or call records — news, prices, facts about the outside world, anything time-sensitive.',
  },
};

export function isKnownSpecialist(id) {
  return Object.prototype.hasOwnProperty.call(SPECIALISTS, id);
}

/** Every tool a specialist owns, split by whether its own inner loop may call it
 *  directly (read) or may only propose it for the orchestrator to actually run
 *  (write/sensitive) — see delegate.tools.js. */
function toolsFor(specialistId) {
  return listTools().filter((t) => t.specialist === specialistId);
}

export function readToolNamesFor(specialistId) {
  return toolsFor(specialistId)
    .filter((t) => t.risk === 'read')
    .map((t) => t.name);
}

export function writableToolNamesFor(specialistId) {
  return toolsFor(specialistId)
    .filter((t) => t.risk !== 'read')
    .map((t) => t.name);
}

export function listSpecialists() {
  return SPECIALIST_IDS.map((id) => ({
    ...SPECIALISTS[id],
    tools: toolsFor(id).map((t) => t.name),
  }));
}

export function specialistForTool(toolName) {
  return listTools().find((t) => t.name === toolName)?.specialist ?? null;
}
