// The chat screen's "Send a reminder" uses the approved Twilio reminder template.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

process.env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID = 'HXreminder';

let h;
const sent = [];

before(async () => {
  h = await startHarness();
  const { twilioWhatsappAdapter } = await import('../src/services/whatsapp/twilio-whatsapp.adapter.js');
  twilioWhatsappAdapter.isConfigured = () => true;
  twilioWhatsappAdapter.sendTemplate = async (to, contentSid, language, variables) => {
    sent.push({ to, contentSid, variables });
    return { messages: [{ id: `SM${sent.length}` }] };
  };
});
after(async () => {
  await h.stop();
});

describe('a reminder sent from the chat screen', () => {
  it('goes out on the reminder template with the words filled in', async () => {
    const user = await h.newUser();
    const res = await h.api('POST', '/whatsapp/send', {
      token: user.token,
      body: { to: '919800000021', reminder: 'Pay the\nrent by 5 PM' },
    });
    assert.equal(res.status, 201, JSON.stringify(res.error));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].contentSid, 'HXreminder');
    assert.deepEqual(sent[0].variables, { 1: 'Pay the rent by 5 PM' });
  });
});
