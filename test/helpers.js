import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const folder = () => mkdtempSync(join(tmpdir(), 'social-publisher-'));
export function file(name, bytes) {
  const path = join(folder(), name);
  writeFileSync(path, bytes);
  return path;
}
export const jpeg = (name = 'a.jpg') => file(name, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));

/** A local stand-in for Google or Meta. `answer` gets each request; its return value is sent as JSON. */
export async function fakeServer(t, answer) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    try { for await (const part of req) parts.push(part); } catch { return; }
    const url = new URL(req.url, fake.url);
    const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body: Buffer.concat(parts), res, req };
    call.form = () => Object.fromEntries(new URLSearchParams(call.body.toString()));
    calls.push(call);
    const result = await answer(call);
    if (res.writableEnded || res.destroyed) return;
    const { status = 200, headers, text, ...value } = result ?? { status: 404 };
    res.writeHead(status, headers).end(text ?? JSON.stringify(value));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const fake = { url: `http://127.0.0.1:${server.address().port}`, calls };
  return fake;
}
