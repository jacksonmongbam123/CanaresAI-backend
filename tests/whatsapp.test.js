// WhatsApp Cloud API: signature verification, webhook parsing and the
// 24-hour customer window. All pure — no network, no Meta account.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';

process.env.WHATSAPP_APP_SECRET = process.env.WHATSAPP_APP_SECRET || 'test_app_secret';
process.env.WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || 'test_verify_token';

const {
  whatsappAdapter,
  parseWebhookPayload,
  isWithinCustomerWindow,
  CUSTOMER_WINDOW_MS,
} = await import('../src/services/whatsapp/whatsapp.adapter.js');

const SECRET = process.env.WHATSAPP_APP_SECRET;
const sign = (raw) => 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex');

describe('whatsapp signature verification', () => {
  const raw = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));

  it('accepts a correctly signed body', () => {
    assert.equal(whatsappAdapter.verifySignature(raw, sign(raw)), true);
  });

  it('accepts the header without the sha256= prefix', () => {
    assert.equal(whatsappAdapter.verifySignature(raw, sign(raw).slice('sha256='.length)), true);
  });

  it('rejects a body altered after signing', () => {
    const tampered = Buffer.from(JSON.stringify({ object: 'evil', entry: [] }));
    assert.equal(whatsappAdapter.verifySignature(tampered, sign(raw)), false);
  });

  it('rejects a signature of the wrong length without throwing', () => {
    // timingSafeEqual throws on mismatched lengths; the guard must come first.
    assert.equal(whatsappAdapter.verifySignature(raw, 'sha256=abc'), false);
  });

  it('rejects a missing signature or body', () => {
    assert.equal(whatsappAdapter.verifySignature(raw, undefined), false);
    assert.equal(whatsappAdapter.verifySignature(undefined, sign(raw)), false);
  });
});

describe('whatsapp webhook handshake', () => {
  it('returns the challenge when the token matches', () => {
    assert.equal(
      whatsappAdapter.verifyWebhookChallenge({
        mode: 'subscribe',
        token: process.env.WHATSAPP_VERIFY_TOKEN,
        challenge: '12345',
      }),
      '12345'
    );
  });

  it('refuses a wrong token or wrong mode', () => {
    assert.equal(
      whatsappAdapter.verifyWebhookChallenge({ mode: 'subscribe', token: 'nope', challenge: 'x' }),
      null
    );
    assert.equal(
      whatsappAdapter.verifyWebhookChallenge({
        mode: 'unsubscribe',
        token: process.env.WHATSAPP_VERIFY_TOKEN,
        challenge: 'x',
      }),
      null
    );
  });
});

describe('whatsapp webhook parsing', () => {
  const payload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_ID',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ profile: { name: 'Ramji Pandey' }, wa_id: '919876543210' }],
              messages: [
                {
                  from: '919876543210',
                  id: 'wamid.ONE',
                  timestamp: '1796470000',
                  type: 'text',
                  text: { body: 'Do you stock 40mm QUICKAIR pipe?' },
                },
              ],
            },
          },
        ],
      },
    ],
  };

  it('pulls out the message, sender and contact name', () => {
    const { messages } = parseWebhookPayload(payload);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].from, '919876543210');
    assert.equal(messages[0].body, 'Do you stock 40mm QUICKAIR pipe?');
    assert.equal(messages[0].contactName, 'Ramji Pandey');
    assert.equal(messages[0].waMessageId, 'wamid.ONE');
  });

  it('converts the unix timestamp to ISO', () => {
    const { messages } = parseWebhookPayload(payload);
    assert.equal(messages[0].timestamp, new Date(1796470000 * 1000).toISOString());
  });

  it('reads an interactive reply title as the body', () => {
    const { messages } = parseWebhookPayload({
      entry: [{ changes: [{ value: { messages: [{ from: '91', id: 'w2', type: 'interactive',
        interactive: { button_reply: { title: 'Yes, send a quote' } } }] } }] }],
    });
    assert.equal(messages[0].body, 'Yes, send a quote');
  });

  it('pulls out delivery statuses', () => {
    const { statuses } = parseWebhookPayload({
      entry: [{ changes: [{ value: { statuses: [
        { id: 'wamid.ONE', recipient_id: '919876543210', status: 'delivered', timestamp: '1796470100' },
      ] } }] }],
    });
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].status, 'delivered');
  });

  it('survives an empty or unexpected envelope', () => {
    for (const bad of [null, {}, { entry: null }, { entry: [{}] }, { entry: [{ changes: [{}] }] }]) {
      const out = parseWebhookPayload(bad);
      assert.deepEqual(out, { messages: [], statuses: [] });
    }
  });
});

describe('24-hour customer window', () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);

  it('is open just inside 24 hours', () => {
    assert.equal(isWithinCustomerWindow(new Date(now - CUSTOMER_WINDOW_MS + 60_000), now), true);
  });

  it('is closed just outside 24 hours', () => {
    assert.equal(isWithinCustomerWindow(new Date(now - CUSTOMER_WINDOW_MS - 1), now), false);
  });

  it('is closed when the customer has never written', () => {
    assert.equal(isWithinCustomerWindow(null, now), false);
    assert.equal(isWithinCustomerWindow('not a date', now), false);
  });
});
