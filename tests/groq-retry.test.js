// A real account hit a Groq 429 whose message read "Please try again in
// 269.999999ms." — a sub-second, millisecond-formatted wait. The retry-delay parser
// only recognized a trailing "s" (seconds) unit, and "ms" itself ends in "s", so a
// naive regex misread "269.999999ms" as 269999.999 seconds (over 3 days) instead of
// ~270 milliseconds — 1000x off. This pins the fix: both units must parse correctly,
// and "ms" must never be misread as "s".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { groqRetryAfterMs } from '../src/services/ai/groq.adapter.js';

function errWithMessage(message) {
  return new Error(message);
}

describe('groqRetryAfterMs', () => {
  it('parses a millisecond-formatted wait correctly, not as 1000x seconds', () => {
    const ms = groqRetryAfterMs(errWithMessage('Rate limit reached. Please try again in 269.999999ms.'));
    assert.ok(ms !== null);
    // ceil(269.999999) + 250ms safety margin = 520, not ~270000 or ~270000000.
    assert.equal(ms, 520);
  });

  it('parses a seconds-formatted wait correctly', () => {
    const ms = groqRetryAfterMs(errWithMessage('Rate limit reached. Please try again in 8.25s.'));
    assert.equal(ms, 8250 + 250);
  });

  it('prefers the ms reading over the s reading when both could match', () => {
    // "269.999999ms" must never be read via the seconds branch.
    const ms = groqRetryAfterMs(errWithMessage('Please try again in 269.999999ms'));
    assert.ok(ms < 1000, `expected a sub-second-ish wait, got ${ms}ms`);
  });

  it('returns null when the message has no retry-after hint', () => {
    assert.equal(groqRetryAfterMs(errWithMessage('Groq API 500: internal error')), null);
    assert.equal(groqRetryAfterMs(undefined), null);
    assert.equal(groqRetryAfterMs({}), null);
  });
});
