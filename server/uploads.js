import { open } from 'node:fs/promises';
import { checkFile, checkThumbnail, toResource } from './video.js';

const CHUNK = 8 * 1024 * 1024; // must be a multiple of 256 KB
const MAX_RETRIES = 8;
const THUMBNAIL_CHECKS = 45; // every 20 seconds, so 15 minutes
const RETRIABLE = [429, 500, 502, 503, 504];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Uploads videos with YouTube's resumable protocol, in the background. */
export function createUploads({ google, youtube, pause = wait, now = Date.now, chunkSize = CHUNK, api = 'https://www.googleapis.com' }) {
  const { request, failure } = google;
  const jobs = new Map();

  /** Repeats a step after dropped connections and temporary YouTube errors, waiting longer each time. */
  async function retrying(job, step) {
    for (let failures = 0; ; ) {
      const before = job.sent;
      let problem;
      try {
        const response = await step(failures > 0);
        if (!RETRIABLE.includes(response.status)) return response;
        const error = await failure(response);
        if (response.status === 429) throw Object.assign(error, { final: true });
        problem = error;
      } catch (error) {
        // fetch reports network trouble as a TypeError or a timeout; anything else will not fix itself.
        if (error.final || !(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
        problem = new Error('The connection to YouTube kept dropping.');
      }
      failures = job.sent > before ? 1 : failures + 1;
      if (failures > MAX_RETRIES) throw problem;
      await pause(Math.random() * Math.min(2 ** failures, 64) * 1000);
    }
  }

  async function startSession(job) {
    const response = await retrying(job, () => request(`${api}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(job.file.size),
        'X-Upload-Content-Type': 'application/octet-stream',
      },
      body: JSON.stringify(job.resource),
    }));
    if (!response.ok) throw await failure(response);
    await response.body?.cancel();
    const session = response.headers.get('location');
    if (!session) throw new Error('YouTube did not open an upload.');
    return session;
  }

  async function send(job) {
    const { path, size, modified } = job.file;
    const session = await startSession(job);
    const handle = await open(path, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(chunkSize, size));
      const received = (response) => {
        const last = response.headers.get('range')?.match(/-(\d+)$/)?.[1];
        job.sent = last === undefined ? 0 : Number(last) + 1;
      };

      for (let stalls = 0; ; ) {
        const before = job.sent;
        const response = await retrying(job, async (afterFailure) => {
          if (afterFailure) {
            // Ask what arrived. If everything did, this returns the finished video.
            const check = await request(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${size}` } });
            if (check.status !== 308) return check;
            received(check);
            await check.body?.cancel();
          }
          const info = await handle.stat();
          if (info.size !== size || info.mtimeMs !== modified) throw new Error('The video file changed during the upload. Nothing was published.');
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - job.sent), job.sent);
          return request(session, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${job.sent}-${job.sent + bytesRead - 1}/${size}` },
            body: buffer.subarray(0, bytesRead),
          });
        });
        if (response.status === 308) {
          received(response);
          await response.body?.cancel();
          stalls = job.sent > before ? 0 : stalls + 1;
          if (stalls > MAX_RETRIES) throw new Error('YouTube stopped accepting the file.');
          if (stalls) await pause(1000);
          continue;
        }
        if (response.status === 404) throw new Error('YouTube closed the upload before it finished. Nothing was published, so it is safe to start again.');
        if (!response.ok) throw await failure(response);
        job.sent = size;
        return await response.json();
      }
    } finally {
      await handle.close();
    }
  }

  /** YouTube ignores a thumbnail on a Short until the video has been processed, so wait for that first. */
  async function finish(job) {
    job.video = await send(job);
    if (!job.thumbnail) return;
    job.state = 'waiting to set the thumbnail';
    try {
      for (let check = 0; check < THUMBNAIL_CHECKS; check++) {
        const state = (await youtube.state([job.video.id]))[0]?.processing;
        if (state && state !== 'processing') break;
        await pause(20_000);
      }
      await youtube.setThumbnail(job.video.id, job.thumbnail);
    } catch (error) {
      job.thumbnailProblem = `The video is uploaded, but its thumbnail was not set: ${error.message}`; // never lose the video over it
    }
  }

  const describe = (job) => ({
    upload: job.id,
    file: job.file.path,
    title: job.resource.snippet.title,
    state: job.state,
    percentSent: Math.floor((job.sent / job.file.size) * 100),
    ...(job.error && { problem: job.error }),
    ...(job.thumbnailProblem && { thumbnailProblem: job.thumbnailProblem }),
    ...(job.video && {
      videoId: job.video.id,
      link: `https://youtu.be/${job.video.id}`,
      studio: `https://studio.youtube.com/video/${job.video.id}/edit`,
      channel: job.video.snippet?.channelTitle,
      visibility: job.video.status?.privacyStatus,
      publishAt: job.video.status?.publishAt,
    }),
  });

  const settle = (job, seconds) => Promise.race([job.done, pause(seconds * 1000)]);

  return {
    /** Starts an upload, and returns when it finishes or after waitSeconds, whichever is first. */
    async upload({ file: path, thumbnail, ...input }, waitSeconds = 40) {
      const file = checkFile(path);
      if (thumbnail !== undefined) checkThumbnail(thumbnail);
      const resource = toResource(input, now());
      if ([...jobs.values()].some((job) => !job.settled && job.file.path === file.path)) {
        throw new Error('That file is already uploading. Use youtube_upload_status to follow it.');
      }
      const job = { id: String(jobs.size + 1), file, resource, thumbnail, state: 'uploading', sent: 0, settled: false };
      jobs.set(job.id, job);
      job.done = finish(job).then(
        () => Object.assign(job, { state: 'uploaded', settled: true }),
        (error) => Object.assign(job, { state: 'failed', settled: true, error: error.message }),
      );
      await settle(job, waitSeconds);
      return describe(job);
    },

    /** Every upload since the app started, with YouTube's processing state for the finished ones. */
    async status(waitSeconds = 0) {
      const active = [...jobs.values()].filter((job) => !job.settled);
      if (active.length && waitSeconds) await settle({ done: Promise.race(active.map((job) => job.done)) }, waitSeconds);
      const uploads = [...jobs.values()].map(describe);
      const ids = uploads.flatMap((upload) => upload.videoId ?? []).slice(-50);
      for (const { id, ...state } of ids.length ? await youtube.state(ids) : []) {
        Object.assign(uploads.find((upload) => upload.videoId === id), state);
      }
      return uploads;
    },
  };
}
