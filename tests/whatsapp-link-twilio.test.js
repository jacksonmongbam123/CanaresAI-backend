// The link code goes out from the Twilio WhatsApp number when one is configured.
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

Object.assign(process.env, {
  TWILIO_ACCOUNT_SID: 'ACtest',
  TWILIO_AUTH_TOKEN: 'test_auth_token',
  TWILIO_WHATSAPP_NUMBER: '+15550001111',
});

const { whatsappService } = await import('../src/modules/whatsapp/services/whatsapp.service.js');
const { WhatsappConversationRepository, WhatsappMessageRepository } = await import(
  '../src/modules/whatsapp/whatsapp.repository.js'
);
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

  it('sends a fresh code when a number with a pending link messages us', async () => {
    const bodies = [];
    mock.method(globalThis, 'fetch', async (url, options) => {
      bodies.push(options.body.get('Body'));
      return new Response(JSON.stringify({ sid: 'SM2' }), { status: 201 });
    });
    await whatsappLinkService.requestLink('64b000000000000000000002', '919000000002');
    assert.equal(await whatsappLinkService.resendPendingCode('919000000002', 'twilio'), true);
    const code = /\d{6}/.exec(bodies.at(-1))[0];
    assert.ok(await whatsappLinkService.confirmLinkByCode('919000000002', code, 'twilio'));
    assert.equal(await whatsappLinkService.resendPendingCode('919000000002', 'twilio'), false);
    mock.restoreAll();
  });

  it('reopens the chat window when a linked number replies, without filing the words', async () => {
    mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ sid: 'SM3' }), { status: 201 }));
    const phone = '919000000003';
    await whatsappLinkService.requestLink('64b000000000000000000003', phone);
    await whatsappLinkService.resendPendingCode(phone, 'twilio');
    const sent = [];
    mock.method(globalThis, 'fetch', async (url, options) => {
      sent.push(options.body.get('Body'));
      return new Response(JSON.stringify({ sid: 'SM4' }), { status: 201 });
    });
    await whatsappLinkService.resendPendingCode(phone, 'twilio');
    await whatsappLinkService.confirmLinkByCode(phone, /\d{6}/.exec(sent.at(-1))[0], 'twilio');
    await WhatsappConversationRepository.create({ customerPhone: phone, provider: 'twilio' });

    await whatsappService.handleWebhook(
      { From: `whatsapp:+${phone}`, To: 'whatsapp:+15550001111', Body: 'STOP', MessageSid: 'SMin1' },
      'test',
      'twilio'
    );

    const conversation = await WhatsappConversationRepository.findOne({ customerPhone: phone });
    assert.ok(Date.now() - new Date(conversation.lastInboundAt).getTime() < 60_000);
    assert.equal((await WhatsappMessageRepository.findMany({ customerPhone: phone })).length, 0);
    mock.restoreAll();
  });
});
