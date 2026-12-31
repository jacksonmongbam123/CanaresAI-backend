import { z } from 'zod';

export function isValidTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** IANA timezone name such as "Asia/Kolkata". Rejects free text like "IST+5". */
export const timezoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidTimezone, { message: 'Unknown timezone. Use an IANA name such as Asia/Kolkata.' });

/** "3:45 PM" in the given IANA timezone — shared by every worker that puts an
 *  event's start time in a notification, so they all read the same way. */
export function formatClockTime(startAt, timezone) {
  const date = new Date(startAt);
  try {
    return date.toLocaleString('en-US', { timeZone: timezone || 'UTC', hour: 'numeric', minute: '2-digit' });
  } catch {
    return date.toLocaleString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });
  }
}

/** "14:07" — the 24h clock time right now in the given IANA timezone, for
 *  comparing against a stored "HH:mm" preference (e.g. morning briefing,
 *  quiet hours). Falls back to UTC for an unknown/empty timezone name. */
export function localClockHHmm(timezone, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
    return `${hour}:${minute}`;
  } catch {
    return localClockHHmm('UTC', now);
  }
}

/** "2026-12-17" — today's calendar date in the given IANA timezone, used to
 *  dedupe a once-a-day send (a person's "today" doesn't line up with UTC's). */
export function localDateYMD(timezone, now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(now);
  } catch {
    return localDateYMD('UTC', now);
  }
}

/**
 * Minutes the given IANA zone is ahead of UTC at this instant (negative for
 * zones behind UTC). Reads the zone's own wall-clock date/time via
 * formatToParts and compares it to the real UTC instant — deliberately NOT
 * `new Date(x.toLocaleString(...))`, which silently re-interprets that string
 * in the server process's own system timezone (wrong everywhere the server
 * doesn't happen to run as UTC).
 */
function tzOffsetMinutes(timezone, now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(now)
      .reduce((acc, p) => {
        if (p.type !== 'literal') acc[p.type] = p.value;
        return acc;
      }, {});
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second)
    );
    return (asUtc - now.getTime()) / 60_000;
  } catch {
    return 0;
  }
}

/** The UTC instant of a wall-clock date ("2027-01-05") and time ("07:30") in the given zone. */
export function localDateTimeToUtc(ymd, hhmm, timezone) {
  const asUtc = new Date(`${ymd}T${hhmm}:00Z`);
  return new Date(asUtc.getTime() - Math.round(tzOffsetMinutes(timezone, asUtc)) * 60_000);
}

/** Start and end of "today" (the given IANA timezone's calendar day),
 *  expressed as UTC Date instants — for querying records whose own timestamp
 *  is stored in UTC against a person's local day. */
export function localDayBoundsUtc(timezone, now = new Date()) {
  const ymd = localDateYMD(timezone, now);
  const offsetMs = tzOffsetMinutes(timezone, now) * 60_000;
  const start = new Date(new Date(`${ymd}T00:00:00Z`).getTime() - offsetMs);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}
