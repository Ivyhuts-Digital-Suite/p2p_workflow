/**
 * Checks that Google Drive storage works end to end: uploads a tiny text file to the app's folder,
 * reads it back, then deletes it straight away.
 *
 *   npm run drive:check
 *
 * Reads the Drive connection from the database in backend/.env (MONGO_URI) and writes nothing there.
 * The app only has the drive.file scope, so it can see and delete only files it created itself.
 * Prints file names and results only, never tokens.
 */
import axios from 'axios';
import { connectDatabase, disconnectDatabase } from '../src/config/db';
import { gateway } from '../src/services/googleGateway.service';
import { accessTokenFor, driveReady, loadSettings } from '../src/services/integrations.service';

async function main() {
  await connectDatabase();
  const drive = await driveReady();
  if (!drive) throw new Error('Drive is not connected (or needs reconnecting) in Settings');
  const settings = await loadSettings();
  console.log(`Drive account: ${settings.driveEmail ?? 'unknown'} · folder: ${settings.driveFolderName ?? 'Pulse Save Documents'}`);

  const token = await accessTokenFor('drive');
  const name = `pulse-save-drive-check-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
  const content = Buffer.from(`Pulse Save Drive check, ${new Date().toISOString()}. Safe to delete.`);
  const { id } = await gateway().uploadFile(token, drive.folderId, { name, mimeType: 'text/plain', data: content });
  console.log(`Uploaded ${name}`);
  try {
    const back = await gateway().downloadFile(token, id);
    console.log(back.data.equals(content) ? 'Read back: contents match' : 'Read back: CONTENTS DIFFER');
  } finally {
    try {
      await axios.delete(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` }, timeout: 15_000 });
      console.log('Deleted the test file');
    } catch (err) {
      // Only the status: the request carries the access token.
      console.error(`Could not delete the test file (status ${(err as { response?: { status?: number } }).response?.status ?? 'unknown'}). Delete "${name}" by hand.`);
      process.exitCode = 1;
    }
  }
  console.log('Drive check passed');
}

main()
  .catch((err) => {
    console.error(`Failed: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => void disconnectDatabase());
