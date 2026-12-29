// Three new "tell the user something happened" paths added together:
//   1. push delivery — registering a device token actually reaches a device
//      (stood in here by a local fake of Expo's push API)
//   2. a new inbound WhatsApp message notifies every active staff account
//   3. an upcoming calendar event gets a "starting soon" notification once,
//      not on every poll tick, and gets a fresh one if it's rescheduled
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

const WHATSAPP_APP_SECRET = 'unit-test-notif-whatsapp-secret';

let h;
let expoFake;
let expoMessages;
let graphFake;

// Toggled on by the "mixed Expo projects" test below: while true, a batch of
// more than one message is refused the way the real Expo API refuses tokens
// minted under different EAS projects in the same request, so the test can
// check the adapter's single-message-per-request fallback actually fires.
let expoRejectMixedBatches = false;

/** Fake of https://exp.host/--/api/v2/push/send: records what it was sent, says "ok" to all of it. */
function startFakeExpo() {
  expoMessages = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const batch = JSON.parse(Buffer.concat(chunks).toString() || '[]');
      if (expoRejectMixedBatches && batch.length > 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            errors: [
              {
                code: 'PUSH_TOO_MANY_EXPERIENCE_IDS',
                type: 'USER',
                message: 'All push notification messages in the same request must be for the same project.',
                details: {},
              },
            ],
          })
        );
        return;
      }
      expoMessages.push(...batch);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: batch.map(() => ({ status: 'ok', id: crypto.randomUUID() })) }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

/** Minimal fake of Meta's Graph API: only needs to accept outbound sends without erroring. */
function startFakeGraph() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ messages: [{ id: `wamid.fake_${crypto.randomUUID()}` }] }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

const signGraph = (raw) => 'sha256=' + crypto.createHmac('sha256', WHATSAPP_APP_SECRET).update(raw).digest('hex');

function inboundWhatsappWebhook({ from, body }) {
  const message = {
    id: `wamid.in_${crypto.randomUUID()}`,
    from,
    type: 'text',
    text: { body },
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const raw = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { messages: [message] } }] }],
  });
  return h.api('POST', '/webhooks/whatsapp', { raw, headers: { 'x-hub-signature-256': signGraph(raw) } });
}

before(async () => {
  expoFake = await startFakeExpo();
  graphFake = await startFakeGraph();
  Object.assign(process.env, {
    EXPO_PUSH_API_URL: expoFake.url,
    WHATSAPP_ACCESS_TOKEN: 'test-access-token',
    WHATSAPP_PHONE_NUMBER_ID: '2000000000',
    WHATSAPP_APP_SECRET: WHATSAPP_APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: 'test-verify-token',
    WHATSAPP_GRAPH_BASE_URL: graphFake.url,
    WHATSAPP_AUTO_REPLY: 'false',
    AGENT_ENABLED: 'true',
  });
  h = await startHarness();
});

after(async () => {
  await h.stop();
  expoFake.server.close();
  graphFake.server.close();
});

describe('push notification delivery', () => {
  it('stays off once switched off, even when the app registers its device again', async () => {
    const user = await h.newUser();
    await h.api('PUT', '/notifications/preferences', { token: user.token, body: { pushEnabled: false } });
    await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: `ExponentPushToken[optout-${user.id}]`, platform: 'android' },
    });
    const after = await h.api('GET', '/notifications/preferences', { token: user.token });
    assert.equal(after.data.pushEnabled, false);
  });

  it('push is off until switched on, then a dispatched notification reaches the fake Expo endpoint', async () => {
    const user = await h.newUser();

    const before = await h.api('GET', '/notifications/preferences', { token: user.token });
    assert.equal(before.data.pushEnabled, false, 'push is off by default');

    const reg = await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[fake-device-1]', platform: 'android' },
    });
    assert.equal(reg.status, 200);

    const after1 = await h.api('GET', '/notifications/preferences', { token: user.token });
    assert.equal(after1.data.pushEnabled, false, 'registering a device does not switch it on');
    await h.api('PUT', '/notifications/preferences', { token: user.token, body: { pushEnabled: true } });

    const { notificationService } = await import('../src/services/email/notification.service.js');
    await notificationService.dispatch({
      userId: user.id,
      type: 'system',
      title: 'Test push',
      body: 'Hello from the test',
      idempotencyKey: `test-push:${user.id}`,
    });

    const delivered = await waitFor(() => (expoMessages.length ? expoMessages : null), 4000);
    assert.ok(delivered, 'expected the fake Expo endpoint to receive a push message');
    const message = expoMessages.find((m) => m.to === 'ExponentPushToken[fake-device-1]');
    assert.ok(message, 'expected the push to be addressed to the registered device token');
    assert.equal(message.title, 'Test push');
    assert.equal(message.body, 'Hello from the test');

    const { NotificationDeliveryRepository } = await import(
      '../src/modules/notifications/notifications.repository.js'
    );
    const delivery = await waitFor(async () => {
      const rows = await NotificationDeliveryRepository.findMany({ userId: user.id, channel: 'push' });
      const done = rows.find((r) => r.status !== 'queued');
      return done ?? null;
    }, 4000);
    assert.equal(delivery.status, 'delivered');
  });

  it('unregistering a token stops it receiving future pushes', async () => {
    const user = await h.newUser();
    await h.api('PUT', '/notifications/preferences', { token: user.token, body: { pushEnabled: true } });
    await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[fake-device-2]', platform: 'ios' },
    });
    await h.api('DELETE', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[fake-device-2]' },
    });

    expoMessages.length = 0;
    const { notificationService } = await import('../src/services/email/notification.service.js');
    await notificationService.dispatch({
      userId: user.id,
      type: 'system',
      title: 'Should not reach a removed device',
      body: 'x',
      idempotencyKey: `test-push-removed:${user.id}`,
    });

    const { NotificationDeliveryRepository } = await import(
      '../src/modules/notifications/notifications.repository.js'
    );
    const delivery = await waitFor(async () => {
      const rows = await NotificationDeliveryRepository.findMany({ userId: user.id, channel: 'push' });
      const done = rows.find((r) => r.status !== 'queued');
      return done ?? null;
    }, 2000);
    assert.equal(delivery.status, 'failed', 'with no device registered, there is nothing to deliver to');
    assert.equal(expoMessages.length, 0, 'no device left registered, so nothing should have been sent');
  });

  it('a mix of tokens from different Expo projects still delivers to the live one(s)', async () => {
    const user = await h.newUser();
    await h.api('PUT', '/notifications/preferences', { token: user.token, body: { pushEnabled: true } });
    // Stands in for the real scenario: one token minted under an EAS
    // project this app no longer builds under (e.g. after switching EAS
    // accounts), left behind alongside a current, live token.
    await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[fake-stale-project]', platform: 'android' },
    });
    await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[fake-live-device]', platform: 'android' },
    });

    expoMessages.length = 0;
    expoRejectMixedBatches = true;
    try {
      const { notificationService } = await import('../src/services/email/notification.service.js');
      await notificationService.dispatch({
        userId: user.id,
        type: 'system',
        title: 'Mixed-project test',
        body: 'x',
        idempotencyKey: `test-push-mixed:${user.id}`,
      });

      const delivered = await waitFor(() => (expoMessages.length ? expoMessages : null), 4000);
      assert.ok(delivered, 'expected the adapter to fall back to per-message requests and still deliver');
      assert.equal(expoMessages.length, 2, 'both tokens should have been sent, one request each');

      const { NotificationDeliveryRepository } = await import(
        '../src/modules/notifications/notifications.repository.js'
      );
      const delivery = await waitFor(async () => {
        const rows = await NotificationDeliveryRepository.findMany({ userId: user.id, channel: 'push' });
        const done = rows.find((r) => r.status !== 'queued');
        return done ?? null;
      }, 4000);
      assert.equal(
        delivery.status,
        'delivered',
        'a mismatched sibling token must not block delivery to the live one'
      );
    } finally {
      expoRejectMixedBatches = false;
    }
  });
});

describe('new WhatsApp message notifies staff', () => {
  it('an inbound message nobody asked for notifies the number’s owner', async () => {
    const user = await h.newUser();
    // Nobody has written to this number yet, so it belongs to the number's owner.
    const { env } = await import('../config/env.js');
    env.WHATSAPP_OWNER_EMAIL = user.email;
    const phone = '15559990001';

    await inboundWhatsappWebhook({ from: phone, body: 'Hi, do you have stock of the QUICKAIR 2-inch elbow?' });

    const res = await waitFor(async () => {
      const list = await h.api('GET', '/notifications', { token: user.token });
      const match = list.data.notifications.find((n) => n.metadata?.customerPhone === phone);
      return match ?? null;
    }, 4000);

    assert.ok(res, 'expected a notification about the new WhatsApp message');
    assert.match(res.title, /WhatsApp/);
    assert.match(res.body, /QUICKAIR 2-inch elbow/);
  });
});

describe('upcoming calendar event reminders', () => {
  it('notifies once for an event starting inside the lead window, and not again on the next poll', async () => {
    const { checkUpcomingEventReminders } = await import('../src/workers/event-reminder.worker.js');
    const user = await h.newUser();

    const startAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const endAt = new Date(Date.now() + 35 * 60_000).toISOString();
    const created = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Daily OTD production meeting', startAt, endAt, timezone: 'Asia/Kolkata' },
    });
    assert.equal(created.status, 201);

    await checkUpcomingEventReminders();

    const list1 = await h.api('GET', '/notifications', { token: user.token });
    const matches1 = list1.data.notifications.filter((n) => n.metadata?.eventId === created.data.event._id);
    assert.equal(matches1.length, 1, 'expected exactly one reminder notification');
    assert.match(matches1[0].title, /Daily OTD production meeting/);

    await checkUpcomingEventReminders();

    const list2 = await h.api('GET', '/notifications', { token: user.token });
    const matches2 = list2.data.notifications.filter((n) => n.metadata?.eventId === created.data.event._id);
    assert.equal(matches2.length, 1, 'a second poll must not send a duplicate');
  });

  it('does not notify for an event outside the lead window', async () => {
    const { checkUpcomingEventReminders } = await import('../src/workers/event-reminder.worker.js');
    const user = await h.newUser();

    const startAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const endAt = new Date(Date.now() + 90 * 60_000).toISOString();
    const created = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Far-off meeting', startAt, endAt, timezone: 'Asia/Kolkata' },
    });

    await checkUpcomingEventReminders();

    const list = await h.api('GET', '/notifications', { token: user.token });
    const matches = list.data.notifications.filter((n) => n.metadata?.eventId === created.data.event._id);
    assert.equal(matches.length, 0, 'an hour out is outside the 10-minute lead window');
  });

  it('rescheduling an already-reminded event earns it a fresh reminder', async () => {
    const { checkUpcomingEventReminders } = await import('../src/workers/event-reminder.worker.js');
    const user = await h.newUser();

    const firstStart = new Date(Date.now() + 5 * 60_000).toISOString();
    const endAt = new Date(Date.now() + 35 * 60_000).toISOString();
    const created = await h.api('POST', '/calendar/events', {
      token: user.token,
      body: { title: 'Reschedulable sync', startAt: firstStart, endAt, timezone: 'Asia/Kolkata' },
    });
    const eventId = created.data.event._id;

    await checkUpcomingEventReminders();
    let list = await h.api('GET', '/notifications', { token: user.token });
    assert.equal(list.data.notifications.filter((n) => n.metadata?.eventId === eventId).length, 1);

    // Push it out, then pull it back inside the window — a real reschedule, not a no-op edit.
    // endAt has to move out with it the first time, or the far-future startAt
    // would land after the event's own (unmoved) end and get rejected.
    await h.api('PUT', `/calendar/events/${eventId}`, {
      token: user.token,
      body: {
        startAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
        endAt: new Date(Date.now() + 2.5 * 60 * 60_000).toISOString(),
      },
    });
    const newStart = new Date(Date.now() + 6 * 60_000).toISOString();
    await h.api('PUT', `/calendar/events/${eventId}`, { token: user.token, body: { startAt: newStart } });

    await checkUpcomingEventReminders();
    list = await h.api('GET', '/notifications', { token: user.token });
    const matches = list.data.notifications.filter((n) => n.metadata?.eventId === eventId);
    assert.equal(matches.length, 2, 'the reschedule into the window should produce a second reminder');
  });
});
