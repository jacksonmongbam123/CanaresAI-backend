import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { registerAllTools } from '../src/services/agent/tools/index.js';
import { validateToolCall } from '../src/services/agent/registry.js';

describe('tool arguments sent as null', () => {
  it('are treated as left out', () => {
    registerAllTools();
    const res = validateToolCall('reminders.create', {
      title: 'hello',
      scheduledAtUtc: '2026-12-26T06:14:58Z',
      timezone: 'Asia/Kolkata',
      deliveryChannel: 'whatsapp',
      recipientPhoneNumber: '919800000001',
      recipientName: null,
      callEscalationEnabled: null,
      escalationDelaySeconds: null,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal('recipientName' in res.args, false);
  });
});
