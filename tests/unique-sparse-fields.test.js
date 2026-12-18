// A sparse unique index only skips documents in which the field is missing. A
// stored `null` is indexed like any other value, so a unique sparse field that
// defaults to null lets exactly one document through and refuses the rest as
// duplicates. The in-memory store these tests otherwise run on enforces no
// indexes at all, so this is checked where it can be: on what the model would
// actually send to MongoDB, and on the repair that removes nulls already stored.
// Run with `npm test`.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { startHarness } from './helpers/harness.js';

let h;
let UserModel;
let UserRepository;
let repairNullUserPhones;

before(async () => {
  h = await startHarness();
  ({ UserModel } = await import('../src/modules/auth/models/auth.model.js'));
  ({ UserRepository } = await import('../src/modules/auth/auth.repository.js'));
  ({ repairNullUserPhones } = await import('../src/modules/auth/services/auth.service.js'));
});

after(async () => {
  await h.stop();
});

describe('unique sparse fields', () => {
  it('an email sign-up is stored with no phoneNumber field at all, not a null one', () => {
    const doc = new UserModel({ email: 'asif@example.com', name: 'Asif', passwordHash: 'x' });
    const stored = doc.toObject();
    assert.equal(
      Object.prototype.hasOwnProperty.call(stored, 'phoneNumber'),
      false,
      'a stored phoneNumber: null would occupy the unique index and block every later sign-up'
    );
  });

  it('no model gives a unique sparse field a default of null', () => {
    const offenders = [];
    for (const name of mongoose.modelNames()) {
      const schema = mongoose.model(name).schema;
      for (const [fields, options] of schema.indexes()) {
        if (!options?.unique || !options?.sparse) continue;
        for (const field of Object.keys(fields)) {
          const path = schema.path(field);
          const hasDefault = path && Object.prototype.hasOwnProperty.call(path.options, 'default');
          if (hasDefault && path.options.default === null) offenders.push(`${name}.${field}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  it('removes a null phoneNumber already stored on an account, and only that', async () => {
    const legacy = await UserRepository.create({
      email: 'legacy@example.com',
      name: 'Legacy',
      passwordHash: 'x',
      phoneNumber: null,
    });
    const withPhone = await UserRepository.create({
      email: 'phone@example.com',
      name: 'Phone',
      passwordHash: 'x',
      phoneNumber: '+919900000001',
    });

    assert.ok((await repairNullUserPhones()) >= 1);

    const repaired = await UserRepository.findOne({ _id: legacy._id });
    assert.equal(Object.prototype.hasOwnProperty.call(repaired, 'phoneNumber'), false);
    const untouched = await UserRepository.findOne({ _id: withPhone._id });
    assert.equal(untouched.phoneNumber, '+919900000001');
    assert.equal(await repairNullUserPhones(), 0, 'a second run finds nothing left to repair');
  });

  it('lets a second and third person register by email', async () => {
    const first = await h.api('POST', '/auth/register', {
      body: { name: 'One', email: 'one-sparse@example.com', password: 'Str0ng!Passw0rd' },
    });
    const second = await h.api('POST', '/auth/register', {
      body: { name: 'Two', email: 'two-sparse@example.com', password: 'Str0ng!Passw0rd' },
    });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    for (const email of ['one-sparse@example.com', 'two-sparse@example.com']) {
      const user = await UserRepository.findOne({ email });
      assert.notEqual(user.phoneNumber, null, 'registration must not store an explicit null phoneNumber');
    }
  });
});
