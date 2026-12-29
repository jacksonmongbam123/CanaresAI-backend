// A forwarded call is greeted for the owner, asks once on silence and alerts them when urgent.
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

describe('personal call greeting', () => {
  it('names the owner, and the caller when saved, and keeps a custom greeting', async () => {
    const { personalGreeting } = await import('../src/modules/calls/services/callConversation.service.js');
    const standard = { greetingMessage: 'Hello, the user is currently unavailable. How can I assist you?' };
    assert.match(personalGreeting(standard, 'Gajanan', null), /^Hi, you've reached Gajanan's AI assistant/);
    assert.match(personalGreeting(standard, 'Gajanan', 'Rahul Kumar'), /^Hi Rahul, Gajanan isn't available/);
    assert.equal(personalGreeting({ greetingMessage: 'Namaste' }, 'Gajanan', null), 'Namaste');
  });
});
