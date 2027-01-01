# viboplr-ytdlp

A [Viboplr](https://viboplr.com) plugin that plays and downloads **audio and video**
from YouTube, SoundCloud, Bandcamp, Vimeo and 1000+ other sites via
[`yt-dlp`](https://github.com/yt-dlp/yt-dlp). It is the successor to the
`youtube` plugin and supersedes it.

## Features

- **Any yt-dlp source.** Search YouTube and SoundCloud from the sidebar, or use the
  **Link** tab to paste a URL from any of the 1000+ sites yt-dlp supports (Bandcamp,
  Vimeo, Mixcloud, …). A single video becomes one track; a playlist, album or set
  fans out into all of its tracks (up to 100), ready to play, queue or download.
  Fetched playlists get a sticky header with the playlist's title and true track
  count plus one-click **Play all** (with a queue banner) / **Queue all**, and the
  rows are numbered in source order. Each tab keeps its own query and results, so
  a fetched link survives a detour through the search tabs.
- **Audio and video, per action.** In the search view: **Play** / **Queue** listen
  (audio), **Watch** opens the video in the theater, and **Download** opens a format
  picker that includes Video (MP4). No global mode to set — YouTube results are
  videos you choose to consume either way, and audio-only sources just have no
  "Watch". Rows also carry a `ytdlp://` ref, so right-click (Play / Enqueue / Play
  Next) and drag-to-queue work like any other track.
- **"Watch YouTube video" on any track.** A right-click action on every track
  (library, queue, playlists, search results, similar tracks) searches YouTube by
  the track's title + artist and plays the top match as a video in the theater,
  next: it goes in after the playing track and the rest of the queue stays. The
  video keeps the song's title, artist and album, so liking it likes the song and
  the play scrobbles as the song. (Viboplr versions without `playback.playNext`
  get the video added after the current track, with a notice, instead of
  started.)
- **Hybrid playback.** Tracks stream directly whenever possible (a single yt-dlp
  extraction yields the stream URL and the request headers it needs) or
  download-then-play. Switch to **Download then play** in the plugin settings for
  maximum reliability. Video on sites with no
  muxed video+audio stream (e.g. Reddit — DASH/HLS only) streams via the site's
  HLS master playlist, which carries the video renditions and the audio group in
  one URL.
- **Downloads.** A download provider offering Original audio (no re-encode), AAC,
  MP3, Opus, FLAC and Video (MP4, merged). Works from the sidebar, the now-playing
  download button, and the download modal's interactive search.
- **Drop-in for the YouTube plugin.** Registers the `ytdlp://` scheme for its own
  tracks and also keeps legacy `youtube://` tracks (from the old plugin) playable
  and downloadable.
- **Web search with web indexers.** The **Web** tab searches websites *directly*
  (plain HTTP — yt-dlp is only used to play what you pick) via small JSON
  definitions, and you can add your own. See below.

## Web search (indexers)

The **Web** tab sweeps every enabled indexer in parallel and merges the results
round-robin, so each site's best rows surface first. Every row names the site
that found it, and a summary line under the search box reports how each site
answered (`Dailymotion 25 · Internet Archive 3 · PeerTube: HTTP 403`) — a site
that is down, blocked or redesigned never sinks the others. Results are normal
rows: Play / Queue / Watch / Download, right-click and drag-to-queue all work,
because each row is a page URL yt-dlp can play.

Three indexers are built in and on by default:

- **Dailymotion** (its JSON API),
- **Internet Archive** (audio items, title-matched, ranked by downloads),
- **PeerTube** (the whole federation, via [SepiaSearch](https://sepiasearch.org)).

Toggle each under **Settings → yt-dlp → Web search**, where a per-site health
note shows how it's doing this session.

### Adding more sites

The easy way is the **catalog**: press **Browse catalog** in Settings → Web
search and add any listed site with one click — no JSON involved. The catalog
is a curated list ([`webindexers/catalog.json`](webindexers/catalog.json))
fetched from this repository at runtime, so new sites reach every user the
moment they land on `main`, without a plugin update. It currently offers
**Mixcloud**, **Niconico** and **Internet Archive · Video**. An installed
catalog site behaves exactly like one you pasted: toggle it, View JSON it,
remove it.

Every catalog entry is held to the same bar as the bundled definitions —
validated, pinned against a saved real response in the test suite, and
verified playable through yt-dlp. (Audius is deliberately absent for now: its
search API works, but yt-dlp's `audius` extractor is currently broken, and a
one-click site whose plays fail is worse than none. Want a site added? Open an
issue or PR against `webindexers/catalog.json` with a definition.)

Each indexer is a **definition, not code** — a small JSON document saying how to
build the search URL and read the result rows (the same model as the
qBittorrent plugin's web indexers, which borrowed it from Jackett). Under the
indexer list you can **view, export and import** these:

- **View JSON** (per site) drops that definition into the edit box — copy it, or
  tweak it and re-add it under a new id.
- **Export all** fills the box with every indexer as a single JSON array (a
  copy-out backup).
- The box **imports one definition, an array of them, or a link** — paste an
  exported set straight back in, or paste a URL (a gist, a repo raw link) to a
  definition file or a catalog-shaped `{ "indexers": [...] }` file and the box
  fetches and imports it, so sharing an indexer is sharing a link. Re-importing
  a custom id that already exists **updates** it. Bad definitions are rejected
  with plain-English errors, and a bad one in a batch aborts the whole import
  so nothing half-applies.

The format, briefly:

```json
{
  "id": "mysite",
  "name": "My Site",
  "siteUrl": "https://mysite.example",
  "type": "html",
  "search": { "url": "https://mysite.example/search?q={q}" },
  "rows": { "selector": "ul.results > li" },
  "fields": {
    "title":        { "selector": "a.title" },
    "url":          { "selector": "a.title", "attribute": "href",
                      "filters": [["prepend", "https://mysite.example"]] },
    "uploader":     { "selector": ".by" },
    "durationSecs": { "selector": ".time", "filters": [["parseDuration"]] },
    "thumbnail":    { "selector": "img", "attribute": "src" },
    "views":        { "selector": ".plays", "filters": [["parseInt"]] }
  }
}
```

`type` is `"json"`, `"rss"` or `"html"`. `{q}` is the URL-encoded query.
`title` and `url` are required — `url` must come out as the page's http(s) URL,
which is what yt-dlp is handed to play or download; the site therefore has to
be one yt-dlp supports. The other fields (`uploader`, `durationSecs`,
`thumbnail`, `views`) are optional and simply enrich the row.

- For a **JSON** site, fields use `path` — a dot path like `response.docs`
  (a literal dotted key such as Dailymotion's `owner.screenname` also works).
- For **RSS**, fields use `tag` (namespaced tags like `itunes:duration` work).
- For **HTML**, fields use `selector` (+ optional `attribute`). Selectors
  support tag / `.class` / `#id` / `[attr]` / `[attr=v]` / `[attr^=v]` /
  `[attr*=v]` / compounds / descendant / `>` / `:nth-child(n)` — anything else
  is rejected with a plain-English error at paste time.

Filters (`trim`, `regex`, `parseInt`, `parseDuration`, `prepend`, `append`,
`querystring`, `replace`) clean a value up; `parseDuration` turns `3:58` or
`1:02:03` into seconds. Optional knobs: `limit` (rows per site, 1–50, default
25), `search.timeoutMs` (2000–20000, default 10000), `search.minGapMs` (the
per-host politeness gap, default 2500) and `search.headers`.

## YouTube sign-in (optional)

YouTube sometimes refuses anonymous requests with "Sign in to confirm you're not
a bot". **Settings → yt-dlp → YouTube sign-in** opens a sign-in window in the app;
after that, a song refused that way is played or downloaded signed in, and so
are the next ones for ten minutes. Everything else stays anonymous, and searches
never use the sign-in. A download signs in only to look the video up; the run
that fetches the file has no session.

- Use a **spare Google account**. YouTube can suspend an account used this way.
- The app keeps the session and runs yt-dlp with it (`api.system.siteSignIn`,
  permission `signin:youtube.com`, asked the first time). The plugin never sees
  the password or the cookies.
- Sign out in the same place. Uninstalling the plugin also deletes the sign-in.

Older app versions don't show the setting.

## Requirements

- **yt-dlp** (required) — search, resolve and download.
- **ffmpeg** (optional) — needed to transcode audio to a chosen format and to
  merge video+audio into an MP4. Without it, only "Original audio" downloads are
  offered and video merging is unavailable.

Both are managed by the host app: install/update them from **Settings →
Dependencies**. This plugin never probes or downloads them itself — it only reads
the host's cached status (`api.system.getDependency`).

## How it works

- `manifest.json` contributes a sidebar view (`ytdlp-search`), a stream resolver
  (`ytdlp-fallback`), a download provider (`ytdlp-download`) and a settings panel.
- A track's identity is its source webpage URL, encoded into a `ytdlp://<url>`
  path (dots percent-escaped). The scheme resolver re-resolves it to a fresh
  stream at play time. Audio-vs-video travels as `PluginTrack.kind` on the way
  in and `opts.video` on the way back; legacy refs from pre-1.23.0 queues carry
  a `.mp4` suffix instead, which `decodeRef` honours forever.
- Playback: `onStreamResolve` (metadata → search → resolve) and
  `onResolveStreamByUri("ytdlp" | "youtube")`.
- Downloads: `onResolveByUri` / `onResolveByMetadata` / `onInteractiveSearch` /
  `onInteractiveResolve` / `onGetQualities`.
- Everything shells out via the host's allow-listed `api.system.exec("yt-dlp" | "ffmpeg", …)`.

The plugin itself is just `index.js` + `manifest.json`. The `test/` tree is a
Node-based harness (not shipped).

## Develop

```bash
node --check index.js   # syntax
node --test             # run the harness
```

For live testing, symlink or copy the repo into the app's dev-plugins folder (see
the app's plugin-dev docs) and reload plugins.

## Release

See [RELEASING.md](RELEASING.md). In short: `scripts/bump.sh patch`, edit the
changelog, commit, then push a `vX.Y.Z` tag — CI builds `ytdlp.zip` + `update.json`
and publishes the GitHub release.

## Migrating from the `youtube` plugin

This plugin is a superset of `youtube`. To switch: install `ytdlp` from the
gallery, then disable/uninstall `youtube`. Existing `youtube://` queue/playlist
entries keep working. See RELEASING.md for the gallery `index.json` change that
makes this the recommended web-source plugin.
