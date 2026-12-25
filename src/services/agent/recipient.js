import { CallContactRepository } from '../../modules/calls/calls.repository.js';

// The last ten digits, so +91 98765 43210 and 9876543210 are the same person
const tail = (value) => String(value ?? '').replace(/\D/g, '').slice(-10);

/**
 * True when the number about to be called or messaged is one the user chose: saved in
 * their contacts, or written in their own request. A number that only turned up in web
 * results, a document or a transcript is not, and still needs approval.
 */
export async function isUsersOwnRecipient(userId, goal, args = {}) {
  const number = args.phoneNumber || args.clinicPhoneNumber || args.to;
  if (args.contactId) {
    // The contact is what gets dialled (see calls.service.js), whatever else was passed
    return Boolean(await CallContactRepository.findOne({ _id: args.contactId, userId }));
  }
  const wanted = tail(number);
  if (wanted.length < 10) return false;
  const typed = String(goal ?? '').match(/\+?\d[\d ()-]{8,}\d/g) || [];
  if (typed.some((t) => tail(t) === wanted)) return true;
  const contacts = await CallContactRepository.findMany({ userId }, { limit: 2000 });
  return contacts.some((c) => tail(c.phoneNumber) === wanted);
}
