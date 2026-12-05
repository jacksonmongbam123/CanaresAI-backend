// Mirroring a reminder into Google Calendar: the shape sent to Google.
// Pure mapping, so no network, no Google account and no harness are involved.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mirrorPayload } from '../src/modules/reminders/services/reminders.service.js';

const base = {
  title: 'Send the QUICKAIR quote',
  scheduledAtUtc: '2026-12-09T10:30:00.000Z',
  timezone: 'Asia/Kolkata',
  recurrenceRule: 'none',
};

describe('reminder mirroring', () => {
  it('sends a timed 30-minute event with the reminder title', () => {
    const payload = mirrorPayload(base);
    assert.equal(payload.summary, 'Send the QUICKAIR quote');
    assert.equal(payload.start.dateTime, '2026-12-09T10:30:00.000Z');
    assert.equal(payload.end.dateTime, '2026-12-09T11:00:00.000Z');
    assert.equal(payload.start.timeZone, 'Asia/Kolkata');
  });

  it('marks the event as coming from the assistant', () => {
    assert.match(mirrorPayload(base).description, /CanaresAI/);
  });

  it('carries no recurrence for a one-off reminder', () => {
    assert.equal(mirrorPayload(base).recurrence, undefined);
  });

  it('maps each repeat option to the matching RRULE', () => {
    assert.deepEqual(mirrorPayload({ ...base, recurrenceRule: 'daily' }).recurrence, ['RRULE:FREQ=DAILY']);
    assert.deepEqual(mirrorPayload({ ...base, recurrenceRule: 'weekly' }).recurrence, ['RRULE:FREQ=WEEKLY']);
    assert.deepEqual(mirrorPayload({ ...base, recurrenceRule: 'monthly' }).recurrence, ['RRULE:FREQ=MONTHLY']);
  });

  it('falls back to UTC when the reminder carries no timezone', () => {
    const payload = mirrorPayload({ ...base, timezone: undefined });
    assert.equal(payload.start.timeZone, 'UTC');
  });

  it('keeps a midnight reminder timed rather than turning it all-day', () => {
    // Midnight to 00:30 is not a whole-day span, so it must not become a date-only event.
    const payload = mirrorPayload({ ...base, scheduledAtUtc: '2026-12-09T00:00:00.000Z' });
    assert.ok(payload.start.dateTime, 'expected a dateTime, not an all-day date');
    assert.equal(payload.end.dateTime, '2026-12-09T00:30:00.000Z');
  });
});
