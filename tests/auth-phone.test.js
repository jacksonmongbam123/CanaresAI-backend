// End-to-end tests for phone-OTP sign-in/sign-up (POST /auth/phone/start,
// /auth/phone/verify). The test harness configures Twilio creds but no
// Verify Service SID, so HAS_TWILIO_VERIFY is false here — exactly the
// state the real Render deployment is in today — which exercises the
// dev-mode fallback: a locally generated code written to the server log
// instead of sent through Twilio. Run with `npm test`.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
let logger;

before(async () => {
  h = await startHarness();
  ({ logger } = await import('../src/utils/logger.js'));
});

after(async () => {
  await h.stop();
});

/** Calls fn, capturing the code logged by the dev-mode OTP fallback
 *  (logger.warn is overridden directly, bypassing LOG_LEVEL=silent). */
async function captureDevOtp(fn) {
  const original = logger.warn;
  let captured = null;
  logger.warn = (message, meta) => {
    const match = /code for .+ is (\d{6})/.exec(message);
    if (match) captured = match[1];
    return original(message, meta);
  };
  try {
    await fn();
  } finally {
    logger.warn = original;
  }
  assert.ok(captured, 'dev-mode OTP code was logged');
  return captured;
}

describe('phone OTP sign-in/sign-up', () => {
  it('signs up a new user on first verified code, logging the code since Verify is not configured', async () => {
    const phoneNumber = '+919800011122';
    let startRes;
    const code = await captureDevOtp(async () => {
      startRes = await h.api('POST', '/auth/phone/start', { body: { phoneNumber } });
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.data.devMode, true);
    assert.equal(startRes.data.status, 'pending');

    const wrong = await h.api('POST', '/auth/phone/verify', { body: { phoneNumber, code: '000000' } });
    assert.equal(wrong.status, 400);

    const verified = await h.api('POST', '/auth/phone/verify', {
      body: { phoneNumber, code, name: 'Ramji Pandey' },
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.error));
    assert.equal(verified.data.isNewUser, true);
    assert.equal(verified.data.user.phoneNumber, phoneNumber);
    assert.equal(verified.data.user.phoneVerified, true);
    assert.equal(verified.data.user.name, 'Ramji Pandey');
    assert.ok(verified.data.accessToken);
    assert.ok(verified.data.refreshToken);

    // A used code cannot be replayed.
    const replay = await h.api('POST', '/auth/phone/verify', { body: { phoneNumber, code } });
    assert.equal(replay.status, 400);

    const me = await h.api('GET', '/users/profile', { token: verified.data.accessToken });
    assert.equal(me.status, 200);
    assert.equal(me.data.phoneNumber, phoneNumber);

    const userId = verified.data.user.id;

    // A second round for the same number logs in the existing account rather
    // than creating another one.
    const secondCode = await captureDevOtp(async () => {
      await h.api('POST', '/auth/phone/start', { body: { phoneNumber } });
    });
    const secondVerify = await h.api('POST', '/auth/phone/verify', { body: { phoneNumber, code: secondCode } });
    assert.equal(secondVerify.status, 200);
    assert.equal(secondVerify.data.isNewUser, false);
    assert.equal(secondVerify.data.user.id, userId);
  });

  it('rejects a malformed phone number', async () => {
    const res = await h.api('POST', '/auth/phone/start', { body: { phoneNumber: '123' } });
    assert.equal(res.status, 400);
  });
});
