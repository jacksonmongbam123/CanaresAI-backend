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
