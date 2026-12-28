import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const MINUTES = 10;

/** Opens a link in the default browser without a shell, so the & signs in it are safe. */
export function openInBrowser(url) {
  const [command, args] = {
    win32: ['rundll32', ['url.dll,FileProtocolHandler', url]],
    darwin: ['open', [url]],
  }[process.platform] ?? ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {}); // the link is also in the tool's answer
  child.unref();
}

/**
 * One browser sign-in at a time. `start` listens on this computer only, opens the sign-in page,
 * and hands the answer to `finish` when it comes back.
 */
export function createSignIn({ openBrowser = openInBrowser, port = 0, host = '127.0.0.1' }) {
  let pending = null;
  let lastError = null;

  return {
    state: () => ({ waiting: pending !== null, error: lastError }),

    async start({ link, finish }) {
      await pending?.close();
      lastError = null;
      const state = randomBytes(24).toString('base64url');
      let redirectUri;
      const server = createServer(async (request, response) => {
        const url = new URL(request.url, 'http://localhost');
        if (url.pathname !== '/' || !url.searchParams.has('state')) return response.writeHead(404).end();
        let message = 'Your account is connected. You can close this tab and go back to Claude.';
        try {
          if (url.searchParams.get('state') !== state) throw new Error('The sign-in did not match this request.');
          const refused = url.searchParams.get('error');
          if (refused) throw new Error(`The sign-in was refused: ${refused}.`);
          await finish({ code: url.searchParams.get('code') ?? '', redirectUri });
        } catch (error) {
          lastError = error.message;
          message = 'The sign-in did not work. Go back to Claude to see why, then try again.';
        }
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' }).end(message);
        attempt.close();
      });
      await new Promise((resolve, reject) => {
        server.once('error', (error) => reject(error.code === 'EADDRINUSE'
          ? new Error('Another sign-in window is still open. Finish it, or wait 10 minutes and try again.') : error));
        server.listen(port, '127.0.0.1', resolve);
      });
      redirectUri = `http://${host}:${server.address().port}${port ? '/' : ''}`;

      const timer = setTimeout(() => {
        lastError = 'The sign-in timed out.';
        attempt.close();
      }, MINUTES * 60_000);
      timer.unref();
      const attempt = {
        close() {
          clearTimeout(timer);
          if (pending === attempt) pending = null;
          return new Promise((resolve) => {
            server.close(resolve);
            server.closeIdleConnections?.();
          });
        },
      };
      pending = attempt;

      const page = link({ state, redirectUri });
      openBrowser(page);
      return page;
    },
  };
}
