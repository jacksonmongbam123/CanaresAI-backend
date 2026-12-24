/**
 * Phone-number helpers shared by anything that has to decide whether two
 * numbers written differently are the same line — "+91 94480 66046",
 * "09448066046" and "9448066046" all are.
 *
 * Deliberately small: no per-country metadata. CanaresAI's users are
 * India-based (see the User model's timezone default), so a bare national
 * number is read as Indian; anything else must arrive with its country code.
 */

const DEFAULT_COUNTRY_CODE = '91';

/**
 * Best-effort E.164 ("+919448066046"). Returns null for anything that cannot
 * be a dialable number: empty, a withheld/private caller id, a short code.
 */
export function normalizePhoneNumber(raw, defaultCountryCode = DEFAULT_COUNTRY_CODE) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;

  const hasPlus = text.startsWith('+');
  let digits = text.replace(/[^0-9]/g, '');
  if (!digits) return null;

  if (hasPlus) {
    // already international
  } else if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    // national trunk prefix: 09448066046
    digits = defaultCountryCode + digits.slice(1);
  } else if (digits.length === 10) {
    digits = defaultCountryCode + digits;
  }
  // else: taken as already carrying its country code (919448066046)

  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/**
 * For a number about to be dialled: normalises it, and repairs "+7204074692",
 * an Indian mobile typed with a plus but no 91. Ten digits in all is too short
 * for +7 (Russia) or the +8/+9 numbers it would otherwise be read as; +960
 * (Maldives) really is that long, so it is left alone. Falls back to the text
 * as given when it cannot be normalised, so Twilio reports the problem.
 */
export function toDialablePhoneNumber(raw) {
  const text = String(raw ?? '').trim();
  const digits = text.replace(/[^0-9]/g, '');
  if (text.startsWith('+') && digits.length === 10 && /^[789]/.test(digits) && !digits.startsWith('960')) {
    return `+${DEFAULT_COUNTRY_CODE}${digits}`;
  }
  return normalizePhoneNumber(text) ?? text;
}

/**
 * The country calling code of an E.164 number, as digits ("91" for
 * "+919448066046"). Assumes a ten-digit national number, which holds for
 * India (mobiles and landlines alike) and for +1; null when it cannot tell.
 */
export function countryCallingCode(e164) {
  const text = String(e164 ?? '');
  const digits = text.replace(/[^0-9]/g, '');
  if (!text.startsWith('+') || digits.length < 11) return null;
  return digits.slice(0, digits.length - 10);
}

export function isSameCountry(a, b) {
  const codeA = countryCallingCode(a);
  return Boolean(codeA) && codeA === countryCallingCode(b);
}

/** The last ten digits: what two spellings of one number always share. */
export function phoneMatchKey(raw) {
  const digits = String(raw ?? '').replace(/[^0-9]/g, '');
  return digits.length >= 8 ? digits.slice(-10) : null;
}

export function isSamePhoneNumber(a, b) {
  const keyA = phoneMatchKey(a);
  return Boolean(keyA) && keyA === phoneMatchKey(b);
}

/**
 * Every way a number may have been stored, most likely first — for looking a
 * user or contact up by a number that arrived in someone else's format
 * (Twilio's ForwardedFrom, an Android call log) without a regex query.
 */
export function phoneLookupCandidates(raw) {
  const normalized = normalizePhoneNumber(raw);
  const key = phoneMatchKey(raw);
  const out = [];
  const add = (value) => {
    if (value && !out.includes(value)) out.push(value);
  };
  add(normalized);
  add(String(raw ?? '').trim());
  if (normalized) add(normalized.slice(1));
  if (key && key.length === 10) {
    add(`+${DEFAULT_COUNTRY_CODE}${key}`);
    add(`${DEFAULT_COUNTRY_CODE}${key}`);
    add(`0${key}`);
    add(key);
  }
  return out;
}
