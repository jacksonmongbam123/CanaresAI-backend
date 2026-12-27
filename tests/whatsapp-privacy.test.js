// One WhatsApp number, but each account sees only its own chats.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
let n = 0;

before(async () => {
  h = await startHarness();
  // The automatic answer is off so each chat holds only what the test sends.
  const { env } = await import('../config/env.js');
  env.WHATSAPP_AUTO_REPLY = false;
  const { twilioWhatsappAdapter } = await import('../src/services/whatsapp/twilio-whatsapp.adapter.js');
  twilioWhatsappAdapter.isConfigured = () => true;
  twilioWhatsappAdapter.sendText = async () => ({ messages: [{ id: `SM-out-${++n}` }] });
  twilioWhatsappAdapter.sendTemplate = async () => ({ messages: [{ id: `SM-tpl-${++n}` }] });
});
after(async () => {
  await h.stop();
});

const PHONE = '919800000055';

describe('WhatsApp chats are private to the sender', () => {
  it('splits one number between accounts, replies included', async () => {
    const { whatsappService } = await import('../src/modules/whatsapp/services/whatsapp.service.js');
    const [owner, a, b] = [await h.newUser(), await h.newUser(), await h.newUser()];
    const send = (user, body) =>
      whatsappService.sendMessage(user.id, { to: PHONE, body, templateName: 'HX1', provider: 'twilio' });
    const reply = (body) =>
      whatsappService.handleWebhook(
        { From: `whatsapp:+${PHONE}`, Body: body, MessageSid: `SM-in-${++n}` },
        'test',
        'twilio'
      );
    const list = async (user) => (await h.api('GET', '/whatsapp/conversations', { token: user.token })).data.conversations;
    const read = async (user) => h.api('GET', `/whatsapp/conversations/${PHONE}/messages`, { token: user.token });
    const bodies = async (user) => (await read(user)).data.messages.map((m) => m.body);
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

    await send(a, 'from A');
    assert.equal((await list(b)).length, 0);
    assert.equal((await read(b)).status, 404);
    assert.equal((await h.api('DELETE', `/whatsapp/conversations/${PHONE}`, { token: b.token })).status, 404);

    await tick();
    await reply('answer to A');
    assert.deepEqual(await bodies(a), ['from A', 'answer to A']);
    assert.equal((await list(b)).length, 0);
    assert.equal((await list(owner)).length, 0);

    await tick();
    await send(b, 'from B');
    await tick();
    await reply('answer to B');
    assert.deepEqual(await bodies(b), ['from B', 'answer to B']);
    assert.deepEqual(await bodies(a), ['from A', 'answer to A']);
    assert.equal((await list(a))[0].lastMessagePreview, 'answer to A');

    // Deleting removes only your own side.
    assert.equal((await h.api('DELETE', `/whatsapp/conversations/${PHONE}`, { token: b.token })).status, 200);
    assert.equal((await list(b)).length, 0);
    assert.ok((await bodies(a)).includes('from A'));
  });

  it('gives a message nobody asked for to the number’s owner only', async () => {
    const { whatsappService } = await import('../src/modules/whatsapp/services/whatsapp.service.js');
    const { UserRepository } = await import('../src/modules/auth/auth.repository.js');
    const [admin] = await UserRepository.findMany({ role: 'admin' });
    const other = await h.newUser();
    await whatsappService.handleWebhook(
      { From: 'whatsapp:+919800000066', Body: 'hello', MessageSid: 'SM-new' },
      'test',
      'twilio'
    );
    const phones = async (userId) => (await whatsappService.listConversations(userId)).map((c) => c.customerPhone);
    assert.ok((await phones(String(admin._id))).includes('919800000066'));
    assert.ok(!(await phones(other.id)).includes('919800000066'));
  });
});
