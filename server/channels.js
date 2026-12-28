import { createGoogle } from './google.js';
import { createUploads } from './uploads.js';
import { createYouTube } from './youtube.js';

/** The YouTube tools for each connected channel, so nothing can end up on the wrong one. */
export function createChannels({ auth, options = {} }) {
  const open = new Map();

  function forId(id) {
    if (!open.has(id)) {
      const google = createGoogle({ auth: { token: ({ renew } = {}) => auth.token({ channel: id, renew }) } });
      const youtube = createYouTube({ google, ...options });
      open.set(id, { youtube, uploads: createUploads({ google, youtube, ...options }) });
    }
    return open.get(id);
  }

  return {
    /** The named channel's tools. The name can only be left out when one channel is connected. */
    use: (channel) => forId(auth.pick(channel)),

    /** Runs something for every connected channel; a problem with one does not hide the others. */
    each: (read) => Promise.all(auth.channels().map(async ({ id, name }) => {
      try {
        return { channel: name, ...await read(forId(id)) };
      } catch (error) {
        return { channel: name, problem: error.message };
      }
    })),
  };
}
