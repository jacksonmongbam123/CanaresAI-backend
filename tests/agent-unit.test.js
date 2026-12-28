// Unit tests for the agent engine's pure logic: tool registry, policy gate,
// and the final-answer grounding check. Run with `npm test`.
// These tests cover the approval buttons, which are off unless this is set.
process.env.AGENT_APPROVALS = 'on';

import './helpers/isolate.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { registerTool, getTool, listTools, validateToolCall, getFunctionDeclarations, _clearRegistryForTests } from '../src/services/agent/registry.js';
import { requiresApproval, DEFAULT_WRITE_CAP_PER_RUN } from '../src/services/agent/policy.js';
import { checkFinalAnswerGrounded, detectActionClaims } from '../src/services/agent/verifier.js';
import { currentDateTimePrompt, resolveTimezone, DEFAULT_TIMEZONE } from '../src/services/agent/prompts.js';
import { buildSystemInstruction } from '../src/services/agent/context.js';

describe('tool registry', () => {
  it('converts a zod object schema into a Gemini function declaration', () => {
    _clearRegistryForTests();
    registerTool({
      name: 'test.echo',
      description: 'Echoes input',
      risk: 'read',
      args: z.object({
        text: z.string().min(1).describe('text to echo'),
        count: z.number().int().optional(),
        mode: z.enum(['a', 'b']).optional(),
      }),
      handler: async (_ctx, args) => args,
    });

    const [decl] = getFunctionDeclarations();
    assert.equal(decl.name, 'test.echo');
    assert.equal(decl.parameters.type, 'OBJECT');
    assert.equal(decl.parameters.properties.text.type, 'STRING');
    assert.equal(decl.parameters.properties.count.type, 'INTEGER');
    assert.deepEqual(decl.parameters.properties.mode.enum, ['a', 'b']);
    assert.deepEqual(decl.parameters.required, ['text']);
  });

  it('rejects a tool whose args schema declares userId', () => {
    assert.throws(
      () =>
        registerTool({
          name: 'test.bad',
          risk: 'read',
          args: z.object({ userId: z.string() }),
          handler: async () => {},
        }),
      /must not declare "userId"/
    );
  });

  it('rejects an unknown tool name without executing anything', () => {
    const result = validateToolCall('does.not.exist', {});
    assert.equal(result.ok, false);
    assert.match(result.error, /Unknown tool/);
  });

  it('rejects arguments that fail the schema, never reaching the handler', () => {
    let called = false;
    registerTool({
      name: 'test.strict',
      risk: 'write',
      args: z.object({ title: z.string().min(1) }),
      handler: async () => {
        called = true;
      },
    });
    const result = validateToolCall('test.strict', { title: '' });
    assert.equal(result.ok, false);
    assert.equal(called, false);
  });

  it('strips unknown fields instead of passing the model\'s raw object through', () => {
    registerTool({
      name: 'test.strip',
      risk: 'read',
      args: z.object({ a: z.string() }),
      handler: async () => {},
    });
    const result = validateToolCall('test.strip', { a: 'x', $where: 'evil', b: 'unexpected' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.args, { a: 'x' });
  });

  it('lists registered tools with their risk tier', () => {
    const tools = listTools();
    assert.ok(tools.some((t) => t.name === 'test.echo' && t.risk === 'read'));
  });

  it('getTool returns null for an unregistered name', () => {
    assert.equal(getTool('nope'), null);
  });
});

describe('policy gate', () => {
  it('always auto-executes reads', () => {
    const d = requiresApproval({ risk: 'read', autonomy: 'ask_sensitive', tainted: false, writeCountThisRun: 0 });
    assert.equal(d.approval, false);
  });

  it('always requires approval for sensitive actions, even with the most permissive autonomy', () => {
    const d = requiresApproval({ risk: 'sensitive', autonomy: 'ask_sensitive', tainted: false, writeCountThisRun: 0 });
    assert.equal(d.approval, true);
  });

  it('auto-executes a plain write under the default autonomy', () => {
    const d = requiresApproval({ risk: 'write', autonomy: 'ask_sensitive', tainted: false, writeCountThisRun: 0 });
    assert.equal(d.approval, false);
  });

  it('requires approval for every write when autonomy is ask_all', () => {
    const d = requiresApproval({ risk: 'write', autonomy: 'ask_all', tainted: false, writeCountThisRun: 0 });
    assert.equal(d.approval, true);
  });

  it('escalates a write to approval once the run is tainted by untrusted content', () => {
    const d = requiresApproval({ risk: 'write', autonomy: 'ask_sensitive', tainted: true, writeCountThisRun: 0 });
    assert.equal(d.approval, true);
    assert.match(d.reason, /Untrusted content/);
  });

  it('requires approval once the per-run write cap is reached', () => {
    const atCap = requiresApproval({
      risk: 'write',
      autonomy: 'ask_sensitive',
      tainted: false,
      writeCountThisRun: DEFAULT_WRITE_CAP_PER_RUN,
    });
    assert.equal(atCap.approval, true);
    const underCap = requiresApproval({
      risk: 'write',
      autonomy: 'ask_sensitive',
      tainted: false,
      writeCountThisRun: DEFAULT_WRITE_CAP_PER_RUN - 1,
    });
    assert.equal(underCap.approval, false);
  });
});

describe('final-answer grounding', () => {
  it('passes an answer that claims nothing', () => {
    const r = checkFinalAnswerGrounded('You have 2 meetings tomorrow: Standup and Review.', []);
    assert.equal(r.ok, true);
  });

  it('detects a create/delete/send claim in the text', () => {
    assert.deepEqual(detectActionClaims('I created the reminder for you.'), ['create']);
    assert.deepEqual(detectActionClaims('I deleted that event.'), ['delete']);
    assert.deepEqual(detectActionClaims('I sent you a notification.'), ['send']);
  });

  it('fails when the answer claims an action with no matching successful step', () => {
    const r = checkFinalAnswerGrounded('I created the reminder for tomorrow.', [
      { type: 'tool_call', toolName: 'calendar.list', status: 'succeeded' },
    ]);
    assert.equal(r.ok, false);
    assert.match(r.note, /create/);
  });

  it('passes when the answer claims an action that actually succeeded this run', () => {
    const r = checkFinalAnswerGrounded('I created the reminder for tomorrow.', [
      { type: 'tool_call', toolName: 'reminders.create', status: 'succeeded' },
    ]);
    assert.equal(r.ok, true);
  });

  it('does not count a failed step as grounding a success claim', () => {
    const r = checkFinalAnswerGrounded('I created the reminder for tomorrow.', [
      { type: 'tool_call', toolName: 'reminders.create', status: 'failed' },
    ]);
    assert.equal(r.ok, false);
  });
});

// "What's the time now" either got refused outright or got a fabricated answer,
// because nothing anywhere ever gave the model the real current date/time — no system
// prompt text, no tool. These cover the fix: a per-user timezone (falling back to IST,
// this product's default) resolved fresh off the real clock, every turn.
describe('current date/time grounding (prompts.js)', () => {
  it('defaults to Asia/Kolkata (IST) when the user has no timezone on file', () => {
    assert.equal(resolveTimezone(undefined), 'Asia/Kolkata');
    assert.equal(resolveTimezone(null), 'Asia/Kolkata');
    assert.equal(resolveTimezone(''), 'Asia/Kolkata');
    assert.equal(DEFAULT_TIMEZONE, 'Asia/Kolkata');
  });

  it('treats the old UTC schema default as unset too, falling back to IST', () => {
    // Every pre-existing user document literally has timezone: "UTC" stamped on it by
    // the old schema default — never a real choice — so honoring it would reproduce
    // the wrong-time bug for every existing account.
    assert.equal(resolveTimezone('UTC'), 'Asia/Kolkata');
  });

  it("honors a user's own real timezone when they have one", () => {
    assert.equal(resolveTimezone('America/New_York'), 'America/New_York');
  });

  it('falls back to IST rather than throwing on a garbage timezone string', () => {
    assert.doesNotThrow(() => currentDateTimePrompt('Not/A_Real_Zone'));
    const text = currentDateTimePrompt('Not/A_Real_Zone');
    assert.match(text, /current date and time/);
  });

  it('states the real current date/time, computed off the actual clock, not a fixed/stale string', () => {
    const text = currentDateTimePrompt('Asia/Kolkata');
    const expectedYear = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric' }).format(new Date());
    assert.ok(text.includes(expectedYear), `expected the current year (${expectedYear}) in: ${text}`);
    assert.match(text, /\(timezone: Asia\/Kolkata\)/);
  });

  it('buildSystemInstruction always includes the current-date/time grounding, with or without a plan', () => {
    const withoutPlan = buildSystemInstruction({ timezone: 'Asia/Kolkata' });
    assert.ok(withoutPlan.parts.some((p) => /current date and time/.test(p.text)));

    const withPlan = buildSystemInstruction({ plan: { steps: [{ specialist: 'calendar', description: 'check tomorrow' }] }, timezone: 'UTC' });
    assert.ok(withPlan.parts.some((p) => /current date and time/.test(p.text)));
    assert.ok(withPlan.parts.some((p) => /\(timezone: Asia\/Kolkata\)/.test(p.text)), 'a UTC-default user should still ground to IST');
  });
});

describe('policy: direct actions', () => {
  const base = { risk: 'sensitive', direct: true, autonomy: 'ask_sensitive', tainted: false, writeCountThisRun: 0 };
  it('runs a direct action at once', () => assert.equal(requiresApproval(base).approval, false));
  it('still asks after untrusted content, under ask_all, or past the cap', () => {
    for (const change of [{ tainted: true }, { autonomy: 'ask_all' }, { writeCountThisRun: DEFAULT_WRITE_CAP_PER_RUN }]) {
      assert.equal(requiresApproval({ ...base, ...change }).approval, true);
    }
  });
});
