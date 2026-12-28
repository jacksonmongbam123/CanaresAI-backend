/**
 * Deterministic policy gate (report section 4.5). This is plain code, not a
 * model instruction: the model never decides what this gate lets through.
 *
 * The user does not want approval buttons: what they ask for runs at once.
 * Two things are still held back, without a button: the model is told the step
 * was not done and asks the user in the chat, whose reply starts a new run.
 *   - a sensitive step after outside content (web results, a document) entered
 *     the run, unless it is a single call or message to the user's own choice of
 *     recipient (recipient.js). Text on a web page must not be able to send.
 *   - a runaway run: more than DEFAULT_WRITE_CAP_PER_RUN changes in one go.
 * `approval` is only for runs started with autonomy 'ask_all'. Setting
 * AGENT_APPROVALS=on brings the approval buttons back.
 */

export const DEFAULT_WRITE_CAP_PER_RUN = 20;

const run = { approval: false, blocked: false, reason: null };
const hold = (reason) => ({ approval: false, blocked: true, reason });

const ask = (reason) => ({ approval: true, blocked: false, reason });

function withApprovals({ risk, autonomy, tainted, writeCountThisRun, writeCap, direct, knownRecipient }) {
  if (risk === 'sensitive' && direct && (!tainted || knownRecipient) && autonomy !== 'ask_all' && writeCountThisRun < writeCap) return run;
  if (risk === 'sensitive') return ask('Sensitive actions always require approval.');
  if (risk === 'read') return run;
  if (tainted) return ask('Untrusted content has entered this run; writes now require approval.');
  if (autonomy === 'ask_all') return ask('The user asked to approve every write for this run.');
  if (writeCountThisRun >= writeCap) return ask(`More than ${writeCap} writes in this run requires approval.`);
  return run;
}

export function requiresApproval({ risk, autonomy, tainted, writeCountThisRun, writeCap = DEFAULT_WRITE_CAP_PER_RUN, direct = false, knownRecipient = false }) {
  if (process.env.AGENT_APPROVALS === 'on') {
    return withApprovals({ risk, autonomy, tainted, writeCountThisRun, writeCap, direct, knownRecipient });
  }
  if (risk === 'read') return run;
  if (autonomy === 'ask_all') {
    return ask('The user asked to approve every write for this run.');
  }
  if (writeCountThisRun >= writeCap) {
    return hold(`Not done: ${writeCap} changes were already made in this request. Tell the user what is left and ask them to say "continue".`);
  }
  if (risk === 'sensitive' && tainted && !(direct && knownRecipient)) {
    return hold('Not done yet: this request read outside content. Tell the user exactly what you will do, with names, numbers and the message, and ask them to reply yes.');
  }
  return run;
}

/** Escalates a run's effective risk tier for policy purposes once untrusted content
 *  (a taint-source tool result) has entered it. Does not change the tool's own
 *  declared risk tier in the registry or logs — only what the policy gate sees next. */
export function nextTaintState(currentlyTainted, toolWasTaintSource) {
  return currentlyTainted || Boolean(toolWasTaintSource);
}
