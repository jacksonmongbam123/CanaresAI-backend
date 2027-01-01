import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('WhatsApp templates by kind', () => {
  it('uses a kind template only once WhatsApp has approved it', async () => {
    const { env } = await import('../config/env.js');
    const { approvedTemplate } = await import('../src/services/whatsapp/templates.js');
    const keys = ['TWILIO_WHATSAPP_REMINDER_CONTENT_SID', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'];
    const before = keys.map((k) => env[k]);
    const realFetch = globalThis.fetch;
    try {
      env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID = undefined;
      assert.equal(await approvedTemplate('event'), null);

      [env.TWILIO_WHATSAPP_REMINDER_CONTENT_SID, env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN] = ['HXreminder', 'ACtest', 'token'];
      let asked = 0;
      globalThis.fetch = async (url) => {
        asked += 1;
        const status = String(url).includes('HXca55') ? 'approved' : 'pending';
        return { ok: true, json: async () => ({ whatsapp: { status } }) };
      };
      assert.equal(await approvedTemplate('event'), 'HXca55bc2759789b2f337c88e6417be9fe');
      assert.equal(await approvedTemplate('event'), 'HXca55bc2759789b2f337c88e6417be9fe');
      assert.equal(await approvedTemplate('task'), null);
      assert.equal(await approvedTemplate('reminder'), null);
      assert.equal(asked, 2);
    } finally {
      keys.forEach((k, i) => (env[k] = before[i]));
      globalThis.fetch = realFetch;
    }
  });
});
