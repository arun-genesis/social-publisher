# Social Publisher

An extension for the Claude desktop app that uploads, schedules and measures your own YouTube and Instagram posts. It talks to Google's and Meta's official APIs directly, using your own free developer keys, so there is no service in between and no subscription.

Windows only for now. It has no dependencies.

## What it can do

| | YouTube | Instagram |
|---|---|---|
| Upload from this computer | Videos and Shorts, with thumbnail | Reels, pictures, carousels, stories |
| Schedule | Yes. YouTube holds the schedule, so the computer can be off | Yes. This computer must be on, awake and online at the time |
| Edit later | Title, description, tags, category, visibility, schedule, thumbnail | Scheduled posts only: time and caption, or cancel |
| Numbers | Views, watch time, traffic sources, search terms, countries, devices, age, retention, thumbnail clicks | Views, reach, likes, saves, shares, watch time, skip rate, account totals |
| Comments | Read and reply | Read and reply |
| Other accounts | No | Followers, recent posts, and how each reel compares with that account's usual one |

It cannot delete anything. It does not post to TikTok, and it has no search volumes, because neither is available from a free official API.

## Install

1. Download `social-publisher.mcpb` from [Releases](https://github.com/arun-genesis/social-publisher/releases), open it with the Claude app and choose Install.
2. Do the YouTube setup, the Instagram setup, or both.
3. Type the IDs and secrets in Settings > Extensions > Social Publisher. Never paste them in a chat.

## YouTube setup

A plain YouTube API key can only read public data. Uploading and private analytics need a sign-in, so you make your own sign-in client.

1. Open [Google Cloud](https://console.cloud.google.com/) with **the Google account that owns the channel**. Any project that belongs to that account works.
2. Enable [YouTube Data API v3](https://console.cloud.google.com/apis/library/youtube.googleapis.com), [YouTube Analytics API](https://console.cloud.google.com/apis/library/youtubeanalytics.googleapis.com) and [YouTube Reporting API](https://console.cloud.google.com/apis/library/youtubereporting.googleapis.com).
3. Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) in the same project, press Get started and choose **External**. Then press **Publish app** under Audience: while an app is in testing, sign-ins stop working after 7 days. If the button is greyed out, fill in what is missing on the Branding page first. Do not use Google's Personal type, because it refuses channels that have their own account, and it cannot be changed later.
4. Under Clients, create a client of type **Desktop app**. Copy its ID and secret into the extension's settings. Google shows an "unverified app" warning when you sign in, which is expected for your own app.
5. Tell Claude "connect my YouTube", sign in and pick a channel. Repeat for each further channel.

With more than one channel connected, Claude has to name the channel for every upload, change and report.

## Instagram setup

1. In the Instagram app, make the account professional (Creator or Business), and link it to a Facebook Page you manage. An empty Page is enough.
2. At [Meta for Developers](https://developers.facebook.com/apps), create an app with the Instagram API and choose the **Facebook login** kind, not the Instagram login kind.
3. Under Facebook Login for the app, add `http://localhost:48271/` to Valid OAuth Redirect URIs.
4. Make sure these permissions are added to the app: `instagram_basic`, `instagram_content_publish`, `instagram_manage_insights`, `instagram_manage_comments`, `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`.
5. Copy the app ID and secret from App settings > Basic into the extension's settings.
6. Tell Claude "connect my Instagram", sign in, and tick only the one Page and Instagram account.

Meta renames its menus often, so a button may be called something slightly different. Your own account does not need Meta's app review.

`pages_manage_posts` is there because Instagram only takes pictures as a web link. The plugin puts the picture on your Page as an unpublished photo that nobody sees, and gives Instagram that link. Videos go straight to Instagram.

## Scheduled Instagram posts

The first Instagram post adds a task called **Social Publisher** to Windows Task Scheduler. It checks every 5 minutes, also when the Claude app is closed.

- If the computer was off, the post goes out when it is back, up to 6 hours late. After that it is marked as missed and waits for a new time.
- Do not move or change the file before it is posted.
- To stop all scheduled posting, disable the task in Task Scheduler.

## Limits

- YouTube: 100 uploads and 10,000 other units a day. Analytics run two to three days behind.
- Instagram: 100 posts in 24 hours. Reels from 3 seconds to 15 minutes and up to 300 MB. Pictures must be JPEG, up to 8 MB.

## Your data

Sign-ins and the queue are in `.social-publisher` in your Windows user folder. The sign-in files are not encrypted, so do not share that folder. To disconnect, remove the app's access in your Google or Facebook account settings.

By using the YouTube tools you agree to the [YouTube Terms of Service](https://www.youtube.com/t/terms). Google's [Privacy Policy](https://policies.google.com/privacy) covers what Google does with the requests.

## For developers

Needs Node 20 or later. There is nothing to install.

- `npm test` runs everything against local stand-ins for Google and Meta, so it never touches a real account. On Windows it also briefly adds and removes a test task in Task Scheduler.
- `npm run pack` builds `social-publisher.mcpb`.

The tools are listed in `server/mcp.js` and in `manifest.json`, and a test checks that the two match. Bug reports and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). [CHANGELOG.md](CHANGELOG.md) lists what changed in each version. Never put keys, tokens or anything from your `.social-publisher` folder in an issue.

## License

[MIT](LICENSE). This is an independent project. It is not made, endorsed or supported by Google, YouTube, Meta, Instagram or Anthropic.
