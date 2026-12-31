// "Plan 90 days" through the assistant: to-dos on the planner and a daily call that reads them.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
const placed = [];

before(async () => {
  h = await startHarness();
  const { twilioRestAdapter } = await import('../src/services/telephony/twilioRest.adapter.js');
  twilioRestAdapter.isConfigured = () => true;
  twilioRestAdapter.createCall = async (args) => {
    placed.push(args);
    return { sid: `CAplan${placed.length}`, status: 'queued' };
  };
});
after(async () => {
  await h.stop();
});

describe('90-day plan', () => {
  it('fills the planner, sets one daily call that ends, and ticks off on "done"', async () => {
    const user = await h.newUser({ name: 'Developer' });
    const me = (await h.api('GET', '/auth/me', { token: user.token })).data.user;
    const userId = String(me._id ?? me.id);
    const { UserRepository } = await import('../src/modules/auth/auth.repository.js');
    await UserRepository.updateOne({ _id: userId }, { phoneNumber: '+919800000002' });
    await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: '+15553000002' } });

    const { aiGateway } = await import('../src/services/ai/ai.gateway.js');
    const real = aiGateway.generateStructuredOutput;
    aiGateway.generateStructuredOutput = async () => ({
      output: {
        outcome: 'Ships a tested app alone.',
        weeks: Array.from({ length: 13 }, (_, w) => ({ focus: `Theme ${w + 1}`, tasks: [1, 2, 3, 4, 5, 6].map((d) => `W${w + 1} task ${d}`) })),
      },
    });
    const { create90DayPlan, planTasks } = await import('../src/modules/planner/plan90.service.js');
    const args = { goal: 'become a better developer', callTime: '07:30', restDay: 'none' };
    const plan = await create90DayPlan(userId, args);
    // Asked again, it replaces the first plan rather than doubling it.
    await create90DayPlan(userId, args);
    aiGateway.generateStructuredOutput = real;
    assert.equal(plan.taskDays, 90);
    assert.deepEqual(await planTasks(userId, plan.startDate), ['W1 task 1']);
    assert.equal((await planTasks(userId, plan.endDate)).length, 1);

    const list = (await h.api('GET', '/reminders', { token: user.token })).data.reminders.filter((r) => r.planner);
    assert.equal(list.length, 1);
    assert.equal(list[0].recurrenceRule, 'daily');
    assert.equal(list[0].endDate, plan.endDate);

    const { processReminderEscalationJob } = await import('../src/workers/reminder-escalation.worker.js');
    await processReminderEscalationJob({ userId, reminderId: String(list[0]._id), occurrenceKey: 'x' });
    const dial = await waitFor(async () => placed.find((c) => c.to === '+919800000002'));
    const sid = 'CAplan1';
    const opening = await h.twilio('incoming', { CallSid: sid, To: dial.to, From: dial.from });
    assert.match(opening.text, /90 day plan for today. W1 task 1/);
    const reply = await h.twilio('gather', { CallSid: sid, SpeechResult: 'done' });
    assert.match(reply.text, /ticked it off/);
    assert.deepEqual(await planTasks(userId, plan.startDate), []);
  });
});
