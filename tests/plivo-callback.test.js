import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.PLIVO_AUTH_ID = 'MATEST';
process.env.PLIVO_AUTH_TOKEN = 'token';
process.env.PLIVO_PHONE_NUMBER = '918012345678';

describe('calling back through Plivo', () => {
  it('rings an Indian number from the Plivo number', async (t) => {
    const { plivoRestAdapter, toTwilioPayload } = await import('../src/services/telephony/plivo.adapter.js');
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ request_uuid: 'abc' }, { status: 201 }));

    assert.equal(plivoRestAdapter.canCall('+919800000001'), true);
    assert.equal(plivoRestAdapter.canCall('+14155550100'), false);
    const placed = await plivoRestAdapter.createCall({
      to: '+919800000001',
      from: '+918012345678',
      url: 'https://x.test/api/v1/webhooks/plivo/incoming',
      statusCallback: 'https://x.test/api/v1/webhooks/plivo/status',
    });

    assert.equal(placed.sid, 'abc');
    const [url, init] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, 'https://api.plivo.com/v1/Account/MATEST/Call/');
    assert.equal(JSON.parse(init.body).from, '918012345678');
    assert.equal(toTwilioPayload({ CallStatus: 'timeout' }).CallStatus, 'no-answer');
  });
});
