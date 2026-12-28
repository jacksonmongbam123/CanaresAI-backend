// End-to-end tests: every request goes through the real HTTP server, middleware,
// services and background workers. Run with `npm test`.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import JSZip from 'jszip';
import { sleep, startHarness, waitFor } from './helpers/harness.js';

let h;
let admin;

before(async () => {
  h = await startHarness();
  admin = await h.newUser();
});

after(async () => {
  await h.stop();
});

const reminderNotices = async (token, title) =>
  (await h.api('GET', '/notifications', { token })).data.notifications.filter(
    (n) => n.type === 'reminder' && n.title.includes(title)
  );

describe('platform', () => {
  it('reports health', async () => {
    const res = await h.api('GET', '/health');
    assert.equal(res.status, 200);
    assert.equal(res.data.status, 'ok');
    assert.equal(res.data.dependencies.emailConfigured, true);
  });

  it('no longer serves backend source code', async () => {
    for (const route of ['files', 'file?path=src/app.js', 'bundle', 'download']) {
      assert.equal((await h.api('GET', `/architecture/${route}`)).status, 404, route);
    }
  });

  it('answers malformed JSON with 400, not 500', async () => {
    const res = await h.api('POST', '/auth/login', { raw: '{"email": "a@b.c", ' });
    assert.equal(res.status, 400);
    assert.equal(res.error.code, 'VALIDATION_ERROR');
  });

  it('rejects NoSQL operator keys in request bodies', async () => {
    const res = await h.api('POST', '/auth/login', { body: { email: { $ne: null }, password: 'x' } });
    assert.equal(res.status, 400);
  });

  it('requires a token on protected routes', async () => {
    assert.equal((await h.api('GET', '/users/profile')).status, 401);
  });
});

describe('auth and accounts', () => {
  it('makes the first account an admin', async () => {
    assert.equal(admin.status, 201);
    assert.equal(admin.role, 'admin');
  });

  // register() itself no longer emails a code — the frontend always lands a
  // fresh sign-up on verify-email immediately after, and that screen's own
  // mount effect is what calls resend-verification to send the first one.
  // Sending one from register() too used to mean two separate emails for a
  // single sign-up, with the second silently invalidating the first.
  it('emails a verification code on request and lets it verify the account', async () => {
    const resent = await h.api('POST', '/auth/resend-verification', { body: { email: admin.email } });
    assert.equal(resent.status, 200);
    const otp = resent.data.verificationHint.otpCode;
    const mail = await waitFor(() => h.smtp.messages.find((m) => m.to.includes(admin.email) && m.text.includes(otp)));
    assert.ok(mail, 'verification email was sent');
    const verified = await h.api('POST', '/auth/verify-email', { body: { email: admin.email, code: otp } });
    assert.equal(verified.status, 200);
    assert.equal(verified.data.verified, true);
  });

  it('rejects an unknown timezone', async () => {
    const res = await h.api('POST', '/auth/register', {
      body: { email: 'tz@example.com', password: 'ChangeMe#12345', name: 'Tz Test', timezone: 'IST+5' },
    });
    assert.equal(res.status, 400);
  });

  it('resets a password by email and revokes old sessions', async () => {
    const user = await h.newUser();
    const forgot = await h.api('POST', '/auth/forgot-password', { body: { email: user.email } });
    const token = forgot.data.resetHint.token;
    const mail = await waitFor(() => h.smtp.messages.find((m) => m.to.includes(user.email) && m.text.includes(token)));
    assert.ok(mail, 'reset email contains the token');

    const reset = await h.api('POST', '/auth/reset-password', { body: { token, newPassword: 'NewPassword#999' } });
    assert.equal(reset.status, 200);
    assert.equal((await h.api('GET', '/auth/me', { token: user.token })).status, 401);
    const login = await h.api('POST', '/auth/login', { body: { email: user.email, password: 'NewPassword#999' } });
    assert.equal(login.status, 200);
  });

  it('rotates refresh tokens and revokes the session when a used one comes back', async () => {
    const user = await h.newUser();
    const first = await h.api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } });
    assert.equal(first.status, 200);
    const second = await h.api('POST', '/auth/refresh', { body: { refreshToken: first.data.refreshToken } });
    assert.equal(second.status, 200);
    const reuse = await h.api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } });
    assert.equal(reuse.status, 401);
    assert.equal((await h.api('GET', '/auth/me', { token: second.data.accessToken })).status, 401);
  });

  it('keeps the person signed in when a refresh answer was lost', async () => {
    const user = await h.newUser();
    const lost = await h.api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } });
    const again = await h.api('POST', '/auth/refresh', { body: { refreshToken: user.refreshToken } });
    assert.equal(again.status, 200);
    assert.equal((await h.api('GET', '/auth/me', { token: again.data.accessToken })).status, 200);
    // The one that never arrived is dead, and using it ends the session.
    const stray = await h.api('POST', '/auth/refresh', { body: { refreshToken: lost.data.refreshToken } });
    assert.equal(stray.status, 401);
    assert.equal((await h.api('GET', '/auth/me', { token: again.data.accessToken })).status, 401);
  });

  it('frees the email address when an account is deleted', async () => {
    const user = await h.newUser();
    assert.equal((await h.api('DELETE', '/users/account', { token: user.token })).status, 200);
    assert.equal((await h.api('GET', '/auth/me', { token: user.token })).status, 401);
    const again = await h.api('POST', '/auth/register', {
      body: { email: user.email, password: 'ChangeMe#12345', name: 'Back Again' },
    });
    assert.equal(again.status, 201);
  });

  it('stops an admin from locking themselves out, but lets them suspend others', async () => {
    const self = await h.api('PATCH', `/admin/users/${admin.id}`, { token: admin.token, body: { status: 'suspended' } });
    assert.equal(self.status, 400);
    const demote = await h.api('PATCH', `/admin/users/${admin.id}`, {
      token: admin.token,
      body: { status: 'active', role: 'user' },
    });
    assert.equal(demote.status, 400);

    const other = await h.newUser();
    assert.equal((await h.api('GET', '/admin/metrics', { token: other.token })).status, 403);
    const suspend = await h.api('PATCH', `/admin/users/${other.id}`, { token: admin.token, body: { status: 'suspended' } });
    assert.equal(suspend.status, 200);
    assert.equal((await h.api('GET', '/auth/me', { token: other.token })).status, 401);
  });
});

describe('reminders', () => {
  it('fires a rescheduled reminder once, at the new time, and emails it', async () => {
    const user = await h.newUser();
    const created = await h.api('POST', '/reminders', {
      token: user.token,
      body: { title: 'Moved reminder', scheduledAtUtc: new Date(Date.now() + 400).toISOString(), timezone: 'Asia/Kolkata' },
    });
    assert.equal(created.status, 201);
    const moved = await h.api('PUT', `/reminders/${created.data._id}`, {
      token: user.token,
      body: { scheduledAtUtc: new Date(Date.now() + 1500).toISOString() },
    });
    assert.equal(moved.status, 200);

    await sleep(900);
    assert.equal((await reminderNotices(user.token, 'Moved reminder')).length, 0, 'old time must not fire');
    await waitFor(async () => (await reminderNotices(user.token, 'Moved reminder')).length === 1, 4000);
    await sleep(300);
    assert.equal((await reminderNotices(user.token, 'Moved reminder')).length, 1, 'fires exactly once');

    const mail = await waitFor(() =>
      h.smtp.messages.find((m) => m.to.includes(user.email) && m.text.includes('Reminder: Moved reminder'))
    );
    assert.ok(mail, 'notification email was sent');
  });

  it('asks the device to set a native alarm when a reminder is created, and again when it is rescheduled', async () => {
    const user = await h.newUser();
    const nativeAlarmNotices = async () =>
      (await h.api('GET', '/notifications', { token: user.token })).data.notifications.filter(
        (n) => n.type === 'reminder_created'
      );

    const scheduledAtUtc = new Date(Date.now() + 3_600_000).toISOString();
    const created = await h.api('POST', '/reminders', {
      token: user.token,
      body: { title: 'Call Ramji', scheduledAtUtc, timezone: 'Asia/Kolkata' },
    });
    assert.equal(created.status, 201);

    const afterCreate = await nativeAlarmNotices();
    assert.equal(afterCreate.length, 1, 'one native-alarm notice right after creation');
    assert.equal(afterCreate[0].metadata.reminderId, created.data._id);
    assert.equal(afterCreate[0].metadata.title, 'Call Ramji');
    assert.equal(afterCreate[0].metadata.scheduledAtUtc, new Date(scheduledAtUtc).toISOString());
    assert.equal(afterCreate[0].metadata.timezone, 'Asia/Kolkata');
    assert.equal(afterCreate[0].metadata.recurrenceRule, 'none');
    // Must stay distinct from the "it's now due" notification type, or a
    // title/body match could double-count one reminder as two notices.
    assert.equal((await reminderNotices(user.token, 'Call Ramji')).length, 0);

    const rescheduledAt = new Date(Date.now() + 7_200_000).toISOString();
    const moved = await h.api('PUT', `/reminders/${created.data._id}`, {
      token: user.token,
      body: { scheduledAtUtc: rescheduledAt },
    });
    assert.equal(moved.status, 200);

    const afterReschedule = await nativeAlarmNotices();
    assert.equal(afterReschedule.length, 2, 'rescheduling asks for a fresh native alarm too');
    assert.equal(afterReschedule[0].metadata.scheduledAtUtc, new Date(rescheduledAt).toISOString());

    // A no-op update (nothing about the schedule changed) must not nag the
    // device with another alarm request.
    await h.api('PUT', `/reminders/${created.data._id}`, { token: user.token, body: { title: 'Call Ramji today' } });
    assert.equal((await nativeAlarmNotices()).length, 2, 'an unrelated edit does not request another native alarm');
  });

  it('does not fire a reminder that was completed first', async () => {
    const user = await h.newUser();
    const created = await h.api('POST', '/reminders', {
      token: user.token,
      body: { title: 'Done early', scheduledAtUtc: new Date(Date.now() + 500).toISOString() },
    });
    assert.equal((await h.api('PATCH', `/reminders/${created.data._id}/complete`, { token: user.token })).status, 200);
    await sleep(1000);
    assert.equal((await reminderNotices(user.token, 'Done early')).length, 0);
  });

  it('catches a recurring reminder up to the next future date after downtime', async () => {
    const user = await h.newUser();
    const created = await h.api('POST', '/reminders', {
      token: user.token,
      body: {
        title: 'Daily standup',
        scheduledAtUtc: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
        recurrenceRule: 'daily',
      },
    });
    await waitFor(async () => (await reminderNotices(user.token, 'Daily standup')).length >= 1);
    await sleep(500);
    assert.equal((await reminderNotices(user.token, 'Daily standup')).length, 1, 'missed days are not replayed');
    const detail = await h.api('GET', `/reminders/${created.data._id}`, { token: user.token });
    assert.ok(new Date(detail.data.reminder.scheduledAtUtc).getTime() > Date.now());
    assert.equal(detail.data.reminder.status, 'scheduled');
  });

  it('parses natural language into a reminder draft', async () => {
    const user = await h.newUser();
    const res = await h.api('POST', '/reminders/parse', {
      token: user.token,
      body: { text: 'Remind me to call the supplier tomorrow at 10 AM' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.timezone, 'Asia/Kolkata');
    assert.ok(new Date(res.data.scheduledAtUtc).getTime() > Date.now());
  });
});

describe('calls', () => {
  it('returns the newest summary after the analysis is re-run', async () => {
    const user = await h.newUser();
    const sim = await h.api('POST', '/calls/simulate', {
      token: user.token,
      body: { callerNumber: '+911234567890', utterance: 'Please take a message for the owner.' },
    });
    assert.equal(sim.status, 201);
    const callId = sim.data.call._id;
    await waitFor(async () => (await h.api('GET', `/calls/${callId}/summary`, { token: user.token })).data.summary);
    assert.equal((await h.api('POST', `/calls/${callId}/summarize`, { token: user.token })).status, 202);
    const latest = await waitFor(async () => {
      const s = (await h.api('GET', `/calls/${callId}/summary`, { token: user.token })).data.summary;
      return s && s.analysisVersion > 1 ? s : null;
    });
    assert.ok(latest, 'summary endpoint returns the re-run version');
  });

  it('survives an unusable date from the AI model', async () => {
    const user = await h.newUser();
    const sim = await h.api('POST', '/calls/simulate', {
      token: user.token,
      body: { callerNumber: '+911234567890', utterance: 'BADDATE can I book a meeting?' },
    });
    assert.equal(sim.status, 201);
    assert.equal(sim.data.smartAssist.policy.status, 'executed');
  });

  it('rejects unsigned Twilio webhooks', async () => {
    const res = await h.twilio('incoming', { CallSid: 'CAunsigned', To: '+15550000000', From: '+911111111111' }, { signed: false });
    assert.equal(res.status, 401);
  });

  it('records, stores, transcribes and summarises a real inbound call', async () => {
    const user = await h.newUser();
    const number = '+15550009001';
    await h.api('PUT', '/call-settings', {
      token: user.token,
      body: { assignedPhoneNumber: number, conversationMode: false },
    });

    const incoming = await h.twilio('incoming', { CallSid: 'CAreal1', To: number, From: '+919999900001' });
    assert.equal(incoming.status, 200);
    assert.ok(incoming.text.includes('<Record'), 'caller is recorded');
    assert.ok(
      incoming.text.includes(`recordingStatusCallback="${h.base}/webhooks/telephony/recording"`),
      'Twilio is told where to report the recording'
    );

    const recording = await h.twilio('recording', {
      CallSid: 'CAreal1',
      RecordingUrl: `${h.gemini.url}/recordings/RE123`,
      RecordingStatus: 'completed',
    });
    assert.equal(recording.status, 200);

    const calls = (await h.api('GET', '/calls', { token: user.token })).data.calls;
    const callId = calls[0]._id;
    const detail = await waitFor(async () => {
      const d = (await h.api('GET', `/calls/${callId}`, { token: user.token })).data;
      return d.transcript && d.summary ? d : null;
    });
    assert.ok(detail, 'transcript and summary were produced');
    assert.ok(detail.transcript.rawText.includes('call me back'));
    assert.ok(detail.call.recordingStorageKey.startsWith('recordings/'));
    assert.equal(detail.call.status, 'completed');
    assert.ok(h.gemini.calls.some((c) => c.kind === 'recording' && c.authorized), 'download used Twilio credentials');

    // A later provider transcription replaces the text instead of adding a second transcript
    await h.twilio('transcription', { CallSid: 'CAreal1', TranscriptionText: 'Updated transcript text.' });
    const after = (await h.api('GET', `/calls/${callId}/transcript`, { token: user.token })).data.transcript;
    assert.equal(after.rawText, 'Updated transcript text.');
  });

  it('refuses recording links that do not point at Twilio', async () => {
    const user = await h.newUser();
    const number = '+15550009002';
    await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: number } });
    await h.twilio('incoming', { CallSid: 'CAevil', To: number, From: '+919999900002' });
    const res = await h.twilio('recording', { CallSid: 'CAevil', RecordingUrl: 'https://evil.example.com/steal' });
    assert.equal(res.status, 400);
  });

  it('applies contact routing, the assistant switch and call status', async () => {
    const user = await h.newUser();
    const number = '+15550009003';
    await h.api('PUT', '/call-settings', { token: user.token, body: { assignedPhoneNumber: number } });
    await h.api('POST', '/calls/contacts', {
      token: user.token,
      body: { name: 'Spammer', phoneNumber: '+910000000001', vipRouting: 'block' },
    });
    const blocked = await h.twilio('incoming', { CallSid: 'CAblock', To: number, From: '+910000000001' });
    assert.ok(blocked.text.includes('<Reject'));

    await h.api('PUT', '/call-settings', { token: user.token, body: { assistantEnabled: false } });
    const off = await h.twilio('incoming', { CallSid: 'CAoff', To: number, From: '+910000000002' });
    assert.ok(off.text.includes('<Hangup'));

    await h.api('PUT', '/call-settings', { token: user.token, body: { fallbackNumber: '+15550001234' } });
    const forwarded = await h.twilio('incoming', { CallSid: 'CAfwd', To: number, From: '+910000000003' });
    assert.ok(forwarded.text.includes('<Dial>+15550001234</Dial>'));

    await h.api('PUT', '/call-settings', { token: user.token, body: { assistantEnabled: true } });
    await h.twilio('incoming', { CallSid: 'CAcancel', To: number, From: '+910000000004' });
    await h.twilio('status', { CallSid: 'CAcancel', CallStatus: 'canceled' });
    const calls = (await h.api('GET', '/calls', { token: user.token })).data.calls;
    assert.equal(calls.find((c) => c.providerCallId === 'CAcancel').status, 'failed');
  });
});

describe('documents, chat and OCR', () => {
  async function uploadFile(token, name, type, bytes) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type }), name);
    const res = await fetch(`${h.base}/documents/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    return { status: res.status, json: await res.json() };
  }

  const completed = (token, id) =>
    waitFor(async () => {
      const d = (await h.api('GET', `/documents/${id}`, { token })).data;
      return d.document.status === 'completed' || d.document.status === 'failed' ? d : null;
    });

  it('processes a text document and answers questions about it with sources', async () => {
    const user = await h.newUser();
    const upload = await h.api('POST', '/documents/upload', {
      token: user.token,
      body: { name: 'Piping note', content: 'Modular aluminium piping carries compressed air with low pressure drop.' },
    });
    assert.equal(upload.status, 202);
    const id = upload.data._id;
    assert.equal((await completed(user.token, id)).document.status, 'completed');
    await waitFor(async () => (await h.api('GET', `/documents/${id}/status`, { token: user.token })).data.chunkCount > 0);

    const chat = await h.api('POST', '/document-chats', { token: user.token, body: { documentIds: [id, id] } });
    assert.equal(chat.status, 201, 'duplicate ids are tolerated');
    const answer = await h.api('POST', `/document-chats/${chat.data._id}/messages`, {
      token: user.token,
      body: { question: 'What does the aluminium piping carry?' },
    });
    assert.equal(answer.status, 201);
    assert.ok(answer.data.assistantMessage.sources.length >= 1);
    assert.ok(answer.data.assistantMessage.content.length > 0);
  });

  it('reads Word files locally instead of sending them to the AI model', async () => {
    const user = await h.newUser();
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
    zip.file(
      'word/document.xml',
      '<w:document><w:body><w:p><w:r><w:t>Hello Word text &amp; more</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>'
    );
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const upload = await uploadFile(user.token, 'quote.docx', 'application/octet-stream', bytes);
    assert.equal(upload.status, 202);
    const done = await completed(user.token, upload.json.data._id);
    assert.equal(done.document.status, 'completed', done.document.errorMessage || '');
    assert.equal(done.document.extractionMethod, 'docx_xml_text');
    assert.ok(done.pages[0].text.includes('Hello Word text & more'));
    assert.ok(done.pages[0].text.includes('Second paragraph'));
  });

  it('accepts Markdown sent as a generic binary type and rejects unsupported files', async () => {
    const user = await h.newUser();
    const md = await uploadFile(user.token, 'notes.md', 'application/octet-stream', '# Title\n\nSome notes.');
    assert.equal(md.status, 202);
    assert.equal(md.json.data.mimeType, 'text/markdown');
    const exe = await uploadFile(user.token, 'tool.exe', 'application/octet-stream', 'MZ binary');
    assert.equal(exe.status, 400);
  });

  it('extracts text from an image', async () => {
    const user = await h.newUser();
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const upload = await h.api('POST', '/ocr/upload', { token: user.token, body: { mimeType: 'image/png', base64Data: png } });
    assert.equal(upload.status, 202);
    const job = await waitFor(async () => {
      const d = (await h.api('GET', `/ocr/${upload.data._id}`, { token: user.token })).data;
      return d.job.status === 'completed' ? d : null;
    });
    assert.ok(job, 'OCR job completed');
    assert.ok(job.result.extractedText.length > 0);
  });
});

describe('calendar and subscriptions', () => {
  it('validates event times and reports conflicts', async () => {
    const user = await h.newUser();
    const body = { title: 'Review', startAt: '2027-01-10T09:00:00Z', endAt: '2027-01-10T10:00:00Z' };
    assert.equal(
      (await h.api('POST', '/calendar/events', { token: user.token, body: { ...body, endAt: '2027-01-10T08:00:00Z' } })).status,
      400
    );
    assert.equal((await h.api('POST', '/calendar/events', { token: user.token, body })).status, 201);
    const second = await h.api('POST', '/calendar/events', { token: user.token, body: { ...body, title: 'Clash' } });
    assert.equal(second.data.conflicts.length, 1);
  });

  it('syncs Google Calendar across pages, handles deletions and an expired sync token', async () => {
    const user = await h.newUser();
    const { CalendarConnectionRepository, CalendarEventRepository } = await import(
      '../src/modules/calendar/calendar.repository.js'
    );
    const { processCalendarSyncJob } = await import('../src/workers/calendar-sync.worker.js');
    const { encryptSensitiveText } = await import('../src/utils/crypto.js');

    const conn = await CalendarConnectionRepository.create({
      userId: user.id,
      provider: 'google',
      accountEmail: null,
      encryptedRefreshToken: encryptSensitiveText('refresh-token'),
      accessToken: 'access-token',
      accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      syncToken: 'expired-token',
      status: 'active',
      lastSyncedAt: null,
    });
    await CalendarEventRepository.create({
      userId: user.id,
      title: 'Deleted in Google',
      description: '',
      startAt: '2027-02-01T09:00:00.000Z',
      endAt: '2027-02-01T10:00:00.000Z',
      timezone: 'UTC',
      source: 'google',
      externalEventId: 'gone',
      recurrenceRule: null,
      exceptions: [],
      status: 'confirmed',
    });

    const event = (id) => ({
      id,
      status: 'confirmed',
      summary: `Event ${id}`,
      start: { dateTime: '2027-02-02T09:00:00Z' },
      end: { dateTime: '2027-02-02T10:00:00Z' },
    });
    const realFetch = globalThis.fetch;
    const requested = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== 'www.googleapis.com') return realFetch(input, init);
      requested.push(url.search);
      const reply = (status, body) => new Response(JSON.stringify(body), { status });
      if (url.searchParams.get('syncToken') === 'expired-token') return reply(410, { error: 'gone' });
      if (!url.searchParams.get('pageToken')) return reply(200, { items: [event('e1')], nextPageToken: 'page2' });
      return reply(200, { items: [{ id: 'gone', status: 'cancelled' }, event('e2')], nextSyncToken: 'fresh-token' });
    };
    try {
      await processCalendarSyncJob({ userId: user.id, connectionId: String(conn._id) });
    } finally {
      globalThis.fetch = realFetch;
    }

    assert.equal(requested.length, 3, 'one expired attempt, then two pages');
    const events = (await h.api('GET', '/calendar/events', { token: user.token })).data.events;
    assert.ok(events.find((e) => e.externalEventId === 'e1'));
    assert.ok(events.find((e) => e.externalEventId === 'e2'), 'second page was read');
    assert.equal(events.find((e) => e.externalEventId === 'gone').status, 'cancelled');
    const saved = await CalendarConnectionRepository.findById(String(conn._id));
    assert.equal(saved.syncToken, 'fresh-token');
  });

  it('builds a Google consent link with the configured callback', async () => {
    const user = await h.newUser();
    const res = await h.api('GET', '/calendar/google/connect', { token: user.token });
    assert.equal(res.status, 200);
    assert.ok(res.data.authUrl.includes(encodeURIComponent('/api/v1/calendar/google/callback')));
  });

  it('lists plans and changes plan outside production', async () => {
    const user = await h.newUser();
    assert.equal((await h.api('GET', '/subscriptions/plans')).data.plans.length, 3);
    const res = await h.api('POST', '/subscriptions/change-plan', { token: user.token, body: { planId: 'pro' } });
    assert.equal(res.status, 200);
    assert.equal(res.data.subscription.planId, 'pro');
  });
});

describe('MongoDB schema audit', () => {
  it('every record written or queried above fits the MongoDB schemas', () => {
    assert.deepEqual(h.schemaViolations, []);
  });
});
