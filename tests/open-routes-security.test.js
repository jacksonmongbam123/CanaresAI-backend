// Login codes are limited per number, the live call socket needs its token,
// and the old email test route is gone.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { startHarness } from './helpers/harness.js';

let h;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.stop();
});

describe('open routes', () => {
  it('allows five codes an hour for one number, however it is typed', async () => {
    const { phoneCodeLimiter } = await import('../src/middleware/rateLimit.js');
    const app = express();
    app.use(express.json());
    app.post('/code', phoneCodeLimiter({ skip: () => false }), (_req, res) => res.json({ ok: true }));
    const server = app.listen(0);
    const send = async (phoneNumber) =>
      (await fetch(`http://127.0.0.1:${server.address().port}/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phoneNumber }),
      })).status;
    for (let i = 0; i < 5; i += 1) assert.equal(await send('+91 98000 00051'), 200);
    assert.equal(await send('9800000051'), 429);
    assert.equal(await send('9800000052'), 200);
    server.close();
  });

  it('accepts only the token made for that call', async () => {
    const { relayToken, isValidRelayToken } = await import('../src/services/telephony/relayToken.js');
    const { telephonyAdapter } = await import('../src/services/telephony/telephony.adapter.js');
    assert.equal(isValidRelayToken('CA1', relayToken('CA1')), true);
    assert.equal(isValidRelayToken('CA1', relayToken('CA2')), false);
    assert.equal(isValidRelayToken('CA1', undefined), false);
    const xml = telephonyAdapter.buildConversationRelayTwiml({ wsUrl: 'wss://x/ws', token: 'abc', welcomeGreeting: 'Hi' });
    assert.match(xml, /<Parameter name="token" value="abc" \/>\s*<\/ConversationRelay>/);
  });

  it('no longer has the email test route', async () => {
    const res = await h.api('GET', '/auth/debug-smtp?key=x&to=a@b.com');
    assert.equal(res.status, 404);
  });
});
