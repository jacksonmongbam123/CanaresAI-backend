import { z } from 'zod';
import { registerTool } from '../registry.js';
import { callsService } from '../../../modules/calls/services/calls.service.js';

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
 * in-app Contacts list does — same records, same per-user scoping.
 */
export function registerContactsTools() {
  registerTool({
    name: 'contacts.list',
    specialist: 'communication',
    description:
      "List the user's saved contacts (name, phone number, id) — from the phone's own address book if synced in, or added by hand on the Calls tab's Contacts list. Call this FIRST whenever the user names a person rather than giving a phone number directly (e.g. \"call Bikram\", \"WhatsApp my wife\", \"text Dolly\") — match the name against this list (allow for partial, fuzzy, or first-name-only matches, same as a human would) to get the phoneNumber (and, for calls.place_call, the contactId) before calling calls.place_call, sms.send or whatsapp.send_message. If nothing matches closely, ask the user for the number instead of guessing.",
    risk: 'read',
    idempotent: true,
    args: z.object({}),
    async handler(ctx) {
      const contacts = await callsService.listContacts(ctx.userId);
      return contacts.map((c) => ({
        id: String(c._id),
        name: c.name,
        phoneNumber: c.phoneNumber,
      }));
    },
    summarize(result) {
      return `Found ${result.length} saved contact(s).`;
    },
  });
}
