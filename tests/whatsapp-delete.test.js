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

describe('deleting a WhatsApp chat', () => {
  it('removes the thread and its messages, only for a signed-in user', async () => {
    const user = await h.newUser();
    const { WhatsappConversationRepository, WhatsappMessageRepository } = await import(
      '../src/modules/whatsapp/whatsapp.repository.js'
    );
    const thread = await WhatsappConversationRepository.create({ customerPhone: '919800000009' });
    await WhatsappMessageRepository.create({
      conversationId: String(thread._id),
      customerPhone: '919800000009',
      direction: 'inbound',
      body: 'hi',
    });

    assert.equal((await h.api('DELETE', '/whatsapp/conversations/919800000009')).status, 401);
    const res = await h.api('DELETE', '/whatsapp/conversations/919800000009', { token: user.token });
    assert.equal(res.status, 200, JSON.stringify(res.error));
    assert.equal(await WhatsappMessageRepository.findOne({ customerPhone: '919800000009' }), null);
    assert.equal(await WhatsappConversationRepository.findOne({ customerPhone: '919800000009' }), null);
  });
});
