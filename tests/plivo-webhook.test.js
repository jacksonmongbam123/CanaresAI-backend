// A call forwarded to the Plivo number is signed by Plivo, matched to the account and answered in Plivo XML.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

const NUMBER = '+918000000000';
let h;
before(async () => {
  process.env.PLIVO_PHONE_NUMBER = NUMBER;
  process.env.PLIVO_AUTH_TOKEN = 'plivo-test-token';
  h = await startHarness();
});
after(async () => {
  await h.stop();
});

describe('Plivo webhook', () => {
  it('answers a signed forwarded call and rejects an unsigned one', async () => {
    const user = await h.newUser();
    const me = (await h.api('GET', '/auth/me', { token: user.token })).data;
    const { CallSettingsRepository } = await import('../src/modules/call-assistant/callAssistant.repository.js');
    await CallSettingsRepository.create({ userId: String((me.user ?? me)._id ?? (me.user ?? me).id), personalCallBackupEnabled: true });
    const { createBackendApp } = await import('../src/app.js');
    const { plivoSignature } = await import('../src/services/telephony/plivo.adapter.js');
    const built = createBackendApp();
    const server = (built.app ?? built).listen(0);
    try {
      const url = `http://127.0.0.1:${server.address().port}/api/v1/webhooks/plivo/incoming`;
      const params = { CallUUID: 'pl-1', To: NUMBER.slice(1), From: '919700000001' };
      const post = (headers) => fetch(url, { method: 'POST', headers, body: new URLSearchParams(params) });
      assert.equal((await post({})).status, 401);
      const res = await post({
        'x-plivo-signature-v3-nonce': 'n1',
        'x-plivo-signature-v3': plivoSignature({ url, params, nonce: 'n1', authToken: 'plivo-test-token' }),
      });
      const xml = await res.text();
      assert.equal(res.status, 200, xml);
      assert.match(xml, /<Record action="[^"]*\/plivo\/gather\?noinput=1"/);
      const calls = (await h.api('GET', '/calls', { token: user.token })).data.calls;
      assert.equal(calls[0].callerNumber, '+919700000001');
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});
