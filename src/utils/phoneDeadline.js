/**
 * Twilio drops a call ("an application error has occurred") when a webhook takes
 * 15 seconds. A model turn on a live call therefore gets less than that; past it,
 * the caller is asked to repeat and the call carries on.
 */
export const phoneDeadline = { modelMs: 9000 };

export const HOLD_LINE = 'Sorry, one moment. Could you say that again?';

export const HOLD_LINE_HI = 'माफ़ कीजिए, एक पल। क्या आप दोबारा बोलेंगे?';

export class SlowReplyError extends Error {
  constructor() {
    super('The model did not reply in time for a phone call');
    this.name = 'SlowReplyError';
  }
}

export async function withinPhoneDeadline(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new SlowReplyError()), phoneDeadline.modelMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** True when the assistant's last line was already the hold line, i.e. two slow turns running. */
export function alreadyHeld(turns) {
  const last = [...(turns ?? [])].reverse().find((t) => t.speaker === 'assistant')?.text;
  return last === HOLD_LINE || last === HOLD_LINE_HI;
}
