/**
 * One-time backfill: records which staff accounts each already-sent email went to, so it shows in their own
 * Received tab ("My mail") by account rather than by address. New emails record this when they are queued.
 *
 *   npm run mail:recipients                dry run: lists the sent emails without it, and the accounts found
 *   npm run mail:recipients -- --apply     saves it
 *
 * Safe to run again: an email that already has its list is never changed. Uses MONGO_URI from backend/.env, so check
 * which database that points at before using --apply. Prints dates, subjects and account names only.
 */
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/db';
import { backfillRecipientUserIds } from '../src/services/notify.service';

const apply = process.argv.includes('--apply');

async function main() {
  await connectDatabase();
  console.log(`Database: ${mongoose.connection.name} · ${apply ? 'APPLY' : 'dry run'}`);
  const items = await backfillRecipientUserIds({ apply });
  if (!items.length) console.log('Nothing to backfill: every sent email already records its recipients.');
  for (const i of items) {
    console.log(`  ${apply ? (i.done ? 'done' : 'skipped') : 'would'}: ${i.date} | ${i.subject.slice(0, 60)} | ${i.users.length ? i.users.join(', ') : 'no staff account (vendor or other address)'}`);
  }
  if (!apply && items.length) console.log(`Dry run: nothing changed. ${items.length} email(s) would be updated; run again with --apply to save.`);
}

main()
  .catch((err) => {
    console.error(`Failed: ${(err as { code?: string }).code ?? (err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());
