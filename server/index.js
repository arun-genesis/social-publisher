import { createInterface } from 'node:readline';
import { createChannels } from './channels.js';
import { createGoogleAuth } from './google-auth.js';
import { createInstagram } from './instagram.js';
import { createHandler } from './mcp.js';
import { createMetaAuth } from './meta-auth.js';
import { createQueue } from './queue.js';
import { createTimer } from './timer.js';

// An optional setting that was left empty can arrive as its own placeholder.
const setting = (name) => {
  const value = process.env[name]?.trim();
  return value && !value.startsWith('${') ? value : undefined;
};

const googleAuth = createGoogleAuth({ clientId: setting('GOOGLE_CLIENT_ID'), clientSecret: setting('GOOGLE_CLIENT_SECRET') });
const metaAuth = createMetaAuth({ appId: setting('META_APP_ID'), appSecret: setting('META_APP_SECRET') });
const instagram = createInstagram({ auth: metaAuth });
const handle = createHandler({
  googleAuth, metaAuth, channels: createChannels({ auth: googleAuth }), instagram, queue: createQueue({ instagram }), timer: createTimer(),
});
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Unreadable message' } });
  }
  const answer = await handle(message);
  if (answer) send(answer);
}).on('close', () => process.exit()); // the app closed, so stop any sign-in or upload
