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
