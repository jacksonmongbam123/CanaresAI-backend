// The user's own reminders, bills and events are copied to their WhatsApp.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
const sent = [];

before(async () => {
  h = await startHarness();
  const { twilioWhatsappAdapter } = await import('../src/services/whatsapp/twilio-whatsapp.adapter.js');
  twilioWhatsappAdapter.isConfigured = () => true;
  twilioWhatsappAdapter.sendText = async (to, body) => {
    sent.push({ to, body });
    return { messages: [{ id: `SM${sent.length}` }] };
  };
});
after(async () => {
  await h.stop();
});

async function userWithPhone(phoneNumber) {
  const user = await h.newUser();
  const { UserRepository } = await import('../src/modules/auth/auth.repository.js');
  await UserRepository.updateOne({ _id: user.id }, { phoneNumber, phoneVerified: true });
  return user;
}

const addBill = (user, title) =>
  h.api('POST', '/reminders', {
    token: user.token,
    body: { title, category: 'insurance', scheduledAtUtc: new Date(Date.now() + 300).toISOString(), callEscalationEnabled: false },
  });

describe('WhatsApp copies', () => {
  it('sends a due insurance reminder and an upcoming event to the confirmed number', async () => {
    const user = await userWithPhone('+919800000011');
    assert.equal((await addBill(user, 'LIC premium')).status, 201);
    const bill = await waitFor(async () => sent.find((m) => m.body.includes('LIC premium')));
    assert.equal(bill.to, '+919800000011');
    assert.ok(bill.body.startsWith('Insurance premium due: '), bill.body);

    const { CalendarEventRepository } = await import('../src/modules/calendar/calendar.repository.js');
    const { checkUpcomingEventReminders } = await import('../src/workers/event-reminder.worker.js');
    await CalendarEventRepository.create({
      userId: user.id,
      title: 'Board meeting',
      status: 'confirmed',
      startAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      timezone: 'Asia/Kolkata',
    });
    await checkUpcomingEventReminders();
    assert.ok(sent.some((m) => m.body.startsWith('Upcoming event: Board meeting')));
  });

  it('sends nothing once switched off', async () => {
    const user = await userWithPhone('+919800000012');
    const off = await h.api('PUT', '/notifications/preferences', { token: user.token, body: { whatsappEnabled: false } });
    assert.equal(off.status, 200, JSON.stringify(off.error));
    const before = sent.length;
    await addBill(user, 'Home insurance');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(sent.length, before);
  });
});
