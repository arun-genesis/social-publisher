import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPost, createInstagram } from '../server/instagram.js';
import { createMetaAuth } from '../server/meta-auth.js';
import { createQueue } from '../server/queue.js';
import { readJson } from '../server/store.js';
import { fakeServer, file, folder, jpeg } from './helpers.js';

const ACCOUNT = { userId: 'U', username: 'getjuniper', pageId: 'P', pageName: 'Juniper', token: 'secret-token' };

/** A stand-in for Meta. `overrides` maps "METHOD /path" to a function that answers instead. */
async function meta(t, overrides = {}) {
  const m = { containers: new Map(), published: [], uploads: [] };
  let next = 0;
  const g = await fakeServer(t, (call) => {
    const own = overrides[`${call.method} ${call.path}`]?.(call, m);
    if (own) return own;
    if (call.path === '/U/media' && call.method === 'POST') {
      const id = `C${++next}`;
      m.containers.set(id, { ...call.form(), state: 'FINISHED' });
      return { id };
    }
    if (call.path.startsWith('/upload/')) { m.uploads.push(call); return { success: true }; }
    if (call.path === '/P/photos') { m.photo = call.body.toString('latin1'); return { id: 'PH' }; }
    if (call.path === '/PH') return { images: [{ width: 100, source: 'https://cdn/small' }, { width: 900, source: 'https://cdn/large' }] };
    if (call.path === '/U/media_publish') { m.published.push(call.form().creation_id); m.containers.get(call.form().creation_id).state = 'PUBLISHED'; return { id: 'M1' }; }
    if (call.path === '/M1') return { permalink: 'https://www.instagram.com/reel/x/' };
    const container = m.containers.get(call.path.slice(1));
    if (container) return { status_code: container.state };
    return null;
  });
  const instagram = createInstagram({ auth: { account: () => ACCOUNT }, graph: g.url, uploadHost: `${g.url}/upload`, pause: async () => {} });
  return Object.assign(m, { g, instagram });
}

const reel = () => checkPost({ type: 'reel', files: [file('r.mp4', randomBytes(5000))], caption: 'Hi #ai', aiGenerated: true });
const past = () => new Date(Date.now() - 1000).toISOString();

test('sends a reel straight from this computer', async (t) => {
  const m = await meta(t);
  const post = checkPost({ type: 'reel', files: [file('r.mp4', randomBytes(5000))], caption: 'Hi', aiGenerated: true, coverSeconds: 1.5, trial: true, collaborators: ['a'] });
  const id = await m.instagram.prepare(post);
  const { state, ...sent } = m.containers.get(id);
  assert.deepEqual(sent, { caption: 'Hi', collaborators: '["a"]', is_ai_generated: 'true', media_type: 'REELS', thumb_offset: '1500', trial_params: '{"graduation_strategy":"MANUAL"}', upload_type: 'resumable' });
  const [upload] = m.uploads;
  assert.equal(upload.path, `/upload/${id}`);
  assert.ok(upload.body.equals(readFileSync(post.files[0].path)));
  assert.equal(upload.headers.file_size, '5000');
  assert.equal(upload.headers.authorization, 'OAuth secret-token');
  assert.equal(m.published.length, 0, 'preparing must not publish');
  assert.deepEqual(await m.instagram.publish(id), { mediaId: 'M1', link: 'https://www.instagram.com/reel/x/' });
  assert.ok(m.g.calls.every((call) => !JSON.stringify(call.query).includes('secret-token')), 'the token never goes in a link');
});

test('sends pictures and carousels through an unpublished Page photo', async (t) => {
  const m = await meta(t);
  await m.instagram.prepare(checkPost({ type: 'image', files: [jpeg()], caption: 'P', aiGenerated: false }));
  assert.match(m.photo, /name="published"\r\n\r\nfalse/);
  assert.equal(m.containers.get('C1').image_url, 'https://cdn/large');
  assert.equal(m.containers.get('C1').is_ai_generated, undefined);
  const id = await m.instagram.prepare(checkPost({ type: 'carousel', files: [jpeg(), file('b.mp4', randomBytes(9))], caption: 'C', aiGenerated: true }));
  assert.equal(m.containers.get(id).children, 'C2,C3');
  assert.equal(m.containers.get('C3').media_type, 'VIDEO');
  assert.equal(m.containers.get('C2').caption, undefined);
});

test('an error after publishing is not posted again', async (t) => {
  const m = await meta(t, { 'POST /U/media_publish': (call, m) => {
    m.published.push(1); m.containers.get(call.form().creation_id).state = 'PUBLISHED';
    return { status: 500, error: { code: 2, message: 'oops' } };
  } });
  const queue = createQueue({ instagram: m.instagram, home: folder() });
  const { id } = queue.add(reel(), past());
  await queue.runDue();
  assert.equal(queue.load(id).state, 'posted');
  await queue.runDue();
  assert.equal(m.published.length, 1);
});

test('retries what is temporary, reports what is not', async (t) => {
  let answer = { status: 500, error: { code: 2, message: 'busy' } };
  const m = await meta(t, { 'POST /U/media': () => answer });
  const queue = createQueue({ instagram: m.instagram, home: folder() });
  const { id } = queue.add(reel(), past());
  await queue.runDue();
  assert.equal(queue.load(id).state, 'waiting');
  for (let i = 0; i < 6; i++) await queue.runDue();
  assert.deepEqual([queue.load(id).state, queue.load(id).tries], ['failed', 5]);
  answer = { status: 400, error: { code: 100, message: 'bad', error_user_msg: 'Too long' } };
  const other = queue.add(reel(), past()).id;
  await queue.runDue();
  assert.equal(queue.load(other).state, 'failed');
  assert.match(queue.load(other).problem, /Too long/);
  answer = null;
  await queue.change(id, { publishAt: past() });
  await queue.runDue();
  assert.equal(queue.load(id).state, 'posted');
});

test('continues after a crash with the same container', async (t) => {
  const m = await meta(t);
  const home = folder();
  const queue = createQueue({ instagram: m.instagram, home });
  const { id } = queue.add(reel(), past());
  const crash = { ...m.instagram, publish: () => { throw Object.assign(new Error('gone'), { temporary: true }); } };
  await createQueue({ instagram: crash, home }).runDue();
  await queue.runDue();
  assert.equal(queue.load(id).state, 'posted');
  assert.deepEqual([m.containers.size, m.published], [1, ['C1']]);
});

test('replaces an expired container', async (t) => {
  const m = await meta(t);
  const home = folder();
  const queue = createQueue({ instagram: m.instagram, home });
  const { id } = queue.add(reel(), past());
  await createQueue({ instagram: { ...m.instagram, publish: () => { throw Object.assign(new Error('x'), { temporary: true }); } }, home }).runDue();
  m.containers.get('C1').state = 'EXPIRED';
  await queue.runDue();
  assert.equal(queue.load(id).state, 'posted');
  assert.deepEqual(m.published, ['C2']);
});

test('posts only what is due, and marks very late posts as missed', async (t) => {
  const m = await meta(t);
  const queue = createQueue({ instagram: m.instagram, home: folder() });
  const later = queue.add(reel(), new Date(Date.now() + 60_000).toISOString()).id;
  const late = queue.add(reel(), new Date(Date.now() - 7 * 3_600_000).toISOString()).id;
  const cancelled = queue.add(reel(), past()).id;
  await queue.cancel(cancelled);
  await queue.runDue();
  assert.deepEqual([later, late, cancelled].map((id) => queue.load(id).state), ['waiting', 'missed', 'cancelled']);
  assert.equal(m.published.length, 0);
});

test('two processes never post at the same time, and a dead one does not block', async (t) => {
  const m = await meta(t);
  const home = folder();
  const [one, two] = [createQueue({ instagram: m.instagram, home }), createQueue({ instagram: m.instagram, home })];
  one.add(reel(), past());
  const results = await Promise.all([one.runDue(), two.runDue()]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(m.published.length, 1);
  mkdirSync(join(home, 'lock'));
  assert.equal(await one.runDue(), false);
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(join(home, 'lock'), old, old);
  assert.equal(await one.runDue(), true);
});

test('a process that lost its turn while asleep does not post', async (t) => {
  const m = await meta(t);
  const home = folder();
  const asleep = { ...m.instagram, prepare: async (post) => {
    const id = await m.instagram.prepare(post);
    writeFileSync(join(home, 'lock', 'owner'), 'someone else');
    return id;
  } };
  const queue = createQueue({ instagram: asleep, home });
  queue.add(reel(), past());
  await queue.runDue();
  assert.equal(m.published.length, 0);
});

test('stops when the file changed or the account was switched', async (t) => {
  const m = await meta(t);
  const queue = createQueue({ instagram: m.instagram, home: folder() });
  const content = reel();
  const { id } = queue.add(content, past());
  writeFileSync(content.files[0].path, 'different');
  await queue.runDue();
  assert.match(queue.load(id).problem, /changed after it was scheduled/);
  const home = folder();
  const other = createQueue({ instagram: { ...m.instagram, username: () => 'old' }, home });
  const second = other.add(reel(), past()).id;
  await createQueue({ instagram: m.instagram, home }).runDue();
  assert.match(other.load(second).problem, /made for @old/);
  assert.equal(m.published.length, 0);
});

test("checks posts against Instagram's limits", () => {
  const check = (extra) => () => checkPost({ type: 'image', files: [jpeg()], ...extra });
  assert.throws(check({ caption: 'x'.repeat(2201) }), /2,200/);
  assert.throws(check({ caption: '#a '.repeat(31) }), /30 hashtags/);
  assert.throws(check({ files: [file('a.png', 'x')] }), /does not accept/);
  assert.throws(check({ files: [file('a.jpg', 'not a jpeg')] }), /not really a JPEG/);
  assert.throws(check({ type: 'carousel' }), /2 to 20/);
  assert.throws(check({ type: 'story', caption: 'x' }), /Stories cannot/);
  assert.throws(check({ coverSeconds: 1 }), /reels only/);
});

test('compares reels with the usual reel, and adds up longer periods', async (t) => {
  const reels = [100, 200, 1000].map((view_count, i) => ({ id: `${i}`, view_count }));
  const m = await meta(t, {
    'GET /U': () => ({ business_discovery: { username: 'x', followers_count: 9, media: { data: [...reels, { id: 'p', like_count: 1 }] } } }),
    'GET /U/insights': () => ({ data: [{ name: 'views', total_value: { value: 10 } }, { name: 'reach', total_value: { value: 7 } }] }),
  });
  const found = await m.instagram.lookUp({ username: '@x' });
  assert.deepEqual(found.posts.map((post) => post.timesTypical), [0.5, 1, 5, null]);
  await assert.rejects(m.instagram.lookUp({ username: 'x){id}' }), /not an Instagram username/);
  assert.equal((await m.instagram.insights({ days: 60 })).views, 20);
  assert.equal((await m.instagram.insights({ days: 28 })).reach, 7);
});

test('signs in with Meta and keeps the Page token', async (t) => {
  let refused = [], pages = [{ id: 'P', name: 'Juniper', access_token: 'page', instagram_business_account: { id: 'U', username: 'getjuniper' } }];
  const opened = [];
  const g = await fakeServer(t, (call) => {
    if (call.path === '/oauth/access_token') return { access_token: call.form().grant_type ? 'long' : 'short' };
    if (call.path === '/me/permissions') return { data: opened.at(-1).searchParams.get('scope').split(',').map((permission) => ({ permission, status: refused.includes(permission) ? 'declined' : 'granted' })) };
    return { data: pages };
  });
  const saved = join(folder(), 'instagram.json');
  const auth = createMetaAuth({ appId: 'id', appSecret: 's', graph: g.url, file: saved, port: 0, openBrowser: (url) => opened.push(new URL(url)) });
  const signIn = async () => {
    await auth.connect();
    const link = opened.at(-1).searchParams;
    await fetch(`${link.get('redirect_uri').replace('localhost', '127.0.0.1')}/?${new URLSearchParams({ state: link.get('state'), code: 'c' })}`);
    return auth.signInState().error;
  };
  refused = ['instagram_content_publish'];
  assert.match(await signIn(), /not given: instagram_content_publish/);
  refused = [];
  const good = pages;
  pages = [{ id: 'P', name: 'x' }];
  assert.match(await signIn(), /No Facebook Page/);
  pages = good;
  assert.equal(await signIn(), null);
  assert.deepEqual(readJson(saved), { userId: 'U', username: 'getjuniper', pageId: 'P', pageName: 'Juniper', token: 'page' });
});
