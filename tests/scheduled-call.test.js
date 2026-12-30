// "Call him after 2 minutes": the call is queued, not dialled straight away.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callsService } from '../src/modules/calls/services/calls.service.js';
import { QUEUES } from '../src/constants/events.js';
import { registerInProcessHandler } from '../src/queues/producers/job.producer.js';

test('a delayed call is queued and runs only when the delay is over', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const jobs = [];
  registerInProcessHandler(QUEUES.SCHEDULED_CALL, async (data) => jobs.push(data));

  const result = await callsService.scheduleOutboundCall('u1', {
    phoneNumber: '+919876543210',
    message: 'Meet me at Orion Mall.',
    delayMinutes: 2,
  });
  assert.equal(result.status, 'scheduled');

  t.mock.timers.tick(119_000);
  await Promise.resolve();
  assert.equal(jobs.length, 0);

  t.mock.timers.tick(1_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(jobs, [{ userId: 'u1', phoneNumber: '+919876543210', message: 'Meet me at Orion Mall.' }]);
});

test('calls.place_call takes a date more than a day ahead, and refuses one in the past', async (t) => {
  const { registerCallsTools } = await import('../src/services/agent/tools/calls.tools.js');
  const registry = await import('../src/services/agent/registry.js');
  registerCallsTools();
  const tool = registry.getTool('calls.place_call');

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-30T05:00:00Z') });
  const jobs = [];
  registerInProcessHandler(QUEUES.SCHEDULED_CALL, async (data) => jobs.push(data));

  const result = await tool.handler({ userId: 'u1' }, { phoneNumber: '+919876543210', at: '2027-01-01T10:30:00+05:30' });
  assert.equal(result.scheduledFor, '2027-01-01T05:00:00.000Z');
  assert.equal(jobs.length, 0);

  await assert.rejects(
    tool.handler({ userId: 'u1' }, { phoneNumber: '+919876543210', at: '2026-12-29T10:30:00+05:30' }),
    /already passed/
  );
});
