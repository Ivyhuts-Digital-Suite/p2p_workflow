/**
 * Clears every transaction so the app starts fresh, keeping users, vendors, master data and all settings
 * (Admin, Gmail, Drive, Gemini). See services/dataReset.service.ts for exactly what goes.
 *
 *   npm run data:reset-transactions                dry run: counts what would be deleted, changes nothing
 *   npm run data:reset-transactions -- --apply     deletes it
 *
 * Uses MONGO_URI from backend/.env: check the database name it prints before using --apply. It cannot be undone,
 * so back the database up first. Files already saved to Google Drive are not deleted.
 */
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/db';
import { resetTransactions } from '../src/services/dataReset.service';

const apply = process.argv.includes('--apply');

async function main() {
  await connectDatabase();
  console.log(`Database: ${mongoose.connection.name} · ${apply ? 'APPLY: deleting' : 'dry run: nothing is deleted'}`);
  const report = await resetTransactions({ apply });
  const total = report.counts.reduce((n, c) => n + c.count, 0);
  for (const c of report.counts) console.log(`  ${apply ? 'deleted' : 'would delete'} ${String(c.count).padStart(6)}  ${c.label}`);
  console.log(`  ${apply ? 'deleted' : 'would delete'} ${String(total).padStart(6)}  in all`);
  console.log(`  number counters ${apply ? 'reset' : 'to reset'} (next numbers start at 00001): ${report.counters.join(', ') || 'none'}`);
  console.log(`  departments whose committed/consumed budget ${apply ? 'was' : 'would be'} reset to 0 (allocation kept): ${report.departments}`);
  console.log(`  Gmail sync position ${apply && report.gmail.historyId ? 'moved' : 'to move'} to the latest: ${report.gmail.historyId ?? report.gmail.note}`);
  console.log('  kept: users, vendors, departments, DOA rules, inventory items, audit log, all settings');
  if (!apply) console.log('Dry run: nothing changed. Run again with --apply to delete.');
}

main()
  .catch((err) => {
    console.error(`Failed: ${(err as { code?: string }).code ?? (err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());
