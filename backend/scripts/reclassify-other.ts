/**
 * One-time: sort received mail filed as "Other" again, now that Gemini is configured.
 *
 *   npm run mail:reclassify            dry run: shows what each message would become, changes nothing
 *   npm run mail:reclassify -- --apply saves the new categories
 *
 * Only mail sorted automatically (by the rules or Gemini) is touched; a category a person chose stays.
 * Uses MONGO_URI from backend/.env, so check which database that points at before using --apply.
 * Prints subjects and categories only: never message bodies, addresses or keys.
 */
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../src/config/db';
import { env } from '../src/config/env';
import { EmailMessage } from '../src/models/EmailMessage';
import { classifyMessage, geminiGateway } from '../src/services/mailClassify.service';
import { classifyInputOf, reclassify } from '../src/services/mailSync.service';

const apply = process.argv.includes('--apply');

async function main() {
  if (!geminiGateway().isConfigured()) throw new Error('GEMINI_API_KEY is not set in backend/.env');
  await connectDatabase();
  console.log(`Database: ${mongoose.connection.name} · model: ${env.geminiModel} · ${apply ? 'APPLY' : 'dry run'}`);

  const messages = await EmailMessage.find({ direction: 'IN', category: 'OTHER', categorySource: { $ne: 'manual' } }).sort({ receivedAt: -1 }).limit(200);
  console.log(`${messages.length} message(s) filed as Other`);
  let changed = 0;
  for (const message of messages) {
    const subject = (message.subject || '(no subject)').slice(0, 70);
    if (apply) {
      const saved = await reclassify(message, true);
      if (saved.category !== 'OTHER') changed++;
      console.log(`  ${subject} → ${saved.category} (${saved.categorySource})${saved.classifyPending ? ' · Gemini did not answer, try again later' : ''}`);
    } else {
      const linked = Object.values(message.links ?? {}).some(Boolean);
      const result = await classifyMessage(
        classifyInputOf({ from: message.from, subject: message.subject, bodyText: message.bodyText, labelIds: [], bulk: false, attachments: message.attachments }, message.senderType, linked),
        { allowGemini: true, timeoutMs: 20_000 },
      );
      if (result.category !== 'OTHER') changed++;
      console.log(`  ${subject} → would be ${result.category} (${result.source})${result.pending ? ' · Gemini did not answer' : ''}`);
    }
  }
  console.log(apply ? `${changed} message(s) moved out of Other.` : `${changed} message(s) would move. Run again with --apply to save.`);
}

main()
  .catch((err) => {
    console.error(`Failed: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());
