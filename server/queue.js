import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, readJson, writeJson } from './store.js';

const LATE = 6 * 3_600_000; // a post this late is probably no longer wanted
const MAX_TRIES = 5; // the timer runs every 5 minutes, so about 25 minutes
const STALE = 2 * 60_000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The Instagram queue, one file per post. Claude's app and the Windows timer both use it,
 * so a lock makes sure that only one of them posts or edits at a time.
 */
export function createQueue({ instagram, home = HOME, now = Date.now }) {
  const folder = join(home, 'queue');
  const lock = join(home, 'lock');
  const fileOf = (id) => {
    if (!/^[a-z0-9]{8}$/.test(id)) throw new Error(`There is no post "${id}".`);
    return join(folder, `${id}.json`);
  };
  const save = (post) => writeJson(fileOf(post.id), post);

  function load(id) {
    const post = readJson(fileOf(id));
    if (!post) throw new Error(`There is no post "${id}".`);
    return post;
  }

  function all() {
    mkdirSync(folder, { recursive: true });
    return readdirSync(folder).filter((name) => /^[a-z0-9]{8}\.json$/.test(name)).map((name) => readJson(join(folder, name)))
      .sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
  }

  /** Runs `work` alone. Returns false without running it when someone else holds the lock. */
  async function alone(work) {
    mkdirSync(home, { recursive: true });
    const held = statSync(lock, { throwIfNoEntry: false });
    if (held && Date.now() - held.mtimeMs > STALE) {
      const old = `${lock}.${randomBytes(4).toString('hex')}`;
      try { renameSync(lock, old); rmSync(old, { recursive: true }); } catch { /* the other process took it over first */ }
    }
    try {
      mkdirSync(lock);
    } catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    const token = randomBytes(8).toString('hex');
    writeFileSync(join(lock, 'owner'), token);
    // After sleep, this process can wake up to find that another one has taken over.
    const stillOurs = () => { try { return readFileSync(join(lock, 'owner'), 'utf8') === token; } catch { return false; } };
    const beat = setInterval(() => { try { if (stillOurs()) utimesSync(lock, new Date(), new Date()); } catch { /* checked again next beat */ } }, 20_000);
    try {
      await work(stillOurs);
      return true;
    } finally {
      clearInterval(beat);
      if (stillOurs()) rmSync(lock, { recursive: true, force: true });
    }
  }

  async function edit(id, change) {
    for (let tries = 0; ; tries++) {
      let result;
      const done = await alone(() => {
        const post = load(id);
        if (post.state === 'posted' || post.state === 'cancelled') throw new Error(`That post is already ${post.state}.`);
        result = change(post);
        save(result);
      });
      if (done) return result;
      if (tries >= 10) throw new Error('A post is going out right now. Try again in a minute.');
      await wait(500);
    }
  }

  async function attempt(post, stillOurs) {
    if (!post.tries && now() - Date.parse(post.publishAt) > LATE) {
      return save({ ...post, state: 'missed', problem: 'The computer was off or offline for more than 6 hours after the posting time. Give it a new time to post it.' });
    }
    post.tries = (post.tries ?? 0) + 1;
    save(post);
    try {
      let state = post.container && await instagram.containerState(post.container);
      if (state === 'EXPIRED' || state === 'ERROR') state = post.container = undefined;
      if (!post.container) {
        const container = await instagram.prepare(post.content);
        if (!stillOurs()) return;
        post.container = container;
        save(post); // from here on, a second try continues with this container, so nothing is posted twice
      }
      if (!stillOurs()) return;
      const result = state === 'PUBLISHED' ? { link: undefined } : await instagram.publish(post.container);
      save({ ...post, state: 'posted', postedAt: new Date(now()).toISOString(), problem: undefined, ...result });
    } catch (error) {
      if (!stillOurs()) return;
      const again = error.temporary && post.tries < MAX_TRIES;
      save({ ...post, state: again ? 'waiting' : 'failed', problem: error.message });
    }
  }

  return {
    all,
    load,

    add(content, publishAt) {
      const post = { id: randomBytes(4).toString('hex'), publishAt, state: 'waiting', account: instagram.username(), content };
      save(post);
      return post;
    },

    cancel: (id) => edit(id, (post) => ({ ...post, state: 'cancelled' })),

    /** Also brings a failed or missed post back. */
    change: (id, { publishAt, caption }, check) => edit(id, (post) => {
      const content = caption === undefined ? post.content : check({ ...post.content, caption });
      return {
        ...post, content, publishAt: publishAt ?? post.publishAt, state: 'waiting', tries: 0, problem: undefined,
        container: caption === undefined ? post.container : undefined, // the caption is part of the container
      };
    }),

    /** Posts everything that is due, or one post. Returns false when another process is already posting. */
    runDue: (only) => alone(async (stillOurs) => {
      const due = (post) => post.state === 'waiting' && Date.parse(post.publishAt) <= now() && (!only || post.id === only);
      for (const { id } of all().filter(due)) {
        if (!stillOurs()) return;
        const post = load(id);
        if (!due(post)) continue;
        if (post.account !== instagram.username()) save({ ...post, state: 'failed', problem: `This post was made for @${post.account}, but @${instagram.username()} is connected now.` });
        else await attempt(post, stillOurs);
      }
    }),
  };
}
