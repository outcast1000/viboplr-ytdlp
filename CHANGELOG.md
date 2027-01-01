# Changelog

## Unreleased
- **Sign in to YouTube to get past its bot check (optional).** Settings → yt-dlp → YouTube sign-in opens a sign-in window in Viboplr. When YouTube refuses an anonymous request, the plugin plays the song signed in instead, and does so straight away for the next ten minutes. Everything else stays anonymous, and downloads and searches never use it. The plugin never sees your password or cookies. Use a spare Google account: YouTube can suspend an account used this way. Older Viboplr versions don't show the setting.

## v1.33.2
- **A song refused once by YouTube's bot check is tried again.** The quality-list retry from v1.33.1 now covers audio too: when YouTube answers with "confirm you're not a bot", the plugin waits two seconds and asks once more before giving up. If YouTube keeps refusing, the song still fails, with the same message as before.

## v1.33.1
- **One refused request no longer looks like an outage.** When YouTube answers a video's quality list with its "confirm you're not a bot" check, the plugin tries once more after two seconds, so the video usually still plays in full quality instead of 360p. The rate-limit message now appears only when nothing could be played. If only the low-quality stream came through, the message says which quality you got.

## v1.33.0
- **"Watch YouTube video" no longer replaces your queue.** The video plays next, after the song that's playing, and the rest of the queue stays as it was. On Viboplr versions that can't start a plugin's track next, the video is added after the current track and a notice says so.
- **The video keeps the song's names.** It shows the title, artist and album of the song you right-clicked, not the upload's "Artist - Song (Official Video)" and channel name, so liking it likes the song, the play scrobbles as the song, and lyrics and Now Playing info find the song.

## v1.32.0
- **Search YouTube from Cmd+K.** Viboplr's global search offers "Search “x” in YouTube", which opens the search view with your words already searched. Nothing is searched on YouTube while you type, only when you pick it. Older Viboplr versions don't show it.
- The sidebar entry is now called **YouTube**. The plugin, its settings and its providers keep the yt-dlp name.

## v1.31.4
- **Download…** now says it's a download, so Viboplr groups it with the other plugins' downloads in one menu row ("Download ▸ qBittorrent / rqbit / Soulseek / yt-dlp") instead of a separate yt-dlp entry. Older Viboplr versions show the menu as before.

## v1.31.3
- **The playing song no longer cuts out for a stream YouTube refuses.** The plugin now checks every new stream link before handing it to Viboplr, on the first play too, not only when Viboplr retries. Before, a refused link (HTTP 403) stopped the song that was playing straight away and left silence while the retry searched for another upload, which could take 30 seconds or more. Now the playing song carries on while the plugin moves to the next upload. The check costs one small request (usually under a second) and a link served from the cache isn't checked again.

## v1.31.2
- The download window offers the video qualities (and the AAC / MP3 / FLAC re-encodes) the first time it opens. Before, the first look after Viboplr started could show only "Audio · Original", even with ffmpeg installed. Installing ffmpeg from the view updates the list too.


## v1.31.1
- Each AI tool now says what it is about (its category), so Viboplr's in-app assistant can offer it alongside the app's own tools of the same kind instead of sending every tool at once. Viboplr versions that don't know the field ignore it.
- The search tool is marked read-only — it finds videos and changes nothing — so an AI assistant can search without the "Plugin actions" permission and without asking you first; playing still asks. The AI notes now say Extensions → Tools (not Settings → Dependencies) and name the app's plugin_actions tool instead of an HTTP route.

## v1.31.0
- **A song whose YouTube upload won't stream now plays from another upload.** Some uploads have every stream refused by YouTube (HTTP 403) however often the link is renewed, while the browser still plays them. When Viboplr retries such a stream, the plugin now checks the new link first, and if it's refused too it plays the next search result instead of the same upload again. A refused upload is skipped for 30 minutes and is never replayed from the link cache. A ytdlp:// track names a single upload, so it fails cleanly instead.
- The Recent tab and the log now show the yt-dlp version that is installed now. After an update from Extensions → Tools they kept showing the version from when the plugin started.

## v1.30.0
- **Install the missing tools from the view.** When ffmpeg is missing, the view's header has an **Install ffmpeg** button; when yt-dlp is missing, the banner has **Install yt-dlp**. Each opens Viboplr's own install dialog (one-click install where Viboplr can manage the tool, otherwise the command for your system), and the view notices within a few seconds once the tool is installed — no reload needed. Messages that pointed to "Settings → Dependencies" now say Extensions → Tools, where that list moved.
- On the next Viboplr release the dialog says ffmpeg is "needed" rather than "required", since everything except merging and conversion works without it.

## v1.29.0
- The plugin now tells Viboplr how to install and update yt-dlp itself, instead of Viboplr knowing about yt-dlp. Nothing changes on screen: yt-dlp is still in Extensions → Tools, installed and kept up to date the same way. Older Viboplr versions ignore it.

## v1.28.1
- The Recent tab now updates while a request is running, and each request's outcome is worded for what it was: "Downloaded", "Previewed", "Queued", "No video found" and so on. A download you cancelled shows as cancelled.
- The wait for a YouTube stream to be released now applies only to the streams actually offered to the player, so a video is no longer held up by a stream it wasn't going to use.
- In the download window, the smaller video sizes say MKV when the video has no H.264, matching the "Best" option.
- A song is only offered as "the same upload you just listened to" when it actually played, and as audio or video according to how it played.

## v1.28.0
- **Recent tab.** The view has a new 🕘 Recent tab showing what yt-dlp did for the last 25 requests (plays, fallbacks, Watch video, downloads): each step with timings and how it ended. Turn on "Show yt-dlp commands" to see the exact command lines for a bug report. It is kept in memory only and cleared when the plugin is disabled.
- **The download window shows what it will fetch.** On Viboplr versions that ask for a download preview, the plugin names the upload a download would fetch and offers only the qualities that video really has (no "1080p" for a video that tops out at 480p). A song you just played through the fallback resolver downloads as that same upload instead of being searched again.
- **The download says what quality it got.** After a download, the modal shows what was actually fetched, e.g. "480p · H.264 + AAC · 714 kbps", and says so when the source had nothing up to the size you picked.
- **YouTube streams that failed with "loading failed (-13)" now play.** Some YouTube stream URLs only start working a few seconds after they are issued. The plugin now waits until they do before handing them to the player.
- **Resolves the app gave up on stop.** When Viboplr stops waiting for a resolve (it timed out, or you moved on to another track), the yt-dlp process is killed instead of running on, and the resolve is recorded as cancelled rather than as an error.
- Video downloads no longer pick YouTube's 360p muxed stream and merge a second audio track onto it, and they rank streams of the same size by frame rate, then bitrate.
- A failed download by song name now shows the real reason (bot check, region lock) instead of a generic "couldn't find".

## v1.27.3
- Web indexer searches, the indexer catalog and seek-preview sheets now identify themselves as `Vibo` instead of using the app's browser-style default, which some company networks (Zscaler) block from a non-browser client. An indexer definition that sets its own User-Agent keeps it.

## v1.27.2
- Each permission now says why the plugin needs it, shown under it when Viboplr asks. No functional changes.

## v1.27.1
- Releases are now signed with the Viboplr plugin-signing key, so Viboplr allows the permissions this plugin asks for without prompting. No functional changes.

## v1.27.0
- **Runs in the plugin worker runtime.** It now gets only what it asks for
  — `exec:yt-dlp`, `network:*`, `playback:read`, `playback:control` — and can't reach anything else in the app. Viboplr asks
  you to allow these once when you update. Requires Viboplr 1.0.85.
- `network:*` because web indexers you add (or install from the catalog) can
  live on any host.

## v1.26.0
- **The view's header says whether yt-dlp works.** Viboplr 1.0.77 draws a
  header over every plugin view; this plugin now fills it in. It reads
  "yt-dlp 2026.09.01 · ffmpeg found" (or "no ffmpeg (no merging or
  conversion)") with a **Ready** status, **Update available** when the app's
  own dependency check knows of a newer yt-dlp, and **yt-dlp missing** when it
  isn't installed. The missing-binary banner inside the view is unchanged and
  still carries the fix. Nothing is probed or fetched for this: it is the same
  host-cached dependency status the view already used.
- On older app versions nothing changes.

## v1.25.1
- **`play_url` with `enqueue: true` skips what's already queued.** Tracks
  whose source is already in the queue are left out, and the tool reports
  them as `skippedDuplicates` beside `queued` (now the count actually
  inserted; `first` is `null` when nothing was new). Newer Viboplr versions
  answer a duplicate insert with a banner for the user to decide. That's
  right for a button press, but for a tool call the assistant was told
  "enqueued" while the tracks waited on a prompt nobody asked for. The
  match uses `path`, the same key the app's own duplicate check compares,
  so the app never sees a duplicate from this tool.
- The sidebar's own Queue buttons are unchanged: a user gesture still gets
  the banner, like the rest of the app. On apps without `getQueue`, which
  have no banner either, everything is inserted as before.

## v1.25.0
- **AI assistants can search and play.** Two tools on the host's new assistant
  surface (`api.assistant`, Viboplr's AI control API): `search` (YouTube /
  SoundCloud candidates with title, artist, duration and the source url) and
  `play_url` (play or enqueue any URL yt-dlp handles — a playlist/album URL
  fans out into its entries, same path as the sidebar's Link tab; `video: true`
  routes to the theater).
- This deliberately does **not** restore the removed global search provider
  (v1.21): that spent a yt-dlp search per keystroke-offer against YouTube's
  bot gate. An assistant makes one deliberate call per request, which is
  exactly the budget a search costs — so the same capability returns through
  a channel that can't burn it.
- Guarded on `api.assistant` existing — on hosts older than the surface this
  release changes nothing.
- **The Download menu item no longer names the plugin itself** (`Download…`).
  Apps that prefix plugin menu items with the plugin name show it as
  "yt-dlp: Download…"; older apps show a bare "Download…".

## v1.24.0
- **New "Web" search tab: web indexers.** The sidebar gains a Web tab that
  searches websites *directly* — no yt-dlp involved in the search itself —
  and plays whatever you pick through yt-dlp like any other result. Three
  sites are built in and on by default: **Dailymotion**, the **Internet
  Archive** (audio items, ranked by downloads) and **PeerTube** (the whole
  federation, via SepiaSearch). Results from all enabled sites are merged
  round-robin so each site's best rows surface, every row names the site that
  found it, and a summary line under the search box reports how each site
  answered ("Dailymotion 25 · Internet Archive 3 · PeerTube: HTTP 403") — a
  failing site never sinks the others.
- **Indexers are definitions, not code** (the qBittorrent plugin's model,
  Jackett's idea): a small JSON document says how to build the search URL and
  how to read rows out of the response — a JSON path, RSS tags, or CSS
  selectors over HTML. Settings → yt-dlp → **Web search** has a toggle and a
  session health note per site, **View JSON** / **Export all** to copy
  definitions out, and a paste box to import your own (one or a whole array;
  bad definitions are rejected with plain-English errors and a bad one in a
  batch aborts the whole import). Adding a site yt-dlp supports is pasting a
  definition, never a plugin release. See the README for the format.
- **One-click catalog: the easy way to add sites.** Settings → Web search →
  **Browse catalog** fetches a curated list of ready-made definitions from the
  plugin's repository and adds any of them with one click — no JSON in sight.
  It opens with **Mixcloud** (DJ mixes and radio shows), **Niconico** and
  **Internet Archive · Video**; new catalog sites reach every user the moment
  they land in the repo, without a plugin update. An installed catalog site
  behaves exactly like a pasted one (toggle / View JSON / Remove). Every
  catalog entry is held to the bundled-def bar: validated, fixture-pinned in
  tests, and verified playable through yt-dlp — which is why Audius is absent
  (its search works, but yt-dlp's audius extractor is currently broken).
- **Import by link.** The paste box also takes a URL — a gist or repo raw
  link to a definition, an array of them, or a whole catalog-shaped file —
  and imports what it fetches, so sharing an indexer is sharing a link.
- Searching the Web tab works even while yt-dlp is missing — the sweep is
  plain HTTP; only playing a result needs the binary (the banner explains).

## v1.23.0
- **The fake `.mp4` ref suffix is retired.** Audio-vs-video now travels the
  documented way, both directions: every track the plugin hands the host
  carries `kind: "audio" | "video"` (the new `PluginTrack.kind` channel), and
  the host hands the intent back at resolve time as `opts.video` on
  `onResolveStreamByUri`. New refs are pure encoded page URLs — audio and
  video of one page share one identity — and `decodeRef` keeps parsing legacy
  suffixed refs forever, since they live in persisted queues. **Requires the
  host release that ships both halves** (`minAppVersion` 1.0.34): on an older
  host a suffix-less video ref would resolve as audio, so older hosts simply
  keep v1.22.x.

## v1.22.1
- **Sharper seek-preview filmstrips on long videos.** The storyboard picker's
  sheet budget doubles (8 → 16), so the readable 160×90 level (sb1) now covers
  videos up to about an hour — previously anything past ~33 minutes fell all
  the way to the 48×27 overview strip (sb3), whose tile interval is
  duration/100 and useless for seeking. Even longer videos now fall back to
  the biggest level that fits the budget (sb2, ~10s per tile) instead of sb3.
  Among readable levels the cheapest wins, so short videos keep choosing sb1
  over the 2-3× heavier sb0. Already-cached storyboards are reused as-is; the
  sharper pick applies to videos resolved from now on.


## v1.22.0
- **New track action: "Download with yt-dlp…".** Right-click any track — library,
  queue, playlist, a plugin view — and the plugin searches your configured
  fallback source (YouTube by default) for it, then opens the app's download
  dialog on the best hit: pick the quality (audio, or video when ffmpeg is
  present) and where to save it. The file is tagged with the track's own
  title/artist/album, not the uploader's video title. This restores what the
  app's removed "Download from yt-dlp…" entry did, as the plugin's own menu
  item — the app no longer generates download entries for providers.

## v1.21.1
- Its own icon: YouTube’s play button, replacing a generic download arrow. The
  qBittorrent plugin had picked the same glyph, so the two were indistinguishable
  in the sidebar and in Extensions.


## v1.21.0
- **Removed from the app's global search (Cmd+K).** Searching yt-dlp from the
  caption bar is gone; the plugin's own sidebar view is now the one place it
  searches. The dropdown could only hand you a blind top hit, while the sidebar
  offers the source tabs, view counts and the choice of which result is actually
  the song — two doors to the same room, and one of them was worse.

  It also stops Cmd+K being a cheap second way to spend searches on YouTube.
  Every one of them is a real request, and running out of them is what gets you
  asked to prove you're not a bot. Nothing else changes: playback, downloads and
  "Watch YouTube video" are untouched.


## v1.20.0
- **The log now explains why a track played the way it did.** Until now it
  recorded the commands it ran and little else, so a report of "this played at
  360p" or "this wouldn't play" had nothing behind it. Each resolve is now
  written as one readable story: what was searched, which stream was picked,
  what was retried and what fell back — each step with how long it took and, on
  failure, the reason. Resolves are tagged, so the two that overlap while the
  next track is being prepared can be told apart instead of interleaving into
  one another.

  It also records the video and audio formats a source actually publishes, and
  which one was taken — including any hidden by your resolution limit. That is
  the difference between "this source had nothing better" and "something chose
  badly", which was previously impossible to tell from the outside. All of it
  comes from information yt-dlp had already returned, so nothing extra is run
  and nothing is slower.

  Turn on logging in Settings → Debug, and "Report a problem" there picks up the
  tail of it.

- **A yt-dlp track now shows the page it came from.** Hovering the source icon
  next to a playing track showed a long encoded line beginning `ytdlp://` — the
  right address, but scrambled, and with no way to open it. It now shows the
  plain YouTube (or SoundCloud, Bandcamp, …) address, with a button to open it
  in your browser, and names the plugin properly instead of "Ytdlp". Tracks the
  plugin found by searching already did this; now the ones you played from its
  own view or from your queue do too.

  Needs the matching app change, which ships in the next Viboplr release. On
  earlier versions the panel reads as it did before and nothing else in this
  release is affected.


## v1.19.0
- **Video played through "prefer video" is no longer stuck at 360p.** Asked to
  find a video for a track you were playing as audio, the plugin handed the app
  a single stream that carried both picture and sound — and on YouTube the only
  stream of that kind is 360p, so that is what you got however good the source
  was. It now offers the app the full list of streams, the same list the yt-dlp
  browse view already provides, and the app pairs a high-resolution picture with
  a separate audio stream. Watching from the yt-dlp view was already unaffected.

- **A stream that gets refused is retried properly.** YouTube turns down a
  playable link outright a fair share of the time, for no reason to do with the
  link. The app now asks again, and this plugin no longer answers with the link
  it just handed over — a refused one stays refused, so repeating it turned a
  moment's bad luck into a track that appeared broken.

  Requires Viboplr 1.0.25 or newer for both of these; on earlier versions this
  release behaves exactly like 1.18.0.

## v1.18.0
- **Playing a track you've already played is now instant, and searches you
  repeat are too.** Resolving a track meant running yt-dlp twice — once to find
  it, once to get a playable link — about three seconds before any sound. Both
  answers are now remembered for a while, so a replay, a re-queue, or the same
  search again costs nothing.

  The bigger reason is not the wait. Every lookup is a request to YouTube, and
  it starts refusing a device that makes too many of them — that is the "sign
  in to confirm you're not a bot" block, and once it lands nothing plays until
  it lifts. Roughly halving the requests a listening session makes is the point;
  the speed is a side effect.

  A playable link is remembered for at most 30 minutes, and never past its own
  expiry with less than 15 minutes to spare — these links are short-lived and
  tied to your network, and one that dies mid-song is worse than a short wait
  before it starts. Searches are remembered for 10 minutes. A search that
  *fails* is never remembered, so retrying after a block really retries.

  Also makes the scoring Tuning tab usable: adjusting weights re-ranks the same
  results instantly instead of re-fetching them every time.

## v1.17.0
- **Fixed YouTube playback failing with 403 and skipping to the next track.**
  v1.16.4 fixed this for videos, but only for videos: that fix works by handing
  the app a list of streams to choose from, and a list was the only thing that
  could carry the request headers a signed link needs. Every other kind of
  playback returned a single URL and had nowhere to put them, so the app played
  a bare link with no `User-Agent`. YouTube's links are bound to the agent that
  requested them and refuse anything else. Audio now reports its headers too.

  This covers **audio played from a yt-dlp search result or a saved playlist**,
  and works on Viboplr 1.0.24.

  It also covers **tracks from your own library that yt-dlp resolves by title
  and artist**, which needed a matching change in the app — that half needs
  Viboplr 1.0.25 or newer. On 1.0.24 those tracks behave as they did before;
  nothing regresses.

- **Playback failures now say why.** When a track can't be played, the plugin
  re-runs the extraction in verbose mode and logs what it finds — YouTube's
  token and player-client details, which is what separates a temporary block
  from a genuinely unavailable video. This ran for downloads already; playback
  only ever logged "direct stream unavailable".

  It runs **once per session** and never delays playback: a block affects every
  track, so probing each one would add a pile of extra requests to a service
  that is already turning us away, and the app has already moved on to its next
  source by then. Failures that already explain themselves — a removed video, a
  sign-in wall, a region block — are not re-probed at all.

- **Fixed region-locked videos being reported as an unknown error.** The check
  looked for "not available in your country", but the wording is "has not made
  this video available in your country", so it never matched.

## v1.16.5
- Relaxed the minimum app version to 1.0.23.

## v1.16.4
- **Fixed native mpv YouTube playback.** yt-dlp now passes the request headers
  required by its signed YouTube stream URLs to Viboplr's native mpv engine.
  Without those headers YouTube returned 403 even for fresh, available streams.
  Requires Viboplr 1.0.24 or newer.

## v1.16.3
- **Removed direct-stream preflight requests.** Stream playback now hands the
  URL yt-dlp resolves directly to the selected playback engine. The old
  two-byte Rust range probe was not equivalent to mpv or WebKit playback and
  could add an unnecessary request to signed YouTube media URLs.

## v1.16.2
- **Retry transient direct-stream 403s once.** YouTube can reject a newly
  minted googlevideo URL even when the video is otherwise available. After a
  failed direct-stream validation, the plugin now performs one fresh yt-dlp
  extraction and validates the replacement URL before reporting playback
  unavailable. Extractor failures such as bot checks and unavailable videos do
  not retry.


## v1.16.1
- **Improved direct-stream diagnostics.** When `yt-dlp -g` cannot obtain a
  playable URL, the plugin now logs its exit code and stderr to both the
  frontend log and the DevTools console. A direct-stream validation failure now
  logs the HTTP status too (for example, YouTube's temporary 403/rate gate),
  instead of collapsing into the browser's generic "no supported source" error.


## v1.16.0
- **Fixed: the seek-bar filmstrip never appeared on a video.** Seek-preview
  storyboards were being discovered from scratch on every single play. The sheet
  images were cached, but not the description of what they are — the grid, tile
  size and interval — so each play re-ran `yt-dlp -j` to work it out again.
  That call takes around twelve seconds, and the app gives a plugin a bounded
  window to answer; the answer arrived after the window closed, every time, so
  the filmstrip silently fell back to a plain seek bar. The description is now
  remembered alongside the images, and a video you have played before resolves
  instantly.

  Only successful lookups are remembered. A failure can be temporary — a bot
  check, a dropped connection — and remembering those would mean a video that
  failed once never showed a filmstrip again. If the cached images are cleared,
  the plugin notices and fetches them again rather than pointing at files that
  are no longer there.

- **Download progress now comes from yt-dlp itself.** A download here *is* the
  whole job — fetch both streams, merge them through ffmpeg — so the app had
  nothing to show but a spinner, sometimes for minutes. yt-dlp is now asked for
  machine-readable progress and it is forwarded to the app's download modal, so
  you get a real bar with a size, a speed and an ETA.

  A high-resolution video is two downloads (picture, then sound), each running
  0→100%, so the stage is named as it goes: *Downloading video* → *Downloading
  audio* → *Merging audio and video* — otherwise the bar appears to restart
  halfway through for no reason. Before the first sample arrives, unknown
  figures read as unknown rather than as zero: a 0% bar is a lie you would act
  on. Cancelling a download is reported as a cancellation, not as a broken
  install.

## v1.15.0
- **Searchable from the app's global search (Cmd+K).** yt-dlp now registers as a
  search provider, so a query in the caption bar can be sent to it and its
  results play straight from the dropdown. Useful mainly when you have no local
  library: that search only ever covered music on your machine, so for a
  streaming-only setup it could never match anything.

  The host asks **only when you pick the "Search … on yt-dlp" row** — never while
  you type. A search shells out to the binary and takes seconds, so a
  keystroke-triggered search would spawn a process per character. Results carry a
  `ytdlp://` path, so playing one doesn't re-search through the fallback
  resolver.

  Registered at runtime and only when yt-dlp is actually installed — a provider
  that can't answer shouldn't be offered at all. `minAppVersion` is deliberately
  unchanged: the registration is feature-detected, so on an older host the plugin
  simply omits this one feature instead of being held back entirely.

## v1.14.1
- **Fixed: video downloads produced an .mp4 that plays with no picture.** The
  merged-video selector asked yt-dlp for `bestvideo*+bestaudio`, and yt-dlp's
  default codec ranking prefers AV1 over H.264 and Opus over AAC — so a
  "Video · MP4" download came back as AV1 + Opus forced into an MP4 container.
  AVFoundation (QuickTime, Finder, the app's own webview) can't decode either in
  that container, so the file opened as audio-only. Video downloads now ask for
  H.264 + AAC first and only fall back to the codec-agnostic best when a source
  offers no such pair. A higher-resolution AV1/VP9 stream is deliberately skipped
  — on YouTube H.264 covers up to 1080p, and a playable file beats an extra 4K
  that nothing opens.
- The merge container is now `mp4/mkv` rather than a forced `mp4`. When the
  fallback tiers do land on codecs MP4 can't legally carry, yt-dlp writes an
  .mkv instead of mislabelling the file, and the saved name follows the real
  container. Also applies to "download then play" playback.

## v1.14.0
- **Seek-preview thumbnails.** Hovering the seek bar on a YouTube video now shows a
  thumbnail of that moment. Uses YouTube's *own* published storyboard sprite sheets
  (the `sb0`-`sb3` formats) rather than extracting frames — nothing decodes video and
  the stream is never fetched twice, so it costs ~58-170 KB and one `yt-dlp -j` call.
  Sheet **bytes** are cached under plugin storage, not their urls: YouTube signs
  storyboard urls with a short-lived `sqp` parameter while the images themselves never
  change, so a cached url would be dead within hours.

  Level choice trades tile size against download size, because YouTube keeps the same
  ~2-10 s interval at every level and grows the *sheet count* instead — a 3-hour video
  is 45 sheets at 160x90 but one at 48x27. The picker takes the largest readable tile
  that stays within an 8-sheet budget, falling back to the cheapest level when nothing
  qualifies (so long videos get coarse previews rather than a 45-request download).

  Requires a host with `api.playback.onResolveStoryboard`. `minAppVersion` is
  deliberately unchanged — the registration is feature-detected, so on an older host
  the plugin simply omits this one feature instead of being held back entirely.

## v1.13.0
- **Separate audio & video scoring profiles for finding a track.** When the
  plugin has to *pick* a result from a search — the playback/download fallback
  (Spotify tracks, library misses) and the "Watch YouTube video" / prefer-video
  paths — it now ranks candidates with one of two tunable profiles instead of a
  single view-boost + duration heuristic. The **audio** profile favors clean
  official-audio / "- Topic" uploads whose length matches the track; the
  **video** profile favors the official music video / VEVO upload, popularity-led.
  Scoring is a weighted sum over relevance, views and duration match plus
  title/channel keyword signals (official / official audio / official video · MV /
  Topic / VEVO / lyrics / live / cover / remix / instrumental / sped-up·nightcore·8D).
- **Tuning tab** (Settings → yt-dlp → Debugging → "Show scoring in results" adds
  a "🔧 Tuning" tab to the yt-dlp sidebar). Rank a real search with either
  profile, see the full per-signal breakdown behind every result, and edit any
  weight live — the list re-ranks instantly with no re-fetch. The edited profile
  is the live one, so tuning immediately changes what automated resolves pick;
  Reset restores the defaults. Controls sit beside the ranked results.
- **"Last resolve" moved to its own "🧭 Last resolve" tab** (same Debugging
  toggle) and now shows the **profile used** plus the same per-signal
  calculations as Tuning, with the winning pick marked. Previously it was an
  inline panel in the search view with no score breakdown.
- Scoring debug annotations and the two new tabs are all opt-in behind the
  existing "Show scoring in results" toggle; nothing changes with it off.


## v1.12.0
- **"Last resolve" debug panel.** With debug scoring on (Settings → yt-dlp →
  Debugging), the yt-dlp sidebar now shows a panel — right when a track is
  resolved — listing every candidate the resolver considered, scored, with the
  one it actually picked marked by a ✓. Covers the invisible automated paths:
  the playback/download fallback (Spotify tracks, library misses) and the
  "Watch YouTube video" action. So when the wrong video plays, you can see the
  alternatives and exactly why the winner won (e.g. a duration match that beat a
  higher-scored result), and click any candidate to Play/Watch/Download and
  compare. Only active while debug scoring is on; a Clear button dismisses it.

## v1.11.0
- **Debug scoring (Settings → yt-dlp → Debugging).** A new "Show scoring in
  results" toggle annotates every search result with how it was ranked — its
  final position, whether the view boost moved it up or down, and the score that
  put it there (e.g. `#1 · was #2 · score 12.34 · boost +13.34`). Searches, the
  "Watch YouTube video" action and the playback/download fallback all rank the
  same way, so typing a track's "title artist" in the sidebar shows exactly why
  the automated pick chooses what it chooses. Off by default; nothing changes
  about how results are ranked — this only makes the existing ranking visible.

## v1.10.0
- **View counts in search results.** Each result now shows its video's view
  count in the row subtitle (e.g. `Radiohead · 1.5B views`), so it's easy to
  spot the real/official upload at a glance. Sources that don't report a view
  count just show the artist as before.
- **Searches lean toward popular results (usually the official music video).**
  yt-dlp's relevance ordering stays the primary signal, but results now get a
  gentle boost based on view count: a runaway view lead — an official video with
  100–1000× the views of a cover or lyric re-upload — climbs to the top, while a
  modest edge barely moves anything. Pasted links and playlists keep their
  original order, and sources without view data are unaffected.

## v1.9.0
- **Hi-res video streaming (up to 4K).** Watching a video no longer caps at the
  360–720p muxed stream. On the **native (mpv) playback engine**, the plugin now
  hands the host the full menu of a source's streams and the host picks a hi-res
  **video-only** stream paired with a separate **audio-only** stream, which mpv
  merges on the fly — so YouTube plays at 1080p/1440p/4K with no download wait.
  The browser engine can't merge two streams, so it still gets the self-contained
  muxed stream (and is used as the instant fallback if a native play fails).
  Requires app **v1.0.3+** (new stream-candidate contract).
- **Max video quality setting** (Settings → yt-dlp → Playback): cap streaming and
  the default video download at Best / 4K / 1080p / 720p / 480p. Defaults to
  1080p so 4K isn't pulled by surprise.
- **Resolution choices for video downloads.** The download quality picker now
  offers Video · MP4 at Best / 4K / 1080p / 720p / 480p, mirroring the streaming
  choices (previously a single "best" video option).

## v1.8.1
- **Fix: non-Latin titles (Greek, Cyrillic, etc.) came back as mojibake on
  Windows** — search results, Link-tab fetches, and downloaded-file metadata
  (title/artist/album tags) could all show garbled text for sites whose pages
  contain non-ASCII text, because yt-dlp writes some `--print` output using
  the OS locale's ANSI codepage rather than UTF-8 (the host's
  `PYTHONUTF8`/`PYTHONIOENCODING` env vars don't override this internal
  yt-dlp behavior). Every yt-dlp invocation that reads text back now passes
  `--encoding utf-8` explicitly.


## v1.8.0
- **Clearer download quality options.** Every option now reads "Type · Format —
  note": *Audio · Original — keeps the source codec*, *Audio · AAC (.m4a) —
  re-encode*, *Audio · MP3 — re-encode*, *Audio · FLAC — lossless wrap of a
  lossy source*, *Video · MP4 — best video + audio, merged*. On newer app
  versions each option also shows a full explanation under the picker (what
  the format really is, typical source bitrates, that tags are embedded);
  older apps just show the improved labels.
- **Removed the Opus re-encode option** — unused. If it was your remembered
  choice, the modal falls back to Original; programmatic `enqueue` calls with
  `format: "opus"` still work.

## v1.7.1
- **Downloads that fail with HTTP 403 now retry once with a fresh extraction.**
  YouTube's media URLs are minted per-extraction and sometimes get a transient
  403 gate (SABR/PO-token enforcement) — a new extraction mints fresh URLs and
  usually passes, so what used to need a manual retry now happens automatically.
  Applies to both the download modal and download-then-play playback.
- **Persistent download errors now note when yt-dlp itself is outdated**
  ("Installed yt-dlp X is outdated (latest Y) — update it in Settings →
  Dependencies") — a stale yt-dlp is the other common cause of YouTube 403s.

## v1.7.0
- **Fixed the first download after every app restart failing** ("Provider could
  not resolve this track for download"). The plugin's startup cleanup removes
  its whole temp folder, and resolving a missing folder returns nothing — so
  the download ran with a literal `-P null` output dir. Missing temp/cache
  folders are now recreated on demand.
- **Downloads make one yt-dlp request instead of two.** The metadata
  (artist/album/year) now rides the download run itself rather than a separate
  fetch — half the request volume, which matters because YouTube temporarily
  rate-gates devices that make too many ("sign in to confirm you're not a bot").
- **When YouTube's bot check kicks in, the plugin now tells you** — one
  notification per session — instead of playback silently falling back (e.g.
  to your library's audio copy of the song) and searches coming back empty
  with no explanation.
- **Download failures now report the real reason** (bot check / needs sign-in /
  format unavailable / video removed / HTTP 403). Shown in the download modal
  on hosts new enough to pass provider messages through; older hosts keep the
  generic message.
- **Link tab: new Paste button** next to Fetch — one click pastes the link from
  the clipboard and fetches it. Each source tab also keeps its own typed text.
  (Both light up on hosts new enough to support them; older hosts are
  unaffected.)

## v1.6.0
- **Link tab: fetched playlists get a header with whole-list actions.** Pasting a
  playlist / album / set now shows a sticky header with the playlist's title and
  its TRUE track count, plus one-click **Play all** (with a queue banner naming
  the playlist) and **Queue all** — no need to select rows first. Rows are
  numbered in source order, and the 100-track cap note now says how many tracks
  the link really has ("Showing the first 100 of 342 tracks").
- **Each source tab keeps its own search.** YouTube / SoundCloud / Link each
  remember their own query and results, so flipping tabs no longer shows one
  tab's results under another — and a fetched link survives a detour through
  the search tabs.
- **Fixed video playback on sites with no combined video+audio stream (e.g.
  Reddit).** Reddit only serves split DASH/HLS streams, so "Watch" failed with
  "Requested format is not available". When no muxed stream exists, the plugin
  now streams the site's HLS master playlist — one URL carrying the video
  renditions and the audio group.
- Titles from sites that HTML-escape them (e.g. Reddit) now display decoded —
  "Clips &amp; More" reads "Clips & More".

## v1.5.0
- **New "Watch YouTube video" right-click action on any track.** Appears in the
  context menu on every track surface — library, queue, playlists, search
  results, similar tracks. It searches YouTube by the track's title + artist and
  plays the top hit as a video in the in-app theater. (This replaces the host's
  old built-in "Find in YouTube", which opened the video in your browser.)

## v1.4.0
- **Fixed downloads failing with "Provider could not resolve this track".** The
  cover-art embed step (`--embed-thumbnail`) needs the Python `mutagen` module,
  which the managed yt-dlp zipapp's system Python often lacks — for opus/ogg/flac
  (i.e. the default "Original") that aborted the *entire* download. We no longer
  embed cover art; tags (artist/album/year) still embed via ffmpeg, and in-app
  artwork is unaffected (it comes from the track, not the file).
- **Downloading a video you're watching now defaults to Video (MP4)** instead of
  audio (on hosts new enough to honor the hint; older hosts are unaffected). You
  can still pick any audio format.

## v1.3.0
- **New "Link" tab.** Paste a URL and get the track(s): a single video becomes one
  track, and a **playlist / album / set** (YouTube, SoundCloud, Bandcamp, …) fans
  out into all of its tracks — ready to play, queue or download like any result.
- Pasted playlists are capped at 100 tracks so a huge list can't flood the view or
  queue (with a note when the cap is hit).
- Fixed a wrong assumption in the URL path: `--no-playlist` only disambiguates a
  "video + &list=" watch URL toward the single video; it never blocked a pure
  playlist URL from expanding.

## v1.2.0
- **Stream mode no longer falls back to downloading.** A direct-stream failure now
  fails cleanly instead of downloading the whole file first — that fallback was
  slow and couldn't fix a codec the player can't decode (that's the mpv engine's
  job). Use "Download then play" for a guaranteed local copy.
- Fixed a crash where the (now-removed) fallback / download mode could pass an
  invalid `-P null` output dir to yt-dlp when the cache path was unavailable.

## v1.1.0
- Honor the host's **"Prefer video"** hint (Settings → Playback): when set, the
  fallback resolver returns the music **video** stream and flags it so the host
  plays it in the theater — so a Spotify (or other metadata-only) playlist can be
  watched as clips. Falls back to audio when no video is available, and is a
  no-op on hosts without the hint (backward-compatible).

## v1.0.0
- Initial release. Successor to the YouTube plugin.
- Play and download **audio and video** from YouTube, SoundCloud, Bandcamp, Vimeo and 1000+ other yt-dlp-supported sites.
- **Hybrid playback:** stream directly (`yt-dlp -g`, validated) and fall back to download-then-play; switchable to download-only in settings.
- Sidebar search view with YouTube / SoundCloud source tabs and URL paste for any supported site. Per-selection actions: **Play** / **Queue** (audio), **Watch** / **Queue video** (video theater), **Download** (format picker incl. MP4) — no global audio/video mode. Rows carry a `ytdlp://` ref so the native right-click menu + drag-to-queue work.
- Per-**video** thumbnails in results (deterministic `i.ytimg.com/vi/<id>` — flat search returns none, which otherwise fell back to the artist image).
- SoundCloud search hides **Go+ 30-second previews** (paywalled tracks that only expose a snippet without auth); pasted URLs are never filtered.
- **Fallback resolver source** setting (Settings → yt-dlp), default **YouTube** — the site used to resolve a track with no direct source of its own (e.g. played from Spotify, or a library track missing on disk), for both playback and download. Switchable to SoundCloud.
- Download provider with Original / AAC / MP3 / Opus / FLAC / Video (MP4) qualities, plus interactive search in the download modal.
- **Tags + cover art embedded on download** via yt-dlp (`--embed-metadata --embed-thumbnail`), using yt-dlp's real music metadata (e.g. artist "Pixies", album "Doolittle", year 1989 — not the channel name). Host-supplied metadata (a real library track) takes precedence.
- **"Original" is a true lossless copy** (`-x --audio-format best`): keeps the source codec (YouTube Opus stays Opus) and only fixes the container to a taggable, non-webm one (opus→ogg, aac→m4a, flac→flac) — avoiding the host's webm→AAC re-encode and the earlier mislabeled-`.flac` bug. Honest quality labels; "Original" is the default.
- Registers the `ytdlp://` scheme and keeps legacy `youtube://` tracks playable/downloadable.
