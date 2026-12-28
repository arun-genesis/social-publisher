// Run by Windows every 5 minutes: posts the Instagram posts that are due, then stops.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInstagram } from './instagram.js';
import { createMetaAuth } from './meta-auth.js';
import { createQueue } from './queue.js';
import { writeJson } from './store.js';

const home = dirname(dirname(fileURLToPath(import.meta.url))); // timer.js copies this file to <home>/app
const auth = createMetaAuth({ file: join(home, 'instagram.json') });
const report = (problem) => writeJson(join(home, 'last-run.json'), { at: new Date().toISOString(), problem });
try {
  if (auth.isConnected()) await createQueue({ instagram: createInstagram({ auth }), home }).runDue();
  report();
} catch (error) {
  report(error.message);
  process.exitCode = 1;
}
