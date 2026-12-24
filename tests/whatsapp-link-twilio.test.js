// The link code goes out from the Twilio WhatsApp number when one is configured.
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

Object.assign(process.env, {
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'test_auth_token',
  TWILIO_WHATSAPP_NUMBER: '+15550001111',
});

const { whatsappLinkService } = await import('../src/modules/whatsapp/services/whatsapp-link.service.js');

describe('WhatsApp link code over Twilio', () => {
  it('sends the code from the Twilio number', async () => {
    const calls = [];
    mock.method(globalThis, 'fetch', async (url, options) => {
      calls.push({ url: String(url), form: options.body });
      return new Response(JSON.stringify({ sid: 'SM1' }), { status: 201 });
    });

    await whatsappLinkService.requestLink('64b000000000000000000001', '+91 90000 00001');

    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /api\.twilio\.com/);
    assert.equal(calls[0].form.get('From'), 'whatsapp:+15550001111');
    assert.equal(calls[0].form.get('To'), 'whatsapp:+919000000001');
    assert.match(calls[0].form.get('Body'), /linking code is \d{6}/);
    mock.restoreAll();
  });
});
