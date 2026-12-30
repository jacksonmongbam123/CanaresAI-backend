/**
 * Three verification layers (report section 4.7):
 *  1. Argument validation before execution — done by registry.validateToolCall.
 *  2. Per-tool post-conditions — the tool's own verify(ctx, args, result), invoked by
 *     the orchestrator right after a write/sensitive step succeeds. normalizeVerifyResult
 *     below just gives the orchestrator one consistent shape to act on.
 *  3. A grounded final answer — checked here. The model is instructed (prompts.js) to
 *     only claim an action succeeded if it actually did; this layer is the deterministic
 *     backstop for that instruction, not a replacement for it. It is a keyword heuristic,
 *     not full semantic verification — documented as such in AGENT.md.
 */

export async function normalizeVerifyResult(tool, ctx, args, result) {
  if (!tool.verify) return { ok: true, note: null };
  try {
    const verdict = await tool.verify(ctx, args, result);
    if (typeof verdict === 'boolean') return { ok: verdict, note: null };
    return { ok: Boolean(verdict?.ok), note: verdict?.note ?? null };
  } catch (err) {
    return { ok: false, note: err instanceof Error ? err.message : String(err) };
  }
}

const ACTION_CLAIM_PATTERNS = [
  { re: /\b(i|i've|i have)\s+(created|added|scheduled|booked)\b/i, kind: 'create' },
  { re: /\b(i|i've|i have)\s+(deleted|removed|cancelled|canceled)\b/i, kind: 'delete' },
  { re: /\b(i|i've|i have)\s+(updated|changed|rescheduled|moved)\b/i, kind: 'update' },
  { re: /\b(i|i've|i have)\s+(sent|notified|emailed)\b/i, kind: 'send' },
];

/**
 * Returns a list of action kinds the final answer text claims to have performed.
 * Used to check those claims against what the run's own steps actually did.
 */
export function detectActionClaims(finalText) {
  const text = String(finalText || '');
  return ACTION_CLAIM_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.kind);
}

const TOOL_TO_CLAIM_KIND = {
  'calendar.create': 'create',
  'reminders.create': 'create',
  'notes.create': 'create',
  'calendar.delete': 'delete',
  'reminders.delete': 'delete',
  'calendar.update': 'update',
  // Task 5: every specialist's write/sensitive tools, so a run spanning several
  // specialists is grounded against ALL of their contributions, not just calendar's.
  'reminders.update': 'update',
  'reminders.complete': 'update',
  'ocr.extract': 'update',
  'notify.send_to_self': 'send',
  'circle.send': ['create', 'send'],
  'contacts.send': ['create', 'send'],
  'contacts.send_bulk': ['create', 'send'],
  'contacts.cancel_send': ['delete', 'update'],
  'circle.add_friend': ['send', 'create'],
  'circle.respond_request': ['update', 'create'],
  'circle.create_group': 'create',
  'circle.update_group': ['update', 'create', 'delete'],
  'circle.delete_group': 'delete',
  'circle.remove_friend': 'delete',
  'tasks.create': 'create',
  'tasks.update': 'update',
  'tasks.complete': 'update',
  'tasks.delete': 'delete',
  'notes.delete': 'delete',
  'calls.delete': 'delete',
  'calls.place_call': ['create', 'send'],
  'sms.send': 'send',
  'whatsapp.send_message': 'send',
  'contacts.create': 'create',
  'appointments.request': ['create', 'send'],
};

/**
 * Grounds the final answer against the run's own completed steps. If the answer
 * claims to have done something no successful+verified step actually did, this
 * fails — the caller (orchestrator) marks the run failed_verification rather
 * than returning an unverified claim as a success.
 */
export function checkFinalAnswerGrounded(finalText, completedSteps) {
  const claims = detectActionClaims(finalText);
  if (claims.length === 0) return { ok: true };

  const achievedKinds = new Set(
    completedSteps
      .filter((s) => s.type === 'tool_call' && s.status === 'succeeded')
      .flatMap((s) => TOOL_TO_CLAIM_KIND[s.toolName] ?? [])
      .filter(Boolean)
  );

  const unsupported = claims.filter((kind) => !achievedKinds.has(kind));
  if (unsupported.length > 0) {
    return { ok: false, note: `Final answer claims "${unsupported.join(', ')}" action(s) with no matching successful step this run.` };
  }
  return { ok: true };
}
