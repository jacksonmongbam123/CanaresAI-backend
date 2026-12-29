// Covers gaps the existing suites don't exercise, added for Phase 9 testing:
//   1. a device token Expo reports as dead (DeviceNotRegistered) is removed,
//      not retried forever
//   2. a category toggle (callEnabled: false) suppresses only the push
//      channel for that category, never the in-app row
//   3. the push-status / test-push diagnostic endpoints added alongside the
//      Settings screen rework
//   4. a missed-call status webhook produces a real 'call' notification
//   5. documents: cross-user ownership, oversized upload, and a multipart
//      request missing the expected field name
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
let expoFake;
let expoMessages;
let expoScript; // optional: (message) => receipt override

function startFakeExpo() {
  expoMessages = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const batch = JSON.parse(Buffer.concat(chunks).toString() || '[]');
      expoMessages.push(...batch);
      const data = batch.map((m) => (expoScript ? expoScript(m) : { status: 'ok', id: crypto.randomUUID() }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

before(async () => {
  expoFake = await startFakeExpo();
  Object.assign(process.env, { EXPO_PUSH_API_URL: expoFake.url, AGENT_ENABLED: 'false' });
  h = await startHarness();
});

after(async () => {
  await h.stop();
  expoFake.server.close();
});

describe('invalid device tokens', () => {
  it('a DeviceNotRegistered receipt removes the token instead of retrying it forever', async () => {
    const user = await h.newUser();
    await h.api('PUT', '/notifications/preferences', { token: user.token, body: { pushEnabled: true } });
    await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[dead-device]', platform: 'android' },
    });

    expoScript = () => ({ status: 'error', message: 'device not registered', details: { error: 'DeviceNotRegistered' } });

    const { notificationService } = await import('../src/services/email/notification.service.js');
    await notificationService.dispatch({
      userId: user.id,
      type: 'system',
      title: 'Dead token test',
      body: 'should not keep retrying',
      idempotencyKey: `dead-token-test:${user.id}`,
    });

    const { DevicePushTokenRepository } = await import('../src/modules/notifications/notifications.repository.js');
    await waitFor(async () => {
      const rows = await DevicePushTokenRepository.findMany({ userId: user.id });
      return rows.length === 0 ? true : null;
    }, 4000);
    const remaining = await DevicePushTokenRepository.findMany({ userId: user.id });
    assert.equal(remaining.length, 0, 'the dead token should have been deleted, not kept for future retries');

    expoScript = null;
  });
});

describe('per-category push toggle', () => {
  it('turning off call notifications suppresses the push channel but still delivers in-app', async () => {
    const user = await h.newUser();
    await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[call-toggle-device]', platform: 'android' },
    });
    const toggle = await h.api('PUT', '/notifications/preferences', {
      token: user.token,
      body: { callEnabled: false },
    });
    assert.equal(toggle.status, 200);
    assert.equal(toggle.data.callEnabled, false);

    const { notificationService } = await import('../src/services/email/notification.service.js');
    await notificationService.dispatch({
      userId: user.id,
      type: 'call',
      title: 'Missed call (+911234567890)',
      body: 'A call went unanswered.',
      idempotencyKey: `call-toggle-test:${user.id}`,
    });

    const { NotificationDeliveryRepository } = await import('../src/modules/notifications/notifications.repository.js');
    const inApp = await waitFor(async () => {
      const rows = await NotificationDeliveryRepository.findMany({ userId: user.id, channel: 'in_app' });
      return rows.length ? rows : null;
    }, 4000);
    assert.ok(inApp, 'in-app delivery must not be suppressed by the call-category toggle');

    const pushRows = await NotificationDeliveryRepository.findMany({ userId: user.id, channel: 'push' });
    assert.equal(pushRows.length, 0, 'no push delivery row should be queued when callEnabled is false');
    assert.equal(
      expoMessages.find((m) => m.to === 'ExponentPushToken[call-toggle-device]' && m.body === 'A call went unanswered.'),
      undefined,
      'the fake Expo endpoint should never have received this notification'
    );
  });
});

describe('push diagnostics endpoints', () => {
  it('push-status reports device count and the most recent push delivery, and test-push actually dispatches one', async () => {
    const user = await h.newUser();
    await h.api('PUT', '/notifications/preferences', { token: user.token, body: { pushEnabled: true } });
    const empty = await h.api('GET', '/notifications/push-status', { token: user.token });
    assert.equal(empty.status, 200);
    assert.equal(empty.data.deviceTokenCount, 0);
    assert.equal(empty.data.lastPushDelivery, null);

    await h.api('POST', '/notifications/push-token', {
      token: user.token,
      body: { token: 'ExponentPushToken[diagnostics-device]', platform: 'android' },
    });

    const afterReg = await h.api('GET', '/notifications/push-status', { token: user.token });
    assert.equal(afterReg.data.deviceTokenCount, 1);

    const test = await h.api('POST', '/notifications/test-push', { token: user.token });
    assert.equal(test.status, 202);

    const delivered = await waitFor(() => {
      const msg = expoMessages.find((m) => m.to === 'ExponentPushToken[diagnostics-device]');
      return msg ?? null;
    }, 4000);
    assert.ok(delivered, 'test-push should actually reach the fake Expo endpoint for the registered device');

    const finalStatus = await waitFor(async () => {
      const s = (await h.api('GET', '/notifications/push-status', { token: user.token })).data;
      return s.lastPushDelivery ? s : null;
    }, 4000);
    assert.ok(finalStatus, 'push-status should reflect the dispatched test notification');
    assert.equal(finalStatus.lastPushDelivery.status, 'delivered');
  });
});

describe('call notifications', () => {
  it('a missed call produces a real call-type notification, addressed to the assigned user', async () => {
    const user = await h.newUser();
    const number = '+15550009911';
    await h.api('PUT', '/call-settings', {
      token: user.token,
      body: { assignedPhoneNumber: number, conversationMode: false },
    });
    const callSid = `CAmissed${crypto.randomUUID().replace(/-/g, '')}`;

    const incoming = await h.twilio('incoming', { CallSid: callSid, To: number, From: '+911234567891' });
    assert.equal(incoming.status, 200);

    const status = await h.twilio('status', { CallSid: callSid, CallStatus: 'no-answer' });
    assert.equal(status.status, 200, status.text);

    const { NotificationRepository } = await import('../src/modules/notifications/notifications.repository.js');
    const notif = await waitFor(async () => {
      const rows = await NotificationRepository.findMany({ userId: user.id, type: 'call' });
      return rows.length ? rows[0] : null;
    }, 4000);
    assert.ok(notif, 'expected a call-type notification for the missed call');
    assert.match(notif.title, /Missed call/);
  });
});

describe('document upload hardening', () => {
  async function uploadBytes(token, name, type, bytes, fieldName = 'file') {
    const form = new FormData();
    form.append(fieldName, new Blob([bytes], { type }), name);
    const res = await fetch(`${h.base}/documents/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* ignore */
    }
    return { status: res.status, json };
  }

  it('rejects a file over the 25MB limit with 413, not a 500', async () => {
    const user = await h.newUser();
    const tooBig = new Uint8Array(25 * 1024 * 1024 + 1024);
    const res = await uploadBytes(user.token, 'huge.txt', 'text/plain', tooBig);
    assert.equal(res.status, 413);
    assert.equal(res.json?.error?.message, 'Uploaded file is too large');
  });

  it('rejects a multipart request sent under the wrong field name with 400, not a crash', async () => {
    const user = await h.newUser();
    const res = await uploadBytes(user.token, 'note.txt', 'text/plain', 'hello', 'document');
    assert.equal(res.status, 400);
  });

  it('a document belongs to its uploader: a second user cannot read it', async () => {
    const owner = await h.newUser();
    const stranger = await h.newUser();
    const upload = await h.api('POST', '/documents/upload', {
      token: owner.token,
      body: { name: 'Private note', content: 'Only the owner should be able to read this.' },
    });
    assert.equal(upload.status, 202);
    const id = upload.data._id;

    const own = await h.api('GET', `/documents/${id}`, { token: owner.token });
    assert.equal(own.status, 200);

    const other = await h.api('GET', `/documents/${id}`, { token: stranger.token });
    assert.equal(other.status, 404, 'a document must be invisible to a user who does not own it');
  });
});
