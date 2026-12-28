const HELP = {
  quotaExceeded: "Today's free YouTube limit is used up. It resets at midnight Pacific time.",
  rateLimitExceeded: "Today's free YouTube limit is used up. It resets at midnight Pacific time.",
  uploadLimitExceeded: 'The channel has reached its own upload limit for now. Try again tomorrow.',
  youtubeSignupRequired: 'That Google account has no YouTube channel. Use connect_youtube and pick the right one.',
  accessNotConfigured: 'This Google API is not turned on in your Google Cloud project. The README lists the three to enable.',
  commentsDisabled: 'Comments are turned off on that video.',
};

/** Signed-in calls to Google's APIs, shared by uploads, channel tools and analytics. */
export function createGoogle({ auth, fetch = globalThis.fetch }) {
  async function request(url, options = {}, renew = false) {
    const token = await auth.token({ renew });
    const response = await fetch(url, {
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${token}` },
      redirect: 'manual', // 308 means "keep going" during an upload, not a redirect
      signal: AbortSignal.timeout(10 * 60_000),
    });
    if (response.status !== 401 || renew) return response;
    await response.body?.cancel();
    return request(url, options, true);
  }

  async function failure(response) {
    const { error } = await response.json().catch(() => ({}));
    const reason = error?.errors?.[0]?.reason;
    const message = error?.message?.replace(/<[^>]+>/g, '');
    return Object.assign(new Error(HELP[reason] ?? `YouTube refused the request: ${message ?? `error ${response.status}`}`), { reason });
  }

  /** Sends JSON and returns JSON. */
  async function json(url, { method = 'GET', params = {}, body } = {}) {
    const link = new URL(url);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) link.searchParams.set(key, value);
    const response = await request(link.href, {
      method,
      ...(body && { headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body) }),
    });
    if (!response.ok) throw await failure(response);
    return response.status === 204 ? {} : response.json();
  }

  return { request, failure, json };
}
