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
