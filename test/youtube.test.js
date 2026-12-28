import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createChannels } from '../server/channels.js';
import { createGoogle } from '../server/google.js';
import { createGoogleAuth } from '../server/google-auth.js';
import { createUploads } from '../server/uploads.js';
import { checkFile, toResource } from '../server/video.js';
import { createYouTube } from '../server/youtube.js';
import { fakeServer, file, folder, jpeg } from './helpers.js';

const KB = 1024, CHUNK = 256 * KB;
const basic = { title: 'T', madeForKids: false, alteredContent: true };
const NOW = Date.parse('2026-12-27T00:00:00Z');
const VIDEO = 'abcdefghijk';

function connect(g) {
  const auth = { token: async ({ renew } = {}) => (renew ? 'fresh' : 'old') };
  const google = createGoogle({ auth });
  const youtube = createYouTube({ google, now: () => NOW, api: g.url, analyticsApi: g.url, reportingApi: g.url });
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms === 40_000 ? ms : 0).unref());
  return { youtube, uploads: createUploads({ google, youtube, api: g.url, chunkSize: CHUNK, pause, now: () => NOW }) };
}

/** Takes a resumable upload the way YouTube does. `trouble` can take over any file request. */
async function uploadServer(t, { trouble = () => false, refuse, processing = ['succeeded'] } = {}) {
  const state = { bytes: Buffer.alloc(0), sessions: 0, ranges: [], order: [] };
  let size;
  const g = await fakeServer(t, (call) => {
    const done = () => ({ status: 201, id: VIDEO, snippet: { ...state.resource.snippet, channelTitle: 'Juniper' } });
    if (call.path.endsWith('/thumbnails/set')) { state.order.push('thumbnail'); return state.badThumbnail ? { status: 403, error: { message: 'no' } } : {}; }
    if (call.path === '/youtube/v3/videos') {
      state.order.push('check');
      return { items: [{ id: VIDEO, status: { privacyStatus: 'private', uploadStatus: 'processed' }, processingDetails: { processingStatus: processing.length > 1 ? processing.shift() : processing[0] } }] };
    }
    if (call.path === '/upload/youtube/v3/videos') {
      state.sessions++;
      if (refuse) return { status: refuse[0], error: { errors: [{ reason: refuse[1] }] } };
      state.resource = JSON.parse(call.body); size = Number(call.headers['x-upload-content-length']);
      return { headers: { Location: `${g.url}/session` } };
    }
    const range = call.headers['content-range'];
    const more = () => ({ status: 308, headers: state.bytes.length ? { Range: `bytes=0-${state.bytes.length - 1}` } : {} });
    if (range.startsWith('bytes */')) return state.bytes.length === size ? done() : more();
    state.ranges.push(range);
    const taken = trouble({ call, state });
    if (taken) return taken;
    assert.equal(Number(range.match(/ (\d+)-/)[1]), state.bytes.length, 'chunks must follow on');
    state.bytes = Buffer.concat([state.bytes, call.body]);
    return state.bytes.length === size ? done() : more();
  });
  return { g, state, ...connect(g) };
}

test('uploads the whole file, private by default', async (t) => {
  const { uploads, state } = await uploadServer(t);
  const data = randomBytes(600 * KB);
  const result = await uploads.upload({ file: file('a.mp4', data), ...basic });
  assert.equal(result.state, 'uploaded', result.problem);
  assert.equal(result.link, `https://youtu.be/${VIDEO}`);
  assert.ok(state.bytes.equals(data));
  assert.deepEqual(state.resource.status, { privacyStatus: 'private', selfDeclaredMadeForKids: false, containsSyntheticMedia: true });
  assert.equal((await uploads.status())[0].processing, 'succeeded');
});

test('schedules through YouTube itself', async (t) => {
  const { uploads, state } = await uploadServer(t);
  await uploads.upload({ file: file('a.mp4', randomBytes(10)), ...basic, publishAt: '2027-01-05T18:00:00+05:30' });
  assert.equal(state.resource.status.privacyStatus, 'private');
  assert.equal(state.resource.status.publishAt, '2027-01-05T12:30:00.000Z');
});

test('resumes after errors and dropped connections, and never uploads twice', async (t) => {
  let n = 0;
  const { uploads, state } = await uploadServer(t, { trouble: ({ call, state }) => {
    n++;
    if (n === 1) return { status: 503 };
    if (n === 3 || n === 4) { state.bytes = Buffer.concat([state.bytes, call.body]); call.req.socket.destroy(); return {}; } // arrived, but the answer was lost
    return null;
  } });
  const data = randomBytes(600 * KB);
  const result = await uploads.upload({ file: file('a.mp4', data), ...basic });
  assert.equal(result.state, 'uploaded', result.problem);
  assert.ok(state.bytes.equals(data));
  assert.equal(state.sessions, 1);
});

test('explains refusals and does not retry a used-up daily limit', async (t) => {
  const { uploads, state } = await uploadServer(t, { refuse: [429, 'rateLimitExceeded'] });
  const result = await uploads.upload({ file: file('a.mp4', randomBytes(10)), ...basic });
  assert.match(result.problem, /resets at midnight/);
  assert.equal(state.sessions, 1);
});

test('sets the thumbnail after processing, and keeps the video when that fails', async (t) => {
  const { uploads, state } = await uploadServer(t, { processing: ['processing', 'succeeded'] });
  const one = await uploads.upload({ file: file('a.mp4', randomBytes(10)), thumbnail: jpeg(), ...basic });
  assert.deepEqual(state.order, ['check', 'check', 'thumbnail']);
  assert.equal(one.thumbnailProblem, undefined);
  state.badThumbnail = true;
  state.bytes = Buffer.alloc(0);
  const two = await uploads.upload({ file: file('b.mp4', randomBytes(10)), thumbnail: jpeg(), ...basic });
  assert.equal(two.state, 'uploaded');
  assert.match(two.thumbnailProblem, /thumbnail was not set/);
});

test('changing one field keeps the others', async (t) => {
  let current = {
    id: VIDEO, snippet: { title: 'Old', description: 'D', tags: ['x'], categoryId: '28', defaultLanguage: 'en' },
    status: { privacyStatus: 'private', publishAt: '2027-01-05T12:30:00Z', embeddable: false, license: 'youtube', selfDeclaredMadeForKids: false, containsSyntheticMedia: true, uploadStatus: 'processed' },
  };
  const g = await fakeServer(t, ({ method, body }) => {
    if (method === 'PUT') current = JSON.parse(body);
    return { items: [current] };
  });
  const { youtube } = connect(g);
  await youtube.updateVideo({ video: `https://youtu.be/${VIDEO}`, title: 'New' });
  assert.deepEqual(current.snippet, { title: 'New', description: 'D', tags: ['x'], categoryId: '28', defaultLanguage: 'en' });
  assert.deepEqual(current.status, { privacyStatus: 'private', publishAt: '2027-01-05T12:30:00Z', embeddable: false, license: 'youtube', selfDeclaredMadeForKids: false, containsSyntheticMedia: true });
  await youtube.updateVideo({ video: VIDEO, visibility: 'public' });
  assert.equal(current.status.publishAt, undefined);
  assert.equal(current.status.privacyStatus, 'public');
  await assert.rejects(youtube.updateVideo({ video: VIDEO, publishAt: '2027-01-05T18:00:00Z' }), /Only a private video/);
});

test('reads analytics as rows, and checks which report fits', async (t) => {
  const g = await fakeServer(t, () => ({ columnHeaders: [{ name: 'day' }, { name: 'views' }], rows: [['2026-12-01', 5]] }));
  const { youtube } = connect(g);
  assert.deepEqual(await youtube.analytics({ report: 'search_terms', video: VIDEO }), [{ day: '2026-12-01', views: 5 }]);
  const { query } = g.calls[0];
  assert.equal(query.startDate, '2026-11-29');
  assert.equal(query.filters, `video==${VIDEO};insightTrafficSourceType==YT_SEARCH`);
  await assert.rejects(youtube.analytics({ report: 'retention' }), /needs a video/);
});

test('adds up thumbnail click rates, using the corrected file for a day', async (t) => {
  const jobs = [];
  const csv = (n, rate) => `date,channel_id,video_id,video_thumbnail_impressions,video_thumbnail_impressions_ctr\n20261201,c,v1,${n},${rate}\n`;
  const g = await fakeServer(t, ({ method, path }) => {
    if (path === '/v1/jobs' && method === 'POST') { jobs.push({ id: 'j', reportTypeId: 'channel_reach_basic_a1' }); return {}; }
    if (path === '/v1/jobs') return { jobs };
    if (path === '/v1/jobs/j/reports') return { reports: [
      { startTime: '1', createTime: '1', downloadUrl: `${g.url}/wrong` }, { startTime: '1', createTime: '2', downloadUrl: `${g.url}/one` }, { startTime: '2', createTime: '2', downloadUrl: `${g.url}/two` },
    ] };
    return { text: { '/one': csv(100, 0.1), '/two': csv(300, 0.02), '/wrong': csv(9999, 1) }[path] };
  });
  const { youtube } = connect(g);
  assert.equal((await youtube.thumbnailClicks({})).ready, false);
  assert.deepEqual((await youtube.thumbnailClicks({})).videos, [{ video: 'v1', impressions: 400, clickRate: 0.04 }]);
});

/** Two channels behind one Google account. `picked` is the one chosen on Google's sign-in page. */
async function twoChannels(t) {
  const state = { picked: 'juniper', refused: null };
  const g = await fakeServer(t, (call) => {
    if (call.path === '/token') {
      const form = call.form();
      const who = form.refresh_token?.slice(8) ?? state.picked;
      if (state.refused === who) return { status: 400, error: 'invalid_grant' };
      return { access_token: `access-${who}`, expires_in: 3600, refresh_token: `refresh-${who}`, scope: opened.at(-1).searchParams.get('scope') };
    }
    const who = call.headers.authorization?.replace('Bearer access-', '');
    if (call.path === '/youtube/v3/channels') return { items: [{ id: `UC-${who}`, snippet: { title: { juniper: 'Juniper', maple: 'Maple World' }[who], customUrl: `@get${who}` }, statistics: {} }] };
    if (call.path === '/youtube/v3/playlists') return { items: [{ id: who, snippet: { title: who }, contentDetails: {}, status: {} }] };
    if (call.path === '/upload/youtube/v3/videos') return { headers: { Location: `${g.url}/session` } };
    if (call.path === '/session') return { status: 201, id: VIDEO, snippet: { channelTitle: who } };
    return undefined;
  });
  const opened = [];
  const saved = join(folder(), 'youtube.json');
  const make = () => createGoogleAuth({ clientId: 'id', clientSecret: 's', file: saved, tokenUrl: `${g.url}/token`, api: g.url, openBrowser: (url) => opened.push(new URL(url)) });
  const auth = make();
  const signIn = async (picked) => {
    state.picked = picked;
    await auth.connect();
    const link = opened.at(-1).searchParams;
    await fetch(`${link.get('redirect_uri')}/?${new URLSearchParams({ state: link.get('state'), code: 'c' })}`);
    assert.equal(auth.signInState().error, null);
  };
  return { g, state, auth, make, signIn, channels: (from = auth) => createChannels({ auth: from, options: { api: g.url, pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()) } }) };
}

test('keeps both channels connected, and never guesses between them', async (t) => {
  const { state, auth, make, signIn, channels } = await twoChannels(t);
  assert.throws(() => channels().use(), /No channel is connected/);
  await signIn('juniper');
  assert.equal((await channels().use().youtube.playlists())[0].id, 'juniper'); // one channel needs no name
  await signIn('maple');
  await signIn('juniper'); // signing in again renews it, and does not add it twice
  assert.deepEqual(auth.channels().map(({ name }) => name).sort(), ['Juniper', 'Maple World']);

  const later = channels(make()); // after a restart
  assert.throws(() => later.use(), /Say which channel: .*Maple World/);
  assert.throws(() => later.use('Other'), /No connected channel is called "Other"/);
  for (const [name, id] of [['juniper', 'juniper'], ['@getmaple', 'maple'], ['MAPLE world', 'maple'], ['UC-juniper', 'juniper']]) {
    assert.equal((await later.use(name).youtube.playlists())[0].id, id);
  }
  state.refused = 'juniper';
  const read = await channels(make()).each(({ youtube }) => youtube.channel());
  assert.match(read.find(({ channel }) => channel === 'Juniper').problem, /expired or was removed/);
  assert.equal(read.find(({ channel }) => channel === 'Maple World').name, 'Maple World');
});

test('sends the same file to each channel with its own sign-in', async (t) => {
  const { g, signIn, channels } = await twoChannels(t);
  await signIn('juniper');
  await signIn('maple');
  const both = channels();
  const path = file('a.mp4', randomBytes(10));
  const sent = await Promise.all(['Juniper', 'Maple World'].map((name) => both.use(name).uploads.upload({ file: path, ...basic })));
  assert.deepEqual(sent.map(({ state, channel }) => [state, channel]), [['uploaded', 'juniper'], ['uploaded', 'maple']]);
  assert.deepEqual(g.calls.filter(({ path }) => path === '/upload/youtube/v3/videos').map(({ headers }) => headers.authorization).sort(), ['Bearer access-juniper', 'Bearer access-maple']);
});

test('signs in with Google, keeps it, and refuses forged or partial answers', async (t) => {
  let expired = false, partial = false, last;
  const g = await fakeServer(t, (call) => {
    if (call.path !== '/token') return { items: [{ id: 'UC1', snippet: { title: 'Juniper' }, statistics: {} }] };
    last = call.form();
    if (expired) return { status: 400, error: 'invalid_grant' };
    return { access_token: 'a', expires_in: 3600, refresh_token: 'r', scope: partial ? 'x' : opened.at(-1).searchParams.get('scope') };
  });
  const opened = [];
  const saved = join(folder(), 'youtube.json');
  const auth = createGoogleAuth({ clientId: 'id', clientSecret: 's', file: saved, tokenUrl: `${g.url}/token`, api: g.url, openBrowser: (url) => opened.push(new URL(url)) });
  const back = async (state) => {
    await auth.connect();
    const link = opened.at(-1).searchParams;
    await fetch(`${link.get('redirect_uri')}/?${new URLSearchParams({ state: state ?? link.get('state'), code: 'c' })}`);
    return link;
  };
  await back('forged');
  assert.match(auth.signInState().error, /did not match/);
  partial = true;
  await back();
  assert.match(auth.signInState().error, /permissions are needed/);
  assert.equal(auth.isConnected(), false);
  partial = false;
  const link = await back();
  assert.equal(auth.signInState().error, null);
  assert.equal(createHash('sha256').update(last.code_verifier).digest('base64url'), link.get('code_challenge'));
  const later = createGoogleAuth({ clientId: 'id', clientSecret: 's', file: saved, tokenUrl: `${g.url}/token` });
  assert.equal(await later.token({ channel: later.pick() }), 'a');
  expired = true;
  await assert.rejects(later.token({ channel: 'UC1', renew: true }), /expired or was removed/);
});

test("checks details against YouTube's limits", () => {
  const make = (extra) => () => toResource({ ...basic, ...extra }, NOW);
  assert.throws(make({ title: 'x'.repeat(101) }), /1 to 100/);
  assert.throws(make({ title: 'a <b>' }), /does not allow/);
  assert.throws(make({ publishAt: '2027-01-05T18:00:00' }), /time zone/);
  assert.throws(make({ publishAt: '2026-01-05T18:00:00Z' }), /future/);
  assert.throws(make({ publishAt: '2027-01-05T18:00:00Z', visibility: 'public' }), /private/);
  assert.throws(() => checkFile('clip.mp4'), /full path/);
});
