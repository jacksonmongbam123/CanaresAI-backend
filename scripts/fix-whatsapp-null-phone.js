/**
 * One-time repair for WhatsappLink documents that have `phone` explicitly
 * set to null rather than genuinely absent.
 *
 * Root cause: the `phone` field has `unique: true, sparse: true` — but a
 * sparse index only skips a document that is MISSING the field entirely; it
 * still indexes (and enforces uniqueness on) a document where the field is
 * present with value `null`. The schema used to declare `default: null`,
 * and unlink() used to write `phone: null`, so every never-linked or
 * unlinked WhatsappLink ended up with an indexed `phone: null` — and the
 * second such document ever written threw a duplicate-key error surfaced to
 * users as "A record with the same unique value already exists."
 *
 * Both of those have been fixed in code (the schema no longer defaults
 * phone to null, and unlink() now uses $unset). This script cleans up the
 * documents that were already written to the database before that fix.
 *
 * What this does, in order:
 *   1. Connects to MONGODB_URI (same env var the app itself uses).
 *   2. Finds every WhatsappLink document with `phone` explicitly null.
 *   3. Prints what it found.
 *   4. $unset's the `phone` field on those documents, UNLESS run with
 *      --dry-run.
 *
 * This is safe: a document with phone:null is, by definition, not a
 * verified link (see whatsapp-link.service.js — phone is only ever written
 * by confirmLinkByCode once verified), so removing the field changes
 * nothing about app behavior; it only lets the sparse index skip it again.
 *
 * Run from the Render Shell tab (or locally with the same MONGODB_URI):
 *   node scripts/fix-whatsapp-null-phone.js            # fixes them
 *   node scripts/fix-whatsapp-null-phone.js --dry-run   # only lists them
 */
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { WhatsappLinkModel } from '../src/modules/whatsapp/models/whatsapp-link.model.js';

const dryRun = process.argv.includes('--dry-run');

async function main() {
  if (!env.HAS_MONGODB) {
    console.error('MONGODB_URI is not set in this environment — nothing to repair.');
    process.exit(1);
  }

  await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
  console.log('Connected to MongoDB.');

  const affected = await WhatsappLinkModel.find({ phone: null }).lean();

  console.log(`Found ${affected.length} WhatsappLink document(s) with phone explicitly null:`);
  for (const doc of affected) {
    console.log(`  _id=${doc._id} userId=${doc.userId ?? '(none)'} status=${doc.status}`);
  }

  if (affected.length === 0) {
    console.log('Nothing to repair.');
  } else if (dryRun) {
    console.log('Dry run — nothing changed. Re-run without --dry-run to fix them.');
  } else {
    const ids = affected.map((d) => d._id);
    const result = await WhatsappLinkModel.updateMany({ _id: { $in: ids } }, { $unset: { phone: '' } });
    console.log(`Fixed ${result.modifiedCount} document(s). Unlinking/linking should work normally now.`);
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('Repair script failed:', err);
  process.exit(1);
});
