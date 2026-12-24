/**
 * Brings the last few days of received mail in line with Gmail, the same check the daily cron runs:
 * - imports mail no sync saved (Gmail spam is imported as Spam);
 * - mirrors folder moves into or out of Gmail's Spam that the sync missed;
 * - re-sorts mail the rules or Gemini once filed as Spam although Gmail has it in the Inbox.
 * A category a person chose is never changed.
 *
 *   npm run mail:catchup                   dry run for the last 7 days: lists what would change
 *   npm run mail:catchup -- --days=14      a longer window (at most 30 days)
 *   npm run mail:catchup -- --apply        saves it
 *
 * Safe to run again: a message already saved is never saved twice. Uses MONGO_URI from backend/.env, so check
 * which database that points at before using --apply. Prints dates, senders, subjects and what it does only.
 */
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/db';
import { catchUpMail } from '../src/services/mailSync.service';

const apply = process.argv.includes('--apply');
const daysArg = Number(process.argv.find((a) => a.startsWith('--days='))?.split('=')[1]);
const days = Math.min(30, Math.max(1, Number.isFinite(daysArg) && daysArg > 0 ? daysArg : 7));
const WHAT = {
  import: 'not saved → import, sorted as usual',
  'import-as-spam': 'not saved, in Gmail spam → import as Spam',
  'move-to-spam': 'moved to Spam in Gmail → file as Spam',
  'take-out-of-spam': 'moved out of Spam in Gmail → sort again',
  're-sort': 'filed as Spam by us, in the Inbox in Gmail → sort again',
};

async function main() {
  await connectDatabase();
  console.log(`Database: ${mongoose.connection.name} · last ${days} day(s) · ${apply ? 'APPLY' : 'dry run'}`);
  const items = await catchUpMail({ days, apply });
  if (!items.length) console.log('Nothing to catch up: every message in that window is saved and matches Gmail.');
  for (const i of items) console.log(`  ${apply ? (i.done ? 'done' : 'skipped') : 'would'}: ${i.date} | ${i.from} | ${i.subject.slice(0, 60)} | ${WHAT[i.action]}`);
  if (!apply && items.length) console.log('Dry run: nothing changed. Run again with --apply to save.');
}

main()
  .catch((err) => {
    console.error(`Failed: ${(err as { code?: string }).code ?? (err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());
