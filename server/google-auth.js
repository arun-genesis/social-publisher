import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createGoogle } from './google.js';
import { createSignIn } from './loopback.js';
import { HOME, readJson, writeJson } from './store.js';
import { createYouTube } from './youtube.js';

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.force-ssl', // upload, edit, thumbnails, playlists, comments
  'https://www.googleapis.com/auth/youtube.readonly', // the analytics API asks for this one by name
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];
const RECONNECT = 'Use connect_youtube to sign in.';

/** Google sign-in for a desktop app: loopback redirect with PKCE, and a saved refresh token for each channel. */
export function createGoogleAuth({
  clientId, clientSecret, fetch = globalThis.fetch, openBrowser, now = Date.now,
  file = join(HOME, 'youtube.json'),
  signInUrl = 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl = 'https://oauth2.googleapis.com/token',
  api = 'https://www.googleapis.com',
}) {
  const signIn = createSignIn({ openBrowser });
  const access = new Map(); // channel ID to its current access token

  const channels = () => {
    const data = readJson(file);
    return data && data.clientId === clientId ? data.channels ?? [] : []; // a token only works with the client that made it
  };

  async function requestToken(params) {
    const response = await fetch(tokenUrl, {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(`Google refused the sign-in: ${body.error_description ?? body.error ?? response.status}.`);
      error.code = body.error;
      throw error;
    }
    return body;
  }
  const keep = (id, body) => access.set(id, { token: body.access_token, expires: now() + (body.expires_in - 60) * 1000 });

  /** Google signs in one channel at a time, so ask YouTube which one was picked. */
  const identify = (token) => createYouTube({ google: createGoogle({ auth: { token: async () => token }, fetch }), api }).channel();

  return {
    isConnected: () => channels().length > 0,
    channels: () => channels().map(({ id, name, handle }) => ({ id, name, handle })),

    /** Finds a connected channel by name, handle or ID. It can only be left out when there is just one. */
    pick(wanted) {
      const all = channels();
      if (!all.length) throw new Error(`No channel is connected. ${RECONNECT}`);
      const names = all.map(({ name }) => name).join(', ');
      if (wanted === undefined) {
        if (all.length > 1) throw new Error(`Say which channel: ${names}.`);
        return all[0].id;
      }
      const plain = (value) => (value ?? '').trim().replace(/^@/, '').toLowerCase();
      const found = all.filter((channel) => [channel.id, channel.name, channel.handle].some((value) => plain(value) === plain(wanted)));
      if (found.length !== 1) throw new Error(`${found.length ? 'More than one connected channel is' : 'No connected channel is'} called "${wanted}". Connected: ${names}.`);
      return found[0].id;
    },
    signInState: signIn.state,

    /** Starts a sign-in and returns its link. The answer arrives later, on a local port. */
    async connect() {
      if (!clientId || !clientSecret) throw new Error('Add the Google client ID and secret in Settings > Extensions > Social Publisher.');
      const verifier = randomBytes(48).toString('base64url');
      return signIn.start({
        link({ state, redirectUri }) {
          const link = new URL(signInUrl);
          link.search = new URLSearchParams({
            client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '), state,
            code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
            access_type: 'offline', prompt: 'consent select_account',
          });
          return link.href;
        },
        async finish({ code, redirectUri }) {
          const body = await requestToken({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
          const granted = (body.scope ?? '').split(' ');
          if (!SCOPES.every((scope) => granted.includes(scope))) throw new Error('All the YouTube permissions are needed. Sign in again and leave every box ticked.');
          if (!body.refresh_token) throw new Error('Google did not return a lasting sign-in.');
          const { id, name, handle } = await identify(body.access_token);
          writeJson(file, { clientId, channels: [...channels().filter((channel) => channel.id !== id), { id, name, handle, refreshToken: body.refresh_token }] });
          keep(id, body);
        },
      });
    },

    /** A working access token, renewed when it is about to expire. */
    async token({ channel, renew = false }) {
      const current = access.get(channel);
      if (!renew && current?.expires > now()) return current.token;
      const refreshToken = channels().find(({ id }) => id === channel)?.refreshToken;
      if (!refreshToken) throw new Error(`No channel is connected. ${RECONNECT}`);
      try {
        keep(channel, await requestToken({ grant_type: 'refresh_token', refresh_token: refreshToken }));
      } catch (error) {
        if (error.code === 'invalid_grant') throw new Error(`The Google sign-in has expired or was removed. ${RECONNECT}`);
        throw error;
      }
      return access.get(channel).token;
    },
  };
}
