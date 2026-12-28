import assert from 'node:assert/strict';
import { test } from 'node:test';

import { requiresApproval } from '../src/services/agent/policy.js';

const base = { risk: 'sensitive', autonomy: 'ask_sensitive', tainted: false, writeCountThisRun: 0 };

test('what the user asks for runs without an approval button', () => {
  for (const risk of ['read', 'write', 'sensitive']) {
    const out = requiresApproval({ ...base, risk });
    assert.equal(out.approval, false);
    assert.equal(out.blocked, false);
  }
  assert.equal(requiresApproval({ ...base, risk: 'write', tainted: true }).blocked, false);
});

test('after outside content, a sensitive step is held for a reply in chat, not a button', () => {
  const out = requiresApproval({ ...base, tainted: true });
  assert.equal(out.approval, false);
  assert.equal(out.blocked, true);
  assert.equal(requiresApproval({ ...base, tainted: true, direct: true, knownRecipient: true }).blocked, false);
});
