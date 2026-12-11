/**
 * One-time repair for data corrupted by the CollectionRepository.updateOne()
 * bug fixed alongside this script (missing `$set` caused MongoDB to treat
 * partial updates as full document replacements, silently deleting any field
 * not included in the update — most importantly `userId` on WhatsappLink
 * documents verified before the fix).
 *
 * What this does, in order:
 *   1. Connects to MONGODB_URI (same env var the app itself uses).
 *   2. Finds every WhatsappLink document with a missing/null `userId`.
 *   3. Prints what it found.
 *   4. Deletes those documents, UNLESS run with --dry-run.
 *
 * A link document missing `userId` is unusable by the app (every lookup in
 * whatsapp-link.service.js goes through userId or phone) and only ever
 * exists because of this bug, so deleting it is safe — the affected user(s)
 * just need to re-link their number once, after this runs and the fix is
 * deployed.
 *
 * Run from the Render Shell tab (or locally with the same MONGODB_URI):
 *   node scripts/repair-whatsapp-links.js            # deletes the orphans
 *   node scripts/repair-whatsapp-links.js --dry-run   # only lists them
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

  const orphans = await WhatsappLinkModel.find({
    $or: [{ userId: null }, { userId: { $exists: false } }],
  }).lean();

  console.log(`Found ${orphans.length} orphaned WhatsappLink document(s) (missing userId):`);
  for (const doc of orphans) {
    console.log(`  _id=${doc._id} phone=${doc.phone ?? '(none)'} status=${doc.status} linkedAt=${doc.linkedAt ?? '(none)'}`);
  }

  if (orphans.length === 0) {
    console.log('Nothing to repair.');
  } else if (dryRun) {
    console.log('Dry run — no documents deleted. Re-run without --dry-run to delete them.');
  } else {
    const ids = orphans.map((d) => d._id);
    const result = await WhatsappLinkModel.deleteMany({ _id: { $in: ids } });
    console.log(`Deleted ${result.deletedCount} orphaned document(s). Affected users can now re-link cleanly.`);
  }

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('Repair script failed:', err);
  process.exit(1);
});
