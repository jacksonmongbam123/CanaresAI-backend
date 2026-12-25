// A slow model must never outlast Twilio's webhook limit.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
before(async () => {
  h = await startHarness();
});
after(async () => {
  await h.stop();
});

describe('slow model on a live call', () => {
  it('asks the caller to repeat and keeps the line open', async () => {
    const user = await h.newUser();
    const number = '+15554000001';
    await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: number } });
    const sid = `CAslow${Date.now()}`;
    await h.twilio('incoming', { CallSid: sid, To: number, From: '+919800000002' });

    const { aiGateway } = await import('../src/services/ai/ai.gateway.js');
    const { phoneDeadline } = await import('../src/utils/phoneDeadline.js');
    const real = aiGateway.generateStructuredOutput;
    aiGateway.generateStructuredOutput = () => new Promise(() => {});
    phoneDeadline.modelMs = 50;
    try {
      const res = await h.twilio('gather', { CallSid: sid, SpeechResult: 'Hello there' });
      assert.equal(res.status, 200);
      assert.ok(res.text.includes('Could you say that again'), res.text);
      assert.ok(res.text.includes('<Gather'));
    } finally {
      aiGateway.generateStructuredOutput = real;
      phoneDeadline.modelMs = 9000;
    }
  });
});
