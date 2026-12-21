import { z } from 'zod';
import { registerTool } from '../registry.js';
import { callsService } from '../../../modules/calls/services/calls.service.js';

// Hard cap on how many contacts ever go back to the model in one call. Users with a
// phone's address book synced in can easily have 100-200+ saved contacts (confirmed:
// one real account hit exactly 200) — returning all of them blew past this backend's
// own model-call token budget (Groq: "Request too large ... Limit 8000, Requested
// 8069") the very first time a user with a large contact list asked to call someone
// by name. No single lookup legitimately needs more than a handful of candidates.
const MAX_RESULTS = 15;

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/** Partial/fuzzy name match: handles substrings either direction ("bikram" vs
 *  "Bikram Singha"), names with no space matching ones with one ("bikramsingha" vs
 *  "Bikram Singha"), and matching on any one word (first-name-only, "Dolly" vs
 *  "Dolly Rupali"). */
function matchesQuery(contactName, query) {
  const nq = normalize(query);
  if (!nq) return true;
  const nc = normalize(contactName);
  if (nc.includes(nq) || nq.includes(nc)) return true;
  const qWords = query.toLowerCase().split(/\s+/).filter(Boolean);
  const cWords = String(contactName || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return qWords.some((qw) => cWords.some((cw) => cw.includes(qw) || qw.includes(cw)));
}

/**
 * The missing piece behind "call/text/WhatsApp <name>" never resolving:
 * calls.place_call, sms.send and whatsapp.send_message all only accept a
 * phoneNumber (or, for calls, a contactId already in hand) — none of them
 * could look a name up. The model had no tool at all for the user's own
 * saved Contacts (synced from their phone or added by hand on the Calls
 * tab's Contacts list), so a request naming a person rather than a number
 * always dead-ended in "please give me a phone number or contact ID".
 *
 * This is read-only and reuses callsService.listContacts exactly as the
 * in-app Contacts list does — same records, same per-user scoping. The
 * matching itself happens here, server-side, rather than handing the whole
 * list to the model to eyeball — see MAX_RESULTS above for why that matters.
 */
export function registerContactsTools() {
  registerTool({
    name: 'contacts.list',
    specialist: 'communication',
    description:
      "Find the user's saved contact(s) by name (name, phone number, id) — from the phone's own address book if synced in, or added by hand on the Calls tab's " +
      'Contacts list. Call this FIRST whenever the user names a person rather than giving a phone number directly (e.g. "call Bikram", "WhatsApp my wife", ' +
      '"text Dolly") — ALWAYS pass the name as `query`; this does partial/fuzzy/first-name-only matching itself and returns only the closest matches ' +
      `(at most ${MAX_RESULTS}), never the user's entire contact list, which can be in the hundreds. Use the result to get the phoneNumber (and, for ` +
      'calls.place_call, the contactId) before calling calls.place_call, sms.send or whatsapp.send_message. If nothing matches, or several different ' +
      'people match equally well, ask the user to confirm rather than guessing.',
    risk: 'read',
    idempotent: true,
    args: z.object({
      query: z
        .string()
        .max(100)
        .optional()
        .describe('The name (or part of it) to search for — e.g. "Bikram" or "Dolly". Always pass this when resolving a named person.'),
    }),
    async handler(ctx, args) {
      const contacts = await callsService.listContacts(ctx.userId);
      const query = args?.query?.trim();
      const matched = query ? contacts.filter((c) => matchesQuery(c.name, query)) : contacts;
      const truncated = matched.length > MAX_RESULTS;
      return {
        contacts: matched.slice(0, MAX_RESULTS).map((c) => ({ id: String(c._id), name: c.name, phoneNumber: c.phoneNumber })),
        totalMatched: matched.length,
        totalSavedContacts: contacts.length,
        truncated,
      };
    },
    summarize(result) {
      if (result.contacts.length === 0) return `No saved contact matched (out of ${result.totalSavedContacts} total).`;
      const more = result.truncated ? `, showing top ${result.contacts.length}` : '';
      return `Found ${result.totalMatched} matching contact(s)${more}.`;
    },
  });
}
