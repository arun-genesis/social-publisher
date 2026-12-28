import { openAsBlob, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';

const VERSION = 'v27.0';
const MB = 1024 ** 2;
const VIDEO = ['.mp4', '.mov'];
const IMAGE = ['.jpg', '.jpeg'];
const TEMPORARY = [1, 2, 4, 17, 32, 341, 613]; // Meta's codes for "busy" and "too many requests"
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isVideo = (path) => VIDEO.includes(extname(path).toLowerCase());

function checkMedia(path, type) {
  if (!isAbsolute(path)) throw new Error('Give the full path of each file, such as D:\\Videos\\reel.mp4.');
  const kind = extname(path).toLowerCase();
  const allowed = { reel: VIDEO, image: IMAGE }[type] ?? [...VIDEO, ...IMAGE];
  if (!allowed.includes(kind)) throw new Error(`Instagram does not accept ${kind || 'that file'} here. Use ${allowed.join(', ')}.`);
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0) throw new Error(`There is no usable file at ${path}`);
  const limit = !isVideo(path) ? 8 : type === 'reel' ? 300 : 100;
  if (info.size > limit * MB) throw new Error(`Instagram accepts up to ${limit} MB for this. ${path} is ${Math.ceil(info.size / MB)} MB.`);
  if (!isVideo(path) && readFileSync(path).readUInt16BE(0) !== 0xffd8) throw new Error(`${path} is not really a JPEG. Instagram only accepts JPEG pictures.`);
  return { path, size: info.size, modified: info.mtimeMs };
}

/** Checks a post against Instagram's limits before it is queued, and returns what the timer needs. */
export function checkPost({ type, files, caption = '', aiGenerated, shareToFeed, coverSeconds, coverImage, collaborators, trial }) {
  const expected = { carousel: [2, 20] }[type] ?? [1, 1];
  if (files.length < expected[0] || files.length > expected[1]) throw new Error(type === 'carousel' ? 'A carousel needs 2 to 20 files.' : `A ${type} needs exactly one file.`);
  if ([...caption].length > 2200) throw new Error('The caption can have up to 2,200 characters.');
  if ((caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).length > 30) throw new Error('Instagram allows up to 30 hashtags.');
  if ((caption.match(/(?<![\w.])@[\w.]+/g) ?? []).length > 20) throw new Error('Instagram allows up to 20 @ mentions.');
  if (type === 'story' && (caption || collaborators)) throw new Error('Stories cannot have a caption or collaborators.');
  if (type !== 'reel' && (shareToFeed !== undefined || coverSeconds !== undefined || coverImage !== undefined || trial !== undefined)) {
    throw new Error('shareToFeed, coverSeconds, coverImage and trial are for reels only.');
  }
  if (coverSeconds < 0) throw new Error('coverSeconds cannot be negative.');
  if (collaborators?.length > 3) throw new Error('Instagram allows up to 3 collaborators.');
  return {
    type, caption, aiGenerated, shareToFeed, coverSeconds, collaborators, trial,
    files: files.map((path) => checkMedia(path, type)),
    ...(coverImage !== undefined && { coverImage: checkMedia(coverImage, 'image') }),
  };
}

/** The connected Instagram account: publishing, numbers, comments and public look-ups. */
export function createInstagram({
  auth, fetch = globalThis.fetch, pause = wait, now = Date.now,
  graph = `https://graph.facebook.com/${VERSION}`, uploadHost = `https://rupload.facebook.com/ig-api-upload/${VERSION}`,
}) {
  async function send(url, options, minutes = 1) {
    let response;
    try {
      response = await fetch(url, { ...options, signal: AbortSignal.timeout(minutes * 60_000) });
    } catch (cause) {
      throw Object.assign(new Error('Instagram could not be reached.'), { temporary: true, unanswered: true, cause });
    }
    const body = await response.json().catch(() => ({}));
    const error = body.error ?? (body.debug_info && { message: body.debug_info.message, is_transient: body.debug_info.retriable });
    if (response.ok && !error) return body;
    if (error?.code === 190) throw new Error('The Instagram sign-in has expired or was removed. Use connect_instagram to sign in.');
    throw Object.assign(new Error(`Instagram refused the request: ${error?.error_user_msg ?? error?.message ?? `error ${response.status}`}`), {
      temporary: Boolean(error?.is_transient) || TEMPORARY.includes(error?.code) || response.status >= 500,
    });
  }

  async function call(path, { method = 'GET', params = {} } = {}) {
    const { token } = auth.account();
    const values = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined));
    const get = method === 'GET';
    return send(`${graph}/${path}${get && values.size ? `?${values}` : ''}`, { method, headers: { Authorization: `Bearer ${token}` }, ...(!get && { body: values }) });
  }

  function unchanged({ path, size, modified }) {
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info) throw new Error(`The file is gone: ${path}`);
    if (info.size !== size || info.mtimeMs !== modified) throw new Error(`The file changed after it was scheduled: ${path}`);
  }

  /**
   * Instagram takes videos straight from this computer, but only accepts pictures as a web link.
   * An unpublished photo on the account's own Page gives one, and it never shows on the Page.
   */
  async function pictureLink(file) {
    unchanged(file);
    const { token, pageId } = auth.account();
    const form = new FormData();
    form.set('source', await openAsBlob(file.path, { type: 'image/jpeg' }), 'picture.jpg');
    form.set('published', 'false');
    form.set('temporary', 'true'); // Meta removes it after about a day
    const { id } = await send(`${graph}/${pageId}/photos`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form }, 5);
    const { images = [] } = await call(id, { params: { fields: 'images' } });
    const largest = images.sort((a, b) => b.width - a.width)[0];
    if (!largest) throw new Error('Meta did not return a link for the picture.');
    return largest.source;
  }

  async function status(container) {
    return call(container, { params: { fields: 'status_code,status' } });
  }

  async function ready(container) {
    for (let check = 0; check < 60; check++) {
      const { status_code: code, status: detail } = await status(container);
      if (code === 'FINISHED' || code === 'PUBLISHED') return code;
      if (code === 'ERROR' || code === 'EXPIRED') throw new Error(`Instagram could not process the file: ${detail ?? code}`);
      await pause(10_000);
    }
    throw Object.assign(new Error('Instagram is still processing the file.'), { temporary: true });
  }

  /** Makes one container and sends its file. Nothing is visible on Instagram yet. */
  async function container(file, params) {
    const { userId, token } = auth.account();
    if (!isVideo(file.path)) return (await call(`${userId}/media`, { method: 'POST', params: { ...params, image_url: await pictureLink(file) } })).id;
    unchanged(file);
    const { id } = await call(`${userId}/media`, { method: 'POST', params: { ...params, upload_type: 'resumable' } });
    await send(`${uploadHost}/${id}`, {
      method: 'POST',
      headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(file.size), 'Content-Type': 'application/octet-stream' },
      body: await openAsBlob(file.path),
    }, 30);
    return id;
  }

  async function build(post) {
    const { userId } = auth.account();
    const shared = {
      caption: post.caption || undefined,
      collaborators: post.collaborators?.length ? JSON.stringify(post.collaborators) : undefined,
      is_ai_generated: post.aiGenerated ? 'true' : undefined,
    };
    if (post.type === 'carousel') {
      const children = [];
      for (const file of post.files) {
        const child = await container(file, { is_carousel_item: 'true', media_type: isVideo(file.path) ? 'VIDEO' : undefined });
        await ready(child);
        children.push(child);
      }
      return (await call(`${userId}/media`, { method: 'POST', params: { ...shared, media_type: 'CAROUSEL', children: children.join(',') } })).id;
    }
    const [file] = post.files;
    if (post.type === 'image') return container(file, shared);
    if (post.type === 'story') return container(file, { media_type: 'STORIES', is_ai_generated: shared.is_ai_generated });
    return container(file, {
      ...shared,
      media_type: 'REELS',
      share_to_feed: post.shareToFeed === undefined ? undefined : String(post.shareToFeed),
      thumb_offset: post.coverSeconds === undefined ? undefined : String(Math.round(post.coverSeconds * 1000)),
      cover_url: post.coverImage && await pictureLink(post.coverImage),
      trial_params: post.trial ? JSON.stringify({ graduation_strategy: 'MANUAL' }) : undefined,
    });
  }

  async function insights(path, params) {
    const { data = [] } = await call(`${path}/insights`, { params });
    return Object.fromEntries(data.map((item) => [item.name, item.total_value?.value ?? item.values?.[0]?.value ?? null]));
  }

  const METRICS = {
    REELS: 'views,reach,likes,comments,shares,saved,total_interactions,ig_reels_avg_watch_time,ig_reels_video_view_total_time,reels_skip_rate',
    FEED: 'views,reach,likes,comments,shares,saved,total_interactions,follows,profile_visits',
  };

  return {
    username: () => auth.account().username,

    /** Everything up to the moment of publishing. The returned container lasts 24 hours. */
    async prepare(post) {
      const id = await build(post);
      await ready(id);
      return id;
    },

    /** What became of a container from an earlier try: PUBLISHED, FINISHED, IN_PROGRESS, ERROR or EXPIRED. */
    containerState: async (id) => (await status(id)).status_code,

    /** Publishes a prepared container. Asks Instagram what happened before calling an unclear answer a failure. */
    async publish(id) {
      let media;
      try {
        media = (await call(`${auth.account().userId}/media_publish`, { method: 'POST', params: { creation_id: id } })).id;
      } catch (error) {
        // Instagram can report an error, or not answer, and still publish.
        await pause(5000);
        if ((await status(id)).status_code !== 'PUBLISHED') throw error;
      }
      const { permalink } = media ? await call(media, { params: { fields: 'permalink' } }).catch(() => ({})) : {};
      return { mediaId: media, link: permalink ?? `https://www.instagram.com/${auth.account().username}/` };
    },

    async account() {
      const { userId } = auth.account();
      const { id: _id, ...profile } = await call(userId, { params: { fields: 'username,name,followers_count,follows_count,media_count' } });
      return profile;
    },

    /** The account's own posts with their numbers. */
    async posts({ limit = 25 }) {
      const { userId } = auth.account();
      const { data = [] } = await call(`${userId}/media`, { params: { fields: 'id,caption,permalink,timestamp,media_type,media_product_type,like_count,comments_count', limit } });
      const posts = [];
      for (const item of data) {
        const numbers = await insights(item.id, { metric: METRICS[item.media_product_type] ?? METRICS.FEED })
          .catch((error) => ({ numbersProblem: error.message }));
        posts.push({
          id: item.id, type: item.media_product_type === 'REELS' ? 'reel' : item.media_type.toLowerCase(), caption: item.caption ?? '', link: item.permalink,
          publishedAt: item.timestamp, likes: item.like_count, comments: item.comments_count, ...numbers,
        });
      }
      return posts;
    },

    async insights({ days = 28 }) {
      const { userId } = auth.account();
      const total = { views: 0, reach: null };
      const until = Math.floor(now() / 1000);
      const range = { period: 'day', metric_type: 'total_value' };
      // Instagram answers for at most 30 days at once.
      for (let end = until, left = days; left > 0; left -= 30) {
        const since = end - Math.min(left, 30) * 86_400;
        const part = await insights(userId, { ...range, since, until: end, metric: 'views,reach,accounts_engaged,total_interactions,likes,comments,shares,saves,profile_views' });
        for (const [name, value] of Object.entries(part)) {
          // Reach counts people, so two periods cannot be added up.
          if (['reach', 'accounts_engaged'].includes(name)) total[name] = days <= 30 ? value : 'only available for 30 days or less';
          else total[name] = (total[name] ?? 0) + (value ?? 0);
        }
        end = since;
      }
      return { days, ...total };
    },

    async comments({ postId, limit = 50 }) {
      const { username } = auth.account();
      const { data = [] } = await call(`${postId}/comments`, { params: { fields: 'id,text,username,timestamp,like_count,replies{username}', limit } });
      return data.map((item) => ({
        commentId: item.id, author: item.username, text: item.text, likes: item.like_count, publishedAt: item.timestamp,
        answeredByUs: (item.replies?.data ?? []).some((reply) => reply.username === username),
      }));
    },

    async reply({ commentId, text }) {
      return { replied: (await call(`${commentId}/replies`, { method: 'POST', params: { message: text } })).id };
    },

    /** Public numbers of another professional account, compared with its own usual post. */
    async lookUp({ username, limit = 25 }) {
      const name = username.trim().replace(/^@/, '');
      if (!/^[\w.]{1,30}$/.test(name)) throw new Error('That is not an Instagram username.');
      const fields = `business_discovery.username(${name}){username,name,biography,followers_count,media_count,media.limit(${limit}){id,caption,permalink,timestamp,media_product_type,like_count,comments_count,view_count}}`;
      const { business_discovery: found } = await call(auth.account().userId, { params: { fields } });
      const { media, id: _id, ...profile } = found;
      const posts = (media?.data ?? []).map(({ id: _post, ...post }) => post);
      // Only reels carry a public view count.
      const views = posts.map((post) => post.view_count).filter((n) => n !== undefined).sort((a, b) => a - b);
      const typical = views.length ? views[views.length >> 1] : null;
      return {
        ...profile, typicalReelViews: typical,
        posts: posts.map((post) => ({ ...post, timesTypical: typical && post.view_count !== undefined ? Number((post.view_count / typical).toFixed(2)) : null })),
      };
    },
  };
}
