// After reading web results the assistant still dials the user's own people without asking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CallContactRepository } from '../src/modules/calls/calls.repository.js';
import { requiresApproval } from '../src/services/agent/policy.js';
import { isUsersOwnRecipient } from '../src/services/agent/recipient.js';

test('saved contacts and typed numbers are the user\'s own; other numbers are not', async () => {
  const userId = '64b000000000000000000001';
  const contact = await CallContactRepository.create({ userId, name: 'Dr Sunitha', phoneNumber: '+917204074692' });

  assert.ok(await isUsersOwnRecipient(userId, 'book it', { clinicPhoneNumber: '7204074692' }));
  assert.ok(await isUsersOwnRecipient(userId, 'book it', { contactId: String(contact._id) }));
  assert.ok(await isUsersOwnRecipient(userId, 'call +91 80123 45678', { phoneNumber: '+918012345678' }));
  assert.ok(!(await isUsersOwnRecipient(userId, 'find a dentist', { clinicPhoneNumber: '+918099999999' })));
  assert.ok(!(await isUsersOwnRecipient('64b000000000000000000002', 'x', { to: '+917204074692' })));
});

test('a tainted run skips approval only for the user\'s own recipient', () => {
  const base = { risk: 'sensitive', direct: true, tainted: true, autonomy: 'ask_sensitive', writeCountThisRun: 0 };
  assert.equal(requiresApproval({ ...base, knownRecipient: true }).approval, false);
  assert.equal(requiresApproval(base).approval, true);
  assert.equal(requiresApproval({ ...base, knownRecipient: true, autonomy: 'ask_all' }).approval, true);
  assert.equal(requiresApproval({ ...base, knownRecipient: true, direct: false }).approval, true);
});
