import { statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';

const EXTENSIONS = ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.wmv', '.flv', '.mpg', '.mpeg', '.3gp'];
const MAX_BYTES = 256 * 1024 ** 3;
const length = (value) => [...value].length;

/** Checks the file before anything is sent to YouTube. */
export function checkFile(path) {
  if (!isAbsolute(path)) throw new Error('Give the full path of the video, such as D:\\Videos\\clip.mp4.');
  if (!EXTENSIONS.includes(extname(path).toLowerCase())) throw new Error(`That is not a video file. Use one of: ${EXTENSIONS.join(' ')}`);
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile()) throw new Error(`There is no file at ${path}`);
  if (info.size === 0) throw new Error('That video file is empty.');
  if (info.size > MAX_BYTES) throw new Error('YouTube accepts files up to 256 GB.');
  return { path, size: info.size, modified: info.mtimeMs };
}

export function checkThumbnail(path) {
  if (!isAbsolute(path) || !['.jpg', '.jpeg', '.png'].includes(extname(path).toLowerCase())) throw new Error('The thumbnail must be the full path of a JPG or PNG.');
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0) throw new Error(`There is no picture at ${path}`);
  if (info.size > 50 * 1024 ** 2) throw new Error('YouTube accepts thumbnails up to 50 MB.');
}

/** A date, time and time zone in the future, as UTC. */
export function futureTime(text, now = Date.now()) {
  const time = Date.parse(text);
  if (Number.isNaN(time) || !/T.*(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    throw new Error('publishAt needs a date, time and time zone, such as 2027-01-05T18:00:00+05:30.');
  }
  if (time <= now) throw new Error('publishAt must be in the future.');
  return new Date(time).toISOString();
}

/** Turns the tool's settings into YouTube's video resource, checked against YouTube's limits. */
export function toResource(input, now = Date.now()) {
  const { title, description = '', tags = [], categoryId = '22', visibility = 'private', publishAt, madeForKids, alteredContent } = input;
  if (!title.trim() || length(title) > 100) throw new Error('The title must have 1 to 100 characters.');
  if (length(description) > 5000) throw new Error('The description can have up to 5,000 characters.');
  if (/[<>]/.test(title + description)) throw new Error('YouTube does not allow < or > in the title or description.');
  // YouTube counts the separators, and two quotation marks around a tag that contains a space.
  const tagLength = tags.reduce((sum, tag) => sum + length(tag) + (tag.includes(' ') ? 2 : 0), Math.max(tags.length - 1, 0));
  if (tagLength > 500) throw new Error(`The tags add up to ${tagLength} characters. YouTube allows 500.`);

  const status = { privacyStatus: visibility, selfDeclaredMadeForKids: madeForKids, containsSyntheticMedia: alteredContent };
  if (publishAt !== undefined) {
    if (visibility !== 'private') throw new Error('A scheduled video must be uploaded as private. YouTube makes it public at publishAt.');
    status.publishAt = futureTime(publishAt, now);
  }
  return { snippet: { title, description, tags, categoryId }, status };
}
