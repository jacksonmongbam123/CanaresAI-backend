/**
 * Deterministic policy gate (report section 4.5). This is plain code, not a
 * model instruction — the model never decides whether a step needs approval,
 * and nothing here can be talked out of requiring approval by anything the
 * model says in its own text.
 *
 * Risk x autonomy x taint x caps:
 *   - read:      always auto-executes.
 *   - write:     auto-executes unless autonomy is 'ask_all', the run is
 *                tainted, or the per-run write cap has been reached.
 *   - sensitive: requires approval. The one exception is a tool marked `direct`
 *                (a single call or message the user asks for): it runs at once,
 *                unless autonomy is 'ask_all' or the cap is hit. In a tainted run it
 *                still runs if the recipient is the user's own choice (recipient.js).
 */

export const DEFAULT_WRITE_CAP_PER_RUN = 5;

export function requiresApproval({ risk, autonomy, tainted, writeCountThisRun, writeCap = DEFAULT_WRITE_CAP_PER_RUN, direct = false, knownRecipient = false }) {
  if (risk === 'sensitive' && direct && (!tainted || knownRecipient) && autonomy !== 'ask_all' && writeCountThisRun < writeCap) {
    return { approval: false, reason: null };
  }
  if (risk === 'sensitive') {
    return { approval: true, reason: 'Sensitive actions always require approval.' };
  }
  if (risk === 'read') {
    return { approval: false, reason: null };
  }
  // risk === 'write'
  if (tainted) {
    return { approval: true, reason: 'Untrusted content has entered this run; writes now require approval.' };
  }
  if (autonomy === 'ask_all') {
    return { approval: true, reason: 'The user asked to approve every write for this run.' };
  }
  if (writeCountThisRun >= writeCap) {
    return { approval: true, reason: `More than ${writeCap} writes in this run requires approval.` };
  }
  return { approval: false, reason: null };
}

/** Escalates a run's effective risk tier for policy purposes once untrusted content
 *  (a taint-source tool result) has entered it. Does not change the tool's own
 *  declared risk tier in the registry or logs — only what the policy gate sees next. */
export function nextTaintState(currentlyTainted, toolWasTaintSource) {
  return currentlyTainted || Boolean(toolWasTaintSource);
}
