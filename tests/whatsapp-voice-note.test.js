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

describe('a voice note from a linked Twilio number', () => {
  it('is downloaded, transcribed and answered through Twilio', async (t) => {
    const user = await h.newUser();
    const { twilioWhatsappAdapter } = await import('../src/services/whatsapp/twilio-whatsapp.adapter.js');
    const { aiGateway } = await import('../src/services/ai/ai.gateway.js');
    const { agentService } = await import('../src/modules/agent/services/agent.service.js');
    const { whatsappAgentBridge } = await import('../src/services/agent/whatsapp-bridge.service.js');

    const download = t.mock.method(twilioWhatsappAdapter, 'downloadMedia', async () => ({
      buffer: Buffer.from('ogg'),
      mimeType: 'audio/ogg',
    }));
    const send = t.mock.method(twilioWhatsappAdapter, 'sendText', async () => ({}));
    t.mock.method(aiGateway, 'transcribeAudio', async () => ({ output: 'remind me at 7pm' }));
    const createRun = t.mock.method(agentService, 'createRun', async () => ({
      run: { _id: 'r1' },
      created: true,
      threadId: 't1',
    }));

    await whatsappAgentBridge.handleInboundMessage(
      { _id: 'l1', userId: user.id ?? user.userId, phone: '919800000001', agentThreadId: 't1' },
      { type: 'audio', mediaId: 'https://api.twilio.com/media/1', waMessageId: 'SM1' },
      'req',
      'twilio'
    );

    assert.equal(download.mock.callCount(), 1);
    assert.match(createRun.mock.calls[0].arguments[1].message, /remind me at 7pm/);
    assert.equal(send.mock.callCount(), 1);
  });
});
