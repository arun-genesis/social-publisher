import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { checkThumbnail, toResource } from './video.js';

const EDITABLE_STATUS = ['privacyStatus', 'publishAt', 'license', 'embeddable', 'publicStatsViewable', 'selfDeclaredMadeForKids', 'containsSyntheticMedia'];
const VIEWS = 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,likes,comments,shares,subscribersGained';

/** The reports YouTube Analytics allows, by the name used in the tool. */
const REPORTS = {
  total: { metrics: `${VIEWS},subscribersLost` },
  day: { metrics: VIEWS, dimensions: 'day', sort: 'day' },
  video: { metrics: VIEWS, dimensions: 'video', sort: '-views', maxResults: 200, channelOnly: true },
  format: { metrics: 'views,estimatedMinutesWatched,averageViewDuration', dimensions: 'creatorContentType' },
  traffic: { metrics: 'views,estimatedMinutesWatched', dimensions: 'insightTrafficSourceType', sort: '-views' },
  search_terms: { metrics: 'views,estimatedMinutesWatched', dimensions: 'insightTrafficSourceDetail', filter: 'insightTrafficSourceType==YT_SEARCH', sort: '-views', maxResults: 25 },
  country: { metrics: 'views,estimatedMinutesWatched,averageViewDuration,subscribersGained', dimensions: 'country', sort: '-views' },
  device: { metrics: 'views,estimatedMinutesWatched', dimensions: 'deviceType', sort: '-views' },
  age_gender: { metrics: 'viewerPercentage', dimensions: 'ageGroup,gender' },
  retention: { metrics: 'audienceWatchRatio,relativeRetentionPerformance', dimensions: 'elapsedVideoTimeRatio', videoOnly: true },
};
export const REPORT_NAMES = Object.keys(REPORTS);
const REACH = 'channel_reach_basic_a1';

export function videoId(text) {
  const value = text.trim();
  const found = /(?:v=|youtu\.be\/|\/shorts\/|\/live\/|\/embed\/|\/video\/)([\w-]{11})/.exec(value) ?? /^([\w-]{11})$/.exec(value);
  if (!found) throw new Error(`"${text}" is not a video ID or link.`);
  return found[1];
}

const day = (time) => new Date(time).toISOString().slice(0, 10);

/** The connected channel: its videos, playlists, comments and numbers. */
export function createYouTube({
  google, now = Date.now, api = 'https://www.googleapis.com',
  analyticsApi = 'https://youtubeanalytics.googleapis.com', reportingApi = 'https://youtubereporting.googleapis.com',
}) {
  const data = (resource, options) => google.json(`${api}/youtube/v3/${resource}`, options);

  async function mine(part) {
    const [channel] = (await data('channels', { params: { part, mine: 'true' } })).items ?? [];
    if (!channel) throw new Error('That Google account has no YouTube channel. Use connect_youtube and pick the right one.');
    return channel;
  }

  const summary = (video) => ({
    id: video.id,
    title: video.snippet.title,
    visibility: video.status.privacyStatus,
    publishAt: video.status.publishAt,
    publishedAt: video.snippet.publishedAt,
    length: video.contentDetails?.duration,
    views: Number(video.statistics?.viewCount ?? 0),
    likes: Number(video.statistics?.likeCount ?? 0),
    comments: Number(video.statistics?.commentCount ?? 0),
    link: `https://youtu.be/${video.id}`,
  });

  async function setThumbnail(video, path) {
    checkThumbnail(path);
    const response = await google.request(`${api}/upload/youtube/v3/thumbnails/set?videoId=${video}&uploadType=media`, {
      method: 'POST',
      headers: { 'Content-Type': extname(path).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg' },
      body: readFileSync(path),
    });
    if (!response.ok) throw await google.failure(response);
    await response.body?.cancel();
  }

  return {
    setThumbnail,

    async channel() {
      const { id, snippet, statistics } = await mine('snippet,statistics');
      return { name: snippet.title, handle: snippet.customUrl, id, subscribers: Number(statistics.subscriberCount), totalViews: Number(statistics.viewCount), videos: Number(statistics.videoCount) };
    },

    /** How far YouTube has got with these videos. */
    async state(ids) {
      const { items = [] } = await data('videos', { params: { part: 'status,processingDetails', id: ids.join(',') } });
      return items.map(({ id, status, processingDetails }) => ({
        id,
        visibility: status.privacyStatus,
        publishAt: status.publishAt,
        youtubeState: status.uploadStatus,
        processing: processingDetails?.processingStatus,
        problem: status.rejectionReason ?? status.failureReason,
      }));
    },

    /** The channel's own uploads, private and scheduled ones included. */
    async videos({ limit = 25 }) {
      const { contentDetails } = await mine('contentDetails');
      const ids = [];
      let pageToken;
      do {
        const page = await data('playlistItems', { params: {
          part: 'contentDetails', playlistId: contentDetails.relatedPlaylists.uploads, maxResults: Math.min(50, limit - ids.length), pageToken,
        } });
        ids.push(...(page.items ?? []).map((item) => item.contentDetails.videoId));
        pageToken = page.nextPageToken;
      } while (pageToken && ids.length < limit);
      const videos = [];
      for (let i = 0; i < ids.length; i += 50) {
        const page = await data('videos', { params: { part: 'snippet,status,statistics,contentDetails', id: ids.slice(i, i + 50).join(',') } });
        videos.push(...(page.items ?? []).map(summary));
      }
      return videos;
    },

    /** Changes only what is given. YouTube replaces whole sections, so the rest is read first and sent back. */
    async updateVideo({ video, thumbnail, visibility, publishAt, ...changes }) {
      const id = videoId(video);
      if (thumbnail !== undefined) checkThumbnail(thumbnail);
      const { items: [current] = [] } = await data('videos', { params: { part: 'snippet,status', id } });
      if (!current) throw new Error('YouTube has no video with that ID on this channel.');

      if (visibility !== undefined || publishAt !== undefined || Object.keys(changes).length) {
        const status = Object.fromEntries(EDITABLE_STATUS.filter((key) => current.status[key] !== undefined).map((key) => [key, current.status[key]]));
        if (publishAt && current.status.privacyStatus !== 'private') throw new Error('Only a private video that was never public can be scheduled.');
        const checked = toResource({
          title: current.snippet.title, description: current.snippet.description, tags: current.snippet.tags, categoryId: current.snippet.categoryId,
          ...changes, visibility: visibility ?? (publishAt ? 'private' : status.privacyStatus), publishAt,
        }, now());
        status.privacyStatus = checked.status.privacyStatus;
        if (checked.status.publishAt) status.publishAt = checked.status.publishAt;
        else if (visibility !== undefined) delete status.publishAt; // choosing a visibility replaces the schedule
        const { defaultLanguage, defaultAudioLanguage } = current.snippet;
        await data('videos', { method: 'PUT', params: { part: 'snippet,status' }, body: { id, snippet: { ...checked.snippet, defaultLanguage, defaultAudioLanguage }, status } });
      }
      if (thumbnail !== undefined) await setThumbnail(id, thumbnail);
      const { items } = await data('videos', { params: { part: 'snippet,status,statistics,contentDetails', id } });
      return summary(items[0]);
    },

    async playlists() {
      const { items = [] } = await data('playlists', { params: { part: 'snippet,contentDetails,status', mine: 'true', maxResults: 50 } });
      return items.map((p) => ({ id: p.id, title: p.snippet.title, videos: p.contentDetails.itemCount, visibility: p.status.privacyStatus }));
    },

    async addToPlaylist({ video, playlistId, newPlaylist, visibility = 'public' }) {
      if (Boolean(playlistId) === Boolean(newPlaylist)) throw new Error('Give either playlistId or newPlaylist.');
      const id = videoId(video);
      const playlist = playlistId ?? (await data('playlists', {
        method: 'POST', params: { part: 'snippet,status' }, body: { snippet: { title: newPlaylist }, status: { privacyStatus: visibility } },
      })).id;
      await data('playlistItems', {
        method: 'POST', params: { part: 'snippet' }, body: { snippet: { playlistId: playlist, resourceId: { kind: 'youtube#video', videoId: id } } },
      });
      return { playlist: `https://www.youtube.com/playlist?list=${playlist}`, added: id };
    },

    async comments({ video, limit = 50 }) {
      const { id } = await mine('id');
      const { items = [] } = await data('commentThreads', { params: {
        part: 'snippet,replies', order: 'time', textFormat: 'plainText', maxResults: Math.min(limit, 100),
        ...(video ? { videoId: videoId(video) } : { allThreadsRelatedToChannelId: id }),
      } });
      return items.map(({ snippet, replies }) => {
        const top = snippet.topLevelComment;
        return {
          commentId: top.id,
          video: snippet.videoId,
          author: top.snippet.authorDisplayName,
          text: top.snippet.textDisplay,
          likes: top.snippet.likeCount,
          publishedAt: top.snippet.publishedAt,
          replies: snippet.totalReplyCount,
          answeredByUs: (replies?.comments ?? []).some((reply) => reply.snippet.authorChannelId?.value === id),
        };
      });
    },

    async reply({ commentId, text }) {
      const reply = await data('comments', { method: 'POST', params: { part: 'snippet' }, body: { snippet: { parentId: commentId, textOriginal: text } } });
      return { replied: reply.id };
    },

    /** One YouTube Analytics report, as rows. YouTube's numbers run two to three days behind. */
    async analytics({ report = 'day', video, from, to }) {
      const shape = REPORTS[report];
      if (shape.videoOnly && !video) throw new Error(`The ${report} report needs a video.`);
      if (shape.channelOnly && video) throw new Error(`The ${report} report covers the whole channel. Leave video out.`);
      const filters = [video && `video==${videoId(video)}`, shape.filter].filter(Boolean).join(';');
      const { columnHeaders = [], rows = [] } = await google.json(`${analyticsApi}/v2/reports`, { params: {
        ids: 'channel==MINE', startDate: from ?? day(now() - 28 * 86_400_000), endDate: to ?? day(now()),
        metrics: shape.metrics, dimensions: shape.dimensions, sort: shape.sort, maxResults: shape.maxResults, filters: filters || undefined,
      } });
      return rows.map((row) => Object.fromEntries(columnHeaders.map((column, i) => [column.name, row[i]])));
    },

    /**
     * Thumbnail impressions and click rate per video. Google only gives these as daily files,
     * and starts making them the first time they are asked for.
     */
    async thumbnailClicks({ days = 28 }) {
      const reporting = (path, options) => google.json(`${reportingApi}/v1/${path}`, options);
      const { jobs = [] } = await reporting('jobs');
      const job = jobs.find((item) => item.reportTypeId === REACH);
      if (!job) {
        await reporting('jobs', { method: 'POST', body: { reportTypeId: REACH, name: 'Social Publisher thumbnails' } });
        return { ready: false, note: 'YouTube has just been asked to start these daily reports. The first ones usually arrive within two days.' };
      }
      const newest = new Map(); // YouTube can send a corrected file for the same day
      let pageToken;
      do {
        const page = await reporting(`jobs/${job.id}/reports`, { params: { startTimeAtOrAfter: new Date(now() - days * 86_400_000).toISOString(), pageToken } });
        for (const report of page.reports ?? []) {
          if (!(newest.get(report.startTime)?.createTime >= report.createTime)) newest.set(report.startTime, report);
        }
        pageToken = page.nextPageToken;
      } while (pageToken);

      const totals = new Map();
      for (const { downloadUrl } of newest.values()) {
        if (new URL(downloadUrl).origin !== new URL(reportingApi).origin) throw new Error('YouTube gave an unexpected download address.');
        const response = await google.request(downloadUrl);
        if (!response.ok) throw await google.failure(response);
        const [header, ...lines] = (await response.text()).trim().split(/\r?\n/).map((line) => line.split(','));
        const at = Object.fromEntries(header.map((name, i) => [name, i]));
        for (const line of lines) {
          const total = totals.get(line[at.video_id]) ?? { impressions: 0, clicks: 0 };
          const impressions = Number(line[at.video_thumbnail_impressions]);
          total.impressions += impressions;
          total.clicks += impressions * Number(line[at.video_thumbnail_impressions_ctr]);
          totals.set(line[at.video_id], total);
        }
      }
      return {
        ready: newest.size > 0,
        daysCovered: newest.size,
        videos: [...totals].map(([video, { impressions, clicks }]) => ({ video, impressions, clickRate: impressions ? Number((clicks / impressions).toFixed(4)) : null }))
          .sort((a, b) => b.impressions - a.impressions),
      };
    },
  };
}
