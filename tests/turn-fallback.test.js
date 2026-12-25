import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.GEMINI_API_KEY ||= 'test-gemini-key';
process.env.GROQ_API_KEY ||= 'test-groq-key';

describe('a model provider that hangs on an agent turn', () => {
  it('gets a short try, then the other one answers, and goes first next time', async (t) => {
    const { aiGateway, turnLimits } = await import('../src/services/ai/ai.gateway.js');
    const { geminiAdapter } = await import('../src/services/ai/gemini.adapter.js');
    const { groqAdapter } = await import('../src/services/ai/groq.adapter.js');
    const given = [];
    const hung = t.mock.method(geminiAdapter, 'generateWithTools', async (_input, options) => {
      given.push(options.timeoutMs);
      throw new Error('Model turn timed out');
    });
    const other = t.mock.method(groqAdapter, 'generateWithTools', async () => ({ text: 'ok', functionCalls: [] }));

    assert.equal((await aiGateway.generateWithTools({}, { timeoutMs: 55_000 })).text, 'ok');
    assert.deepEqual(given, [turnLimits.firstTryMs]);

    await aiGateway.generateWithTools({}, { timeoutMs: 55_000 });
    assert.equal(hung.mock.callCount(), 1);
    assert.equal(other.mock.callCount(), 2);
  });
});
