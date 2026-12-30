// A live call asks the fast provider first and moves on quickly when it does not answer.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness } from './helpers/harness.js';

let h;
let gateway;
let groq;
let gemini;
let liveLimits;

before(async () => {
  h = await startHarness();
  process.env.GEMINI_API_KEY ||= 'test-gemini';
  process.env.GROQ_API_KEY ||= 'test-groq';
  ({ aiGateway: gateway, liveLimits } = await import('../src/services/ai/ai.gateway.js'));
  ({ groqAdapter: groq } = await import('../src/services/ai/groq.adapter.js'));
  ({ geminiAdapter: gemini } = await import('../src/services/ai/gemini.adapter.js'));
});
after(async () => {
  await h.stop();
});

const answer = (provider) => ({ output: { reply: provider }, provider, model: 'm', latencyMs: 1, estimatedTokens: 1 });

describe('live call turns', () => {
  it('use Groq first, and Gemini when Groq hangs', async (t) => {
    const fast = t.mock.method(groq, 'generateStructuredOutput', async () => answer('groq'));
    t.mock.method(gemini, 'generateStructuredOutput', async () => answer('gemini'));
    const ask = () => gateway.generateStructuredOutput({}, 'hi', { live: true, userId: 'u-live' });
    assert.equal((await ask()).output.reply, 'groq');

    const was = liveLimits.firstTryMs;
    liveLimits.firstTryMs = 30;
    fast.mock.mockImplementation(() => new Promise(() => {}));
    assert.equal((await ask()).output.reply, 'gemini');
    liveLimits.firstTryMs = was;
  });
});
