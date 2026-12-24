// WhatsApp over Twilio: webhook payload normalisation and the provider
// selector facade. All pure — no network, no Twilio account.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'test_auth_token';
process.env.TWILIO_WHATSAPP_NUMBER = process.env.TWILIO_WHATSAPP_NUMBER || '+15550001111';

const { parseInboundMessage, parseStatusCallback, twilioWhatsappAdapter } = await import(
  '../src/services/whatsapp/twilio-whatsapp.adapter.js'
);
const {
  getWhatsappAdapter,
  normaliseWhatsappProvider,
  WHATSAPP_PROVIDERS,
} = await import('../src/services/whatsapp/whatsapp-provider.js');
const { whatsappAdapter } = await import('../src/services/whatsapp/whatsapp.adapter.js');

describe('Twilio WhatsApp inbound parsing', () => {
  it('normalises a plain text message', () => {
    const msg = parseInboundMessage({
      From: 'whatsapp:+15551234567',
      To: 'whatsapp:+15550001111',
      Body: 'Hello there',
      MessageSid: 'SM123',
      ProfileName: 'Jackson',
      NumMedia: '0',
    });
    assert.equal(msg.from, '15551234567');
    assert.equal(msg.type, 'text');
    assert.equal(msg.body, 'Hello there');
    assert.equal(msg.waMessageId, 'SM123');
    assert.equal(msg.contactName, 'Jackson');
    assert.equal(msg.interactiveReplyId, null);
  });

  it('detects image media and carries the fetchable URL as mediaId', () => {
    const msg = parseInboundMessage({
      From: 'whatsapp:+15551234567',
      NumMedia: '1',
      MediaUrl0: 'https://api.twilio.com/media/ME123',
      MediaContentType0: 'image/jpeg',
      MessageSid: 'SM124',
    });
    assert.equal(msg.type, 'image');
    assert.equal(msg.mediaId, 'https://api.twilio.com/media/ME123');
    assert.equal(msg.mediaMimeType, 'image/jpeg');
  });

  it('reads a Content API quick-reply echo as the interactive reply id', () => {
    const msg = parseInboundMessage({
      From: 'whatsapp:+15551234567',
      ButtonPayload: 'approve:64f1a2b3c4d5e6f7a8b9c0d1',
      MessageSid: 'SM125',
    });
    assert.equal(msg.interactiveReplyId, 'approve:64f1a2b3c4d5e6f7a8b9c0d1');
  });

  it('falls back to SmsMessageSid when MessageSid is absent', () => {
    const msg = parseInboundMessage({ From: 'whatsapp:+15551234567', SmsMessageSid: 'SM126' });
    assert.equal(msg.waMessageId, 'SM126');
  });
});

describe('Twilio WhatsApp status callback parsing', () => {
  it('normalises a successful delivery update', () => {
    const update = parseStatusCallback({
      MessageSid: 'SM123',
      To: 'whatsapp:+15551234567',
      MessageStatus: 'delivered',
    });
    assert.equal(update.waMessageId, 'SM123');
    assert.equal(update.recipient, '15551234567');
    assert.equal(update.status, 'delivered');
    assert.equal(update.errorMessage, null);
  });

  it('carries the error code and message when a send failed', () => {
    const update = parseStatusCallback({
      MessageSid: 'SM123',
      MessageStatus: 'failed',
      ErrorCode: '63016',
      ErrorMessage: 'Message outside the allowed window',
    });
    assert.match(update.errorMessage, /#63016/);
    assert.match(update.errorMessage, /outside the allowed window/);
  });
});

describe('Twilio WhatsApp interactive-button text fallback', () => {
  it('embeds each button id as a literal instruction to reply with it', async () => {
    const calls = [];
    const adapter = {
      ...twilioWhatsappAdapter,
      sendText: async (to, body) => {
        calls.push({ to, body });
        return { messages: [{ id: 'SMsent' }] };
      },
    };
    await adapter.sendInteractiveButtons('+15551234567', 'Approve this task?', [
      { id: 'approve:abc123', title: 'Approve' },
      { id: 'reject:abc123', title: 'Reject' },
    ]);
    assert.equal(calls.length, 1);
    assert.match(calls[0].body, /Reply "approve:abc123" to approve\./);
    assert.match(calls[0].body, /Reply "reject:abc123" to reject\./);
  });
});

describe('WhatsApp provider selector facade', () => {
  it('lists exactly the two supported providers', () => {
    assert.deepEqual(WHATSAPP_PROVIDERS, ['meta', 'twilio']);
  });

  it('normalises anything other than the literal "twilio" to "meta"', () => {
    assert.equal(normaliseWhatsappProvider('twilio'), 'twilio');
    assert.equal(normaliseWhatsappProvider('meta'), 'meta');
    assert.equal(normaliseWhatsappProvider(undefined), 'meta');
    assert.equal(normaliseWhatsappProvider('Twilio'), 'meta');
    assert.equal(normaliseWhatsappProvider('bogus'), 'meta');
  });

  it('resolves to the matching adapter instance', () => {
    assert.equal(getWhatsappAdapter('twilio'), twilioWhatsappAdapter);
    assert.equal(getWhatsappAdapter('meta'), whatsappAdapter);
    assert.equal(getWhatsappAdapter(undefined), whatsappAdapter);
  });
});
