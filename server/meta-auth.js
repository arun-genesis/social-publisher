import { join } from 'node:path';
import { createSignIn } from './loopback.js';
import { HOME, readJson, writeJson } from './store.js';

const VERSION = 'v27.0';
const PORT = 48271; // fixed, because Meta compares the address it returns to
const SCOPES = [
  'instagram_basic', 'instagram_content_publish', 'instagram_manage_insights', 'instagram_manage_comments',
  'pages_show_list', 'pages_read_engagement',
  'pages_manage_posts', // pictures only: they pass through the Page as unpublished photos
];
const RECONNECT = 'Use connect_instagram to sign in.';

/** Meta sign-in. It ends with a Page token, which has no end date, so the timer can post without a new sign-in. */
export function createMetaAuth({
  appId, appSecret, fetch = globalThis.fetch, openBrowser, port = PORT, file = join(HOME, 'instagram.json'),
  graph = `https://graph.facebook.com/${VERSION}`, signInUrl = `https://www.facebook.com/${VERSION}/dialog/oauth`,
}) {
  const signIn = createSignIn({ openBrowser, port, host: 'localhost' });

  async function ask(path, params, token) {
    // Secrets go in the body or a header, never in a link that could end up in an error or a log.
    const response = await fetch(`${graph}/${path}`, {
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : { method: 'POST', body: new URLSearchParams(params) }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Meta refused the sign-in: ${body.error?.message ?? response.status}`);
    return body;
  }

  return {
    isConnected: () => readJson(file) !== null,
    signInState: signIn.state,

    /** The connected account and its token. */
    account() {
      const account = readJson(file);
      if (!account) throw new Error(`No Instagram account is connected. ${RECONNECT}`);
      return account;
    },

    async connect() {
      if (!appId || !appSecret) throw new Error('Add the Meta app ID and secret in Settings > Extensions > Social Publisher.');
      const app = { client_id: appId, client_secret: appSecret };
      return signIn.start({
        link({ state, redirectUri }) {
          const link = new URL(signInUrl);
          link.search = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, scope: SCOPES.join(','), response_type: 'code', auth_type: 'rerequest' });
          return link.href;
        },
        async finish({ code, redirectUri }) {
          const short = await ask('oauth/access_token', { ...app, redirect_uri: redirectUri, code });
          const long = await ask('oauth/access_token', { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token });
          const { data = [] } = await ask('me/permissions', null, long.access_token);
          const missing = SCOPES.filter((scope) => !data.some((item) => item.permission === scope && item.status === 'granted'));
          if (missing.length) throw new Error(`These permissions were not given: ${missing.join(', ')}. Sign in again and allow all of them.`);
          const pages = (await ask('me/accounts?limit=100&fields=id,name,access_token,instagram_business_account%7Bid,username%7D', null, long.access_token)).data ?? [];
          const linked = pages.filter((page) => page.instagram_business_account);
          if (!linked.length) throw new Error('No Facebook Page with a linked Instagram professional account was shared. Link them in Instagram, then sign in again and tick the Page.');
          if (linked.length > 1) throw new Error(`Several accounts were shared (${linked.map((page) => page.instagram_business_account.username).join(', ')}). Sign in again and tick only one.`);
          const [page] = linked;
          writeJson(file, { userId: page.instagram_business_account.id, username: page.instagram_business_account.username, pageId: page.id, pageName: page.name, token: page.access_token });
        },
      });
    },
  };
}
