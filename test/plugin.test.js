import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHandler } from '../server/mcp.js';
import { createTimer } from '../server/timer.js';
import { file, folder } from './helpers.js';

const ask = async (services, name, args = {}) => (await createHandler(services)({ id: 1, method: 'tools/call', params: { name, arguments: args } })).result;

test('asks for the kids, altered-content and AI answers, and checks settings', async () => {
  const say = async (...args) => (await ask({}, ...args)).content[0].text;
  assert.match(await say('youtube_upload', { file: 'x', title: 'T' }), /madeForKids, alteredContent/);
  assert.match(await say('instagram_post', { type: 'reel', files: ['x'] }), /aiGenerated/);
  assert.match(await say('youtube_analytics', { report: 'nope' }), /must be one of/);
  assert.match(await say('youtube_my_videos', { limit: 1.5 }), /whole number/);
  assert.match(await say('youtube_my_videos', { limit: 900 }), /from 1 to 200/);
  assert.match(await say('youtube_my_videos', { other: 1 }), /Unknown setting/);
});

test('schedules a post, and takes it back when the timer cannot run', async () => {
  const posts = [];
  const queue = {
    add: (content, publishAt) => { const post = { id: 'a', content, publishAt, state: 'waiting' }; posts.push(post); return post; },
    load: () => posts.at(-1), cancel: async () => { posts.at(-1).state = 'cancelled'; }, runDue: async () => { posts.at(-1).state = 'posted'; },
  };
  const args = { type: 'reel', files: [file('a.mp4', randomBytes(9))], aiGenerated: true };
  const publishAt = new Date(Date.now() + 3_600_000).toISOString();
  const good = await ask({ queue, timer: { turnOn: async () => {} } }, 'instagram_post', { ...args, publishAt });
  assert.equal(JSON.parse(good.content[0].text).state, 'waiting');
  const bad = await ask({ queue, timer: { turnOn: async () => { throw new Error('denied'); } } }, 'instagram_post', { ...args, publishAt });
  assert.ok(bad.isError);
  assert.equal(posts.at(-1).state, 'cancelled');
  const now = await ask({ queue, timer: { turnOn: async () => { throw new Error('denied'); } } }, 'instagram_post', args);
  assert.equal(JSON.parse(now.content[0].text).state, 'posted');
});

test('the manifest lists every tool', async () => {
  const { result } = await createHandler({})({ id: 1, method: 'tools/list' });
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url)));
  assert.deepEqual(result.tools.map((tool) => tool.name), manifest.tools.map((tool) => tool.name));
});

test('the versions match', async () => {
  const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url)));
  const { result } = await createHandler({})({ id: 1, method: 'initialize' });
  const { version } = read('manifest.json');
  assert.deepEqual([result.serverInfo.version, read('package.json').version], [version, version]);
});

test('answers over standard input and output, with empty settings', async (t) => {
  const child = spawn(process.execPath, [process.env.SERVER ?? fileURLToPath(new URL('../server/index.js', import.meta.url))], {
    env: { ...process.env, SOCIAL_PUBLISHER_HOME: folder(), GOOGLE_CLIENT_ID: '${user_config.google_client_id}', META_APP_ID: '' },
  });
  t.after(() => child.kill());
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const tool = (id, name) => `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name } })}\n`;
  child.stdin.write(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n${tool(2, 'connect_youtube')}${tool(3, 'connect_instagram')}${tool(4, 'status')}`);
  while (out.split('\n').length < 5) await new Promise((r) => setTimeout(r, 20));
  const answers = Object.fromEntries(out.trim().split('\n').map((line) => JSON.parse(line)).map((a) => [a.id, a.result]));
  assert.equal(answers[1].serverInfo.name, 'social-publisher');
  assert.match(answers[2].content[0].text, /Add the Google client ID/);
  assert.match(answers[3].content[0].text, /Add the Meta app ID/);
  const status = JSON.parse(answers[4].content[0].text);
  assert.deepEqual([status.youtube.connected, status.instagram.connected], [false, false]);
  child.stdin.end();
  assert.equal(await new Promise((r) => child.on('exit', r)), 0);
});

test('the Windows timer really runs the worker', { skip: process.platform !== 'win32' }, async (t) => {
  const task = `Social Publisher test ${randomBytes(4).toString('hex')}`;
  const home = folder();
  const powershell = (script) => promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', script]);
  t.after(() => powershell(`Unregister-ScheduledTask -TaskName '${task}' -Confirm:$false`));
  const timer = createTimer({ home, task });
  await timer.turnOn();
  await timer.turnOn(); // a second scheduled post must not fail
  assert.match(await timer.state(), /^on/);
  await powershell(`Start-ScheduledTask -TaskName '${task}'`);
  // The worker writes to its own home, which is the folder that holds the copy.
  for (let i = 0; i < 100 && !existsSync(join(home, 'last-run.json')); i++) await new Promise((r) => setTimeout(r, 200));
  assert.equal(JSON.parse(readFileSync(join(home, 'last-run.json'))).problem, undefined);
});
