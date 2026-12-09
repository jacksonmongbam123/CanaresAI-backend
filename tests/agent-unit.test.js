// Unit tests for the agent engine's pure logic: tool registry, policy gate,
// and the final-answer grounding check. Run with `npm test`.
import './helpers/isolate.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { registerTool, getTool, listTools, validateToolCall, getFunctionDeclarations, _clearRegistryForTests } from '../src/services/agent/registry.js';
import { requiresApproval, DEFAULT_WRITE_CAP_PER_RUN } from '../src/services/agent/policy.js';
import { checkFinalAnswerGrounded, detectActionClaims } from '../src/services/agent/verifier.js';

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
