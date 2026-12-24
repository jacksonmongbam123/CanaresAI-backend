// "Cover my own number": the phone reports calls the user declined or did not
// answer on their own SIM, and the assistant rings the caller back — or lets
// the carrier-diverted call through. Runs against the real backend; Twilio's
// REST API is stubbed (a test cannot place a call), and the callback delay is
// stepped over by running the job directly instead of waiting two minutes.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { startHarness, waitFor } from './helpers/harness.js';

let h;
let logger;
let personalCallsService;
const placed = [];
let seq = 0;

before(async () => {
  h = await startHarness();
  ({ logger } = await import('../src/utils/logger.js'));
  ({ personalCallsService } = await import('../src/modules/personal-calls/services/personalCalls.service.js'));
  const { twilioRestAdapter } = await import('../src/services/telephony/twilioRest.adapter.js');
  twilioRestAdapter.createCall = async (args) => {
    placed.push(args);
    return { sid: `CApc${Date.now()}${seq++}`, status: 'queued' };
  };
});
after(async () => {
  await h.stop();
});

async function captureDevOtp(fn) {
  const original = logger.warn;
  let captured = null;
  logger.warn = (message, meta) => {
    const match = /code for .+ is (\d{6})/.exec(String(message));
    if (match) captured = match[1];
    return original(message, meta);
  };
  try {
    await fn();
  } finally {
    logger.warn = original;
  }
  assert.ok(captured, 'dev-mode code was logged');
  return captured;
}

const mobile = () => `+9198${String(10000000 + seq++).padStart(8, '0')}`;
const caller = () => `+9197${String(20000000 + seq++).padStart(8, '0')}`;

async function linkPhone(user, number) {
  const code = await captureDevOtp(async () => {
    const res = await h.api('POST', '/auth/phone/link/start', { token: user.token, body: { phoneNumber: number } });
    assert.equal(res.status, 200, JSON.stringify(res.error));
    assert.equal(res.data.devMode, true);
  });
  const res = await h.api('POST', '/auth/phone/link/verify', {
    token: user.token,
    body: { phoneNumber: number, code },
  });
  assert.equal(res.status, 200, JSON.stringify(res.error));
  return res.data.user;
}

/** An account with a confirmed mobile, an assistant number, cover switched on and a phone registered. */
async function coveredUser(settings = {}) {
  const user = await h.newUser();
  const own = mobile();
  await linkPhone(user, own);
  const assistant = `+1555300${String(seq++).padStart(4, '0')}`;
  await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: assistant } });
  const on = await h.api('PUT', '/personal-calls/settings', {
    token: user.token,
    body: { personalCallBackupEnabled: true, ...settings },
  });
  assert.equal(on.status, 200, JSON.stringify(on.error));
  const device = await h.api('POST', '/personal-calls/device', { token: user.token, body: { label: 'Pixel' } });
  assert.equal(device.status, 201);
  return { user, own, assistant, deviceToken: device.data.deviceToken };
}

function report(deviceToken, body) {
  return h.api('POST', '/personal-calls/device-events', {
    headers: { Authorization: `Bearer ${deviceToken}` },
    body: { eventId: crypto.randomUUID(), ...body },
  });
}

const notifications = async (user) =>
  (await h.api('GET', '/notifications', { token: user.token })).data.notifications;

describe('confirming a mobile number on a signed-in account', () => {
  it('puts the number on the account only after the code checks out', async () => {
    const user = await h.newUser();
    const number = mobile();
    const linked = await linkPhone(user, number);
    assert.equal(linked.phoneNumber, number);
    assert.equal(linked.phoneVerified, true);
    const me = await h.api('GET', '/auth/me', { token: user.token });
    assert.equal((me.data.user ?? me.data).phoneVerified, true);
  });

  it('reads a national-format number as Indian', async () => {
    const user = await h.newUser();
    const number = mobile();
    const linked = await linkPhone(user, `0${number.slice(3)}`);
    assert.equal(linked.phoneNumber, number);
  });

  it('rejects a wrong code and leaves the account unchanged', async () => {
    const user = await h.newUser();
    const number = mobile();
    await captureDevOtp(() =>
      h.api('POST', '/auth/phone/link/start', { token: user.token, body: { phoneNumber: number } })
    );
    const res = await h.api('POST', '/auth/phone/link/verify', {
      token: user.token,
      body: { phoneNumber: number, code: '000000' },
    });
    assert.equal(res.status, 400);
    const status = await h.api('GET', '/personal-calls/status', { token: user.token });
    assert.equal(status.data.phoneVerified, false);
  });

  it('will not take a number that belongs to another account', async () => {
    const first = await h.newUser();
    const second = await h.newUser();
    const number = mobile();
    await linkPhone(first, number);
    const res = await h.api('POST', '/auth/phone/link/start', { token: second.token, body: { phoneNumber: number } });
    assert.equal(res.status, 409);
  });

  it('does not accept a sign-in code as a link code', async () => {
    const user = await h.newUser();
    const number = mobile();
    const loginCode = await captureDevOtp(() =>
      h.api('POST', '/auth/phone/start', { body: { phoneNumber: number } })
    );
    const res = await h.api('POST', '/auth/phone/link/verify', {
      token: user.token,
      body: { phoneNumber: number, code: loginCode },
    });
    assert.equal(res.status, 400);
  });
});

describe('switching cover on', () => {
  it('needs a confirmed mobile number first', async () => {
    const user = await h.newUser();
    const on = await h.api('PUT', '/personal-calls/settings', {
      token: user.token,
      body: { personalCallBackupEnabled: true },
    });
    assert.equal(on.status, 409);
    const device = await h.api('POST', '/personal-calls/device', { token: user.token, body: {} });
    assert.equal(device.status, 409);
  });

  it('is off by default and reports its settings', async () => {
    const user = await h.newUser();
    const status = (await h.api('GET', '/personal-calls/status', { token: user.token })).data;
    assert.equal(status.settings.personalCallBackupEnabled, false);
    assert.equal(status.settings.missedCallbackDelaySeconds, 120);
    assert.equal(status.device, null);
  });

  it('rejects a report from an unknown device', async () => {
    const res = await report('pcd_' + 'a'.repeat(64), { type: 'missed', phoneNumber: caller() });
    assert.equal(res.status, 401);
  });

  it('registering again signs the previous phone out', async () => {
    const { user, deviceToken } = await coveredUser();
    await h.api('POST', '/personal-calls/device', { token: user.token, body: {} });
    const res = await report(deviceToken, { type: 'missed', phoneNumber: caller() });
    assert.equal(res.status, 401);
  });
});

describe('a call that was not answered', () => {
  it('is rung back after the delay, from the assistant number, saying whose call it returns', async () => {
    const { user, assistant, deviceToken } = await coveredUser();
    const from = caller();
    const before = placed.length;

    const res = await report(deviceToken, { type: 'missed', phoneNumber: from });
    assert.equal(res.status, 202, JSON.stringify(res.error));
    const event = res.data.event;
    assert.equal(event.callbackStatus, 'scheduled');
    const wait = new Date(event.callbackDueAt).getTime() - Date.now();
    assert.ok(wait > 110_000 && wait <= 120_000, `due in about two minutes, got ${wait}ms`);
    assert.equal(placed.length, before, 'nobody is rung before the delay is up');

    await personalCallsService.processCallbackJob({ eventId: event.id });
    assert.equal(placed.length, before + 1);
    assert.equal(placed.at(-1).to, from);
    assert.equal(placed.at(-1).from, assistant);

    const status = (await h.api('GET', '/personal-calls/status', { token: user.token })).data;
    const after = status.recentEvents.find((e) => e.id === event.id);
    assert.equal(after.callbackStatus, 'placed');

    const call = (await h.api('GET', '/calls', { token: user.token })).data.calls.find(
      (c) => String(c._id) === after.callbackCallId
    );
    assert.equal(call.purpose, 'missed_call_callback');
    const opening = await h.twilio('incoming', { CallSid: call.providerCallId, To: from, From: assistant });
    assert.ok(opening.text.includes('returning your call'), opening.text);
    assert.ok(opening.text.includes('Test User'));
    assert.ok(opening.text.includes('<Gather input="speech"'));

    const told = await waitFor(async () => (await notifications(user)).find((n) => n.title.startsWith('Calling back')));
    assert.ok(told, 'the user is told a callback went out');

    // Running the job a second time (a redelivery) must not ring them again.
    await personalCallsService.processCallbackJob({ eventId: event.id });
    assert.equal(placed.length, before + 1);
  });

  it('uses the delay the user chose', async () => {
    const { deviceToken } = await coveredUser({ missedCallbackDelaySeconds: 300 });
    const event = (await report(deviceToken, { type: 'missed', phoneNumber: caller() })).data.event;
    const wait = new Date(event.callbackDueAt).getTime() - Date.now();
    assert.ok(wait > 290_000 && wait <= 300_000);
  });

  it('acts on one report once, however often the phone retries it', async () => {
    const { deviceToken } = await coveredUser();
    const body = { eventId: crypto.randomUUID(), type: 'missed', phoneNumber: caller() };
    const first = await report(deviceToken, body);
    const second = await report(deviceToken, body);
    assert.equal(second.data.deduplicated, true);
    assert.equal(second.data.event.id, first.data.event.id);
  });

  it('is cancelled when the user rings the person back themselves', async () => {
    const { user, deviceToken } = await coveredUser();
    const from = caller();
    const before = placed.length;
    const event = (await report(deviceToken, { type: 'missed', phoneNumber: from })).data.event;
    // The phone's own call log writes the number without the country code.
    await report(deviceToken, { type: 'outgoing', phoneNumber: from.slice(3) });

    await personalCallsService.processCallbackJob({ eventId: event.id });
    assert.equal(placed.length, before, 'nobody is rung');
    const status = (await h.api('GET', '/personal-calls/status', { token: user.token })).data;
    const after = status.recentEvents.find((e) => e.id === event.id);
    assert.equal(after.callbackStatus, 'cancelled');
    assert.equal(after.callbackReason, 'user_called_back');
    assert.equal(status.recentEvents.length, 1, 'the call the user made is not kept');
  });

  it('does not keep calls the user answered or dialled', async () => {
    const { user, deviceToken } = await coveredUser();
    const answered = await report(deviceToken, { type: 'answered', phoneNumber: caller() });
    assert.equal(answered.status, 202);
    assert.equal(answered.data.event, null);
    await report(deviceToken, { type: 'outgoing', phoneNumber: caller() });
    const status = (await h.api('GET', '/personal-calls/status', { token: user.token })).data;
    assert.equal(status.recentEvents.length, 0);
    assert.ok(status.device.lastEventAt, 'the phone is still seen to be reporting');
  });

  it('does not queue a second callback while one is pending for the same caller', async () => {
    const { deviceToken } = await coveredUser();
    const from = caller();
    await report(deviceToken, { type: 'missed', phoneNumber: from });
    const again = (await report(deviceToken, { type: 'missed', phoneNumber: from })).data.event;
    assert.equal(again.callbackStatus, 'skipped');
    assert.equal(again.callbackReason, 'callback_already_pending');
  });
});

describe('a call the user declined', () => {
  it('is rung back within seconds when the carrier did not divert it', async () => {
    const { deviceToken } = await coveredUser();
    const from = caller();
    const before = placed.length;
    const event = (await report(deviceToken, { type: 'declined', phoneNumber: from })).data.event;
    assert.equal(event.callbackStatus, 'scheduled');
    const wait = new Date(event.callbackDueAt).getTime() - Date.now();
    assert.ok(wait > 10_000 && wait <= 20_000, `due within seconds, got ${wait}ms`);

    await personalCallsService.processCallbackJob({ eventId: event.id });
    assert.equal(placed.length, before + 1);
    assert.equal(placed.at(-1).to, from);
  });

  it('is left alone when the carrier diverted it and the assistant already answered', async () => {
    const { user, assistant, deviceToken } = await coveredUser();
    const from = caller();
    const before = placed.length;
    const event = (await report(deviceToken, { type: 'declined', phoneNumber: from })).data.event;

    // The diverted call reaching the assistant's number.
    const diverted = await h.twilio('incoming', { CallSid: `CAdiv${seq++}`, To: assistant, From: from });
    assert.ok(diverted.text.includes('<Gather'));

    await personalCallsService.processCallbackJob({ eventId: event.id });
    assert.equal(placed.length, before, 'no second call to someone already talking to the assistant');
    const status = (await h.api('GET', '/personal-calls/status', { token: user.token })).data;
    const after = status.recentEvents.find((e) => e.id === event.id);
    assert.equal(after.callbackStatus, 'skipped');
    assert.equal(after.callbackReason, 'answered_by_assistant');
  });
});

describe('calls that are never rung back', () => {
  const reasonFor = async (deviceToken, body) => {
    const event = (await report(deviceToken, body)).data.event;
    assert.equal(event.callbackStatus, 'skipped');
    return event.callbackReason;
  };

  it('when cover is off', async () => {
    const { user, deviceToken } = await coveredUser();
    await h.api('PUT', '/personal-calls/settings', { token: user.token, body: { personalCallBackupEnabled: false } });
    assert.equal(await reasonFor(deviceToken, { type: 'missed', phoneNumber: caller() }), 'backup_off');
  });

  it('when switching cover off cancels what was waiting', async () => {
    const { user, deviceToken } = await coveredUser();
    const before = placed.length;
    const event = (await report(deviceToken, { type: 'missed', phoneNumber: caller() })).data.event;
    await h.api('PUT', '/personal-calls/settings', { token: user.token, body: { personalCallBackupEnabled: false } });
    await personalCallsService.processCallbackJob({ eventId: event.id });
    assert.equal(placed.length, before);
  });

  it('when the caller withheld their number', async () => {
    const { deviceToken } = await coveredUser();
    assert.equal(await reasonFor(deviceToken, { type: 'missed', phoneNumber: '' }), 'no_caller_id');
  });

  it('when the contact is blocked', async () => {
    const { user, deviceToken } = await coveredUser();
    const from = caller();
    await h.api('POST', '/calls/contacts', {
      token: user.token,
      body: { name: 'Spam', phoneNumber: from, vipRouting: 'block' },
    });
    assert.equal(await reasonFor(deviceToken, { type: 'missed', phoneNumber: from }), 'blocked_contact');
  });

  it('when only contacts are rung back and this is not one', async () => {
    const { user, deviceToken } = await coveredUser({ callbackAudience: 'contacts_only' });
    assert.equal(await reasonFor(deviceToken, { type: 'missed', phoneNumber: caller() }), 'not_a_contact');

    const known = caller();
    // Saved the way a phone book has it; the call log reports it with +91.
    await h.api('POST', '/calls/contacts', { token: user.token, body: { name: 'Ramesh', phoneNumber: known.slice(3) } });
    const event = (await report(deviceToken, { type: 'missed', phoneNumber: known })).data.event;
    assert.equal(event.callbackStatus, 'scheduled');
  });

  it('when the report arrives long after the call', async () => {
    const { deviceToken } = await coveredUser();
    const reason = await reasonFor(deviceToken, {
      type: 'missed',
      phoneNumber: caller(),
      occurredAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    assert.equal(reason, 'reported_late');
  });

  it('when it is the user\'s own number', async () => {
    const { own, deviceToken } = await coveredUser();
    assert.equal(await reasonFor(deviceToken, { type: 'missed', phoneNumber: own }), 'own_number');
  });

  it('when a stranger calls from another country', async () => {
    const { user, deviceToken } = await coveredUser();
    assert.equal(await reasonFor(deviceToken, { type: 'missed', phoneNumber: '+882342012345' }), 'international_number');
    assert.equal(await reasonFor(deviceToken, { type: 'missed', phoneNumber: '+447911123456' }), 'international_number');

    // Someone the user knows abroad is still rung back.
    await h.api('POST', '/calls/contacts', { token: user.token, body: { name: 'Anil (Dubai)', phoneNumber: '+971501234567' } });
    const event = (await report(deviceToken, { type: 'missed', phoneNumber: '+971501234567' })).data.event;
    assert.equal(event.callbackStatus, 'scheduled');
  });

  it('when declined callbacks are switched off', async () => {
    const { deviceToken } = await coveredUser({ declinedCallbackEnabled: false });
    assert.equal(await reasonFor(deviceToken, { type: 'declined', phoneNumber: caller() }), 'declined_callback_off');
  });
});

describe('a diverted call on a shared assistant number', () => {
  const SHARED = '+15559990000';

  it('is answered for the account whose confirmed mobile it was diverted from', async () => {
    const user = await h.newUser();
    const own = mobile();
    await linkPhone(user, own);
    await h.api('PUT', '/personal-calls/settings', { token: user.token, body: { personalCallBackupEnabled: true } });

    const from = caller();
    const res = await h.twilio('incoming', {
      CallSid: `CAfwd${seq++}`,
      To: SHARED,
      From: from,
      // Carriers pass this in national format as often as not.
      ForwardedFrom: `0${own.slice(3)}`,
    });
    assert.ok(res.text.includes('<Gather input="speech"'), res.text);

    const call = (await h.api('GET', '/calls', { token: user.token })).data.calls[0];
    assert.equal(call.callerNumber, from);
    assert.equal(call.metadata.forwardedFrom, `0${own.slice(3)}`);
  });

  it('is not answered for an account that has not switched cover on', async () => {
    const user = await h.newUser();
    const own = mobile();
    await linkPhone(user, own);
    const res = await h.twilio('incoming', {
      CallSid: `CAfwd${seq++}`,
      To: SHARED,
      From: caller(),
      ForwardedFrom: own,
    });
    assert.ok(res.text.includes('not currently configured'));
  });
});
