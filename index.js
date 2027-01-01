// viboplr-ytdlp — play & download audio and video from YouTube, SoundCloud,
// Bandcamp, Vimeo and 1000+ other sites via yt-dlp. Replaces the YouTube plugin.
//
// Design notes:
//  - Dependency detection is the HOST's job. We only READ cached status via
//    api.system.getDependency (never probe --version, never check releases). The
//    host surfaces missing/updatable yt-dlp/ffmpeg (sidebar dot + Settings →
//    Dependencies). We just gate our work on what it reports.
//  - Playback is HYBRID: try a direct stream URL (one `yt-dlp` extraction that
//    prints the url AND its http_headers) or download then play. A setting
//    forces download-only for maximum reliability.
//  - Cache filenames come from a deterministic hash of the source and temp names
//    from a monotonic counter — so the same source always maps to the same file
//    and a re-run can find it. (Date and Math ARE in the sandbox; this is a
//    determinism choice, not a missing global. Expiry logic does use Date.now.)

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------
var ytDlpVersion = null;
var ffmpegVersion = null;
var ytDlpLatest = null; // newest yt-dlp per the host's cached release check (never fetched here)
var statusLoaded = false;

// Settings (persisted).
var cacheMaxMb = 100;
var playbackMode = "stream"; // "stream" (hybrid) | "download"
var searchSource = "youtube"; // default source for the sidebar view + modal search
var resolverSource = "youtube"; // site the metadata fallback resolver searches (Spotify/library-miss playback + downloads)
// Max video height (px) for hi-res streaming + the default video download. 0 =
// best available (no cap). Streaming a video-only + audio-only pair only happens
// on the native mpv engine (which merges them); the browser engine still gets a
// muxed stream regardless. 1080 by default to avoid pulling 4K by surprise.
var maxVideoHeight = 1080;
// When on, each sidebar search result shows its ranking score breakdown
// (relevance position, view boost, final score) so you can see WHY a result
// landed where it did — and why the automated pick (Watch / playback fallback,
// same pipeline) chose what it chose. Off by default; persisted.
var debugScoring = false;
// Debug: the most recent AUTOMATED resolve (playback/download fallback or the
// "Watch YouTube video" action). Captured so the sidebar can show which
// candidate the resolver picked, and the alternatives it scored, right when a
// track is resolved. Only populated while debugScoring is on. Cleared on
// deactivate. Shape: { kind, query, source, target, candidates, chosen }.
var lastResolve = null;

// The two tunable scoring profiles that drive which candidate a RESOLVE picks
// (audio playback/download fallback vs. "Watch"/preferVideo). Seeded from the
// defaults, overwritten by stored values on activate. See "Scoring profiles".
var scoringAudio = null;  // lazily set to defaultProfile("audio") on activate
var scoringVideo = null;  // lazily set to defaultProfile("video") on activate
// Debug-only tabs (visible only while debugScoring is on), each swapping the
// search UI within the same sidebar item (no extra sidebar entries). At most one
// is open at a time; selecting a real source tab closes both.
//   tuneOpen    — the live scoring-profile tuner
//   resolveOpen — the "Last resolve" readout (what the last automated pick scored)
var resolveOpen = false;
// Tuning tab: the profile being edited, the query/target-duration inputs, and
// the last raw fetch it ranked (kept so editing a param re-ranks WITHOUT
// re-fetching).
var tuneOpen = false;
var tuneProfile = "audio"; // "audio" | "video"
var tuneQuery = "";
var tuneTarget = null;     // target duration (secs) or null
var tuneResults = null;    // raw candidates from the last Run (null before first)
var tuneBusy = false;
// Raw typed text for the numeric inputs, so a live re-render hands each input
// back exactly what was typed (partial values like "-" or "1." survive) while
// the parsed number drives the profile. Cleared on reset / profile switch.
var tuneParamText = {};    // param key -> raw string
var tuneTargetRaw = null;  // raw target-duration string (null = derive from tuneTarget)

// Shared resolution choices, used for BOTH the streaming cap (Settings) and the
// video download quality options. Order is best → lower (the first is default).
var VIDEO_RESOLUTIONS = [
  { height: 0, label: "Best available" },
  { height: 2160, label: "4K · 2160p" },
  { height: 1080, label: "1080p" },
  { height: 720, label: "720p" },
  { height: 480, label: "480p" }
];

// Sidebar search view state — kept PER SOURCE TAB, so flipping tabs never
// shows one source's results under another tab's UI (and a fetched link
// survives a detour through the search tabs). Each entry: { query, results,
// meta } where `results` is an array of candidates (null before the first
// search) and `meta` is a link fetch's playlist info ({ title, count }) or null.
var tabState = {};
function stateFor(source) {
  // `webEngines` is only ever set on the Web tab: the per-indexer outcome of
  // the sweep that produced `results` (see webSearchAll), for the summary line.
  if (!tabState[source]) tabState[source] = { query: "", results: null, meta: null, webEngines: null };
  return tabState[source];
}
// One search runs at a time; searchingSource marks the tab that owns the
// spinner / Cancel button. searchGen is bumped on every search start AND on
// cancel; an in-flight search compares its captured generation and discards
// its result if the value has moved on.
var searching = false;
var searchingSource = null;
var searchGen = 0;

// Cache-eviction bookkeeping (see cleanupCache).
var inFlightFiles = {};
var lastSourceFile = null;
var cleanupChain = Promise.resolve();
var convSeq = 0; // monotonic counter for unique temp filenames

// ---------------------------------------------------------------------------
// Search sources
// ---------------------------------------------------------------------------
// prefix: the yt-dlp search extractor (null ⇒ no search, URL/paste only).
var SOURCES = {
  youtube:    { label: "YouTube",    prefix: "ytsearch" },
  soundcloud: { label: "SoundCloud", prefix: "scsearch" },
  // The "Web" tab has no yt-dlp search extractor either — it sweeps the web
  // indexer definitions (see "Web indexers" below) with plain HTTP and the
  // result rows are page URLs yt-dlp can play. A pasted URL still goes
  // through yt-dlp exactly like the other tabs.
  web:        { label: "Web",        prefix: null },
  // The "Link" tab has no search extractor — it only takes a pasted URL, and a
  // playlist / album / set URL fans out into its entries (capped by LINK_MAX).
  link:       { label: "Link",       prefix: null }
};
// Ordered list for the source tabs.
var SOURCE_ORDER = ["youtube", "soundcloud", "web", "link"];
// Cap on entries pulled from a pasted playlist/album/set, so an enormous list
// can't flood the view or the queue. A single video returns one row, untouched.
var LINK_MAX = 100;

// yt-dlp writes non-ASCII --print output (titles, artists, albums) using
// locale.getpreferredencoding() for some internal paths, which on Windows is
// the ANSI codepage (e.g. cp1253 on Greek Windows) rather than UTF-8 — the
// host's PYTHONUTF8/PYTHONIOENCODING env vars don't override this. yt-dlp's
// own --encoding flag does. Every invocation that reads text back (search,
// link fetch, download metadata) must carry this.
var ENCODING_ARGS = ["--encoding", "utf-8"];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function basename(p) { return p.replace(/^.*[\/\\]/, ""); }
function stemOf(name) { var d = name.lastIndexOf("."); return d > 0 ? name.substring(0, d) : name; }
function extOf(p) { var m = p.match(/\.([^.\/\\]+)$/); return m ? m[1].toLowerCase() : ""; }

// Seconds -> "m:ss" / "h:mm:ss". Returns "" for null/NaN/negative.
function formatDuration(secs) {
  if (secs == null || isNaN(secs) || secs < 0) return "";
  var s = Math.floor(secs % 60), m = Math.floor((secs / 60) % 60), h = Math.floor(secs / 3600);
  var mm = (h > 0 && m < 10 ? "0" : "") + m, ss = (s < 10 ? "0" : "") + s;
  return (h > 0 ? h + ":" : "") + mm + ":" + ss;
}

// View count -> compact "1.5B views" / "16M views" / "573K views" / "42 views".
// Floors like YouTube (1 decimal below 10 of a unit, whole above). Returns ""
// for null/NaN/negative. Pure; exported for tests.
function formatViews(n) {
  if (n == null || isNaN(n) || n < 0) return "";
  function unit(x) {
    var v = x < 10 ? Math.floor(x * 10) / 10 : Math.floor(x);
    return String(v);
  }
  if (n >= 1e9) return unit(n / 1e9) + "B views";
  if (n >= 1e6) return unit(n / 1e6) + "M views";
  if (n >= 1e3) return unit(n / 1e3) + "K views";
  return n + (n === 1 ? " view" : " views");
}

// Deterministic base36 hash (djb2) — used for cache filenames since the sandbox
// has no Math.random/Date. Length is folded in to further cut collision odds.
function hashSlug(s) {
  var h = 5381;
  for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + s.length.toString(36);
}

// Cache stem is per (source-url, kind) so audio and video of the same URL don't
// collide. Stems are [a-z0-9] — safe as filenames and easy to validate.
function cacheStem(url, isVideo) { return hashSlug(url) + (isVideo ? "v" : "a"); }
var STEM_RE = /^[a-z0-9]+$/;

function isHttpUrl(u) { return typeof u === "string" && /^https?:\/\//i.test(u); }

// yt-dlp --print emits titles as the site provides them — some extractors
// (e.g. Reddit) HTML-escape them ("Clips &amp; More"). Decode the common
// entities; &amp; is decoded LAST so "&amp;lt;" can't double-decode into "<".
function decodeHtmlEntities(s) {
  if (!s || s.indexOf("&") === -1) return s;
  return s
    .replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); })
    .replace(/&#x([0-9a-f]+);/gi, function (m, h) { return String.fromCharCode(parseInt(h, 16)); })
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// Render an exec argv as a copy-pasteable command line (for logs).
function formatCmd(program, args) {
  var parts = [program];
  for (var i = 0; i < args.length; i++) {
    var a = String(args[i]);
    parts.push(/\s/.test(a) ? '"' + a + '"' : a);
  }
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// ytdlp:// scheme encoding
// ---------------------------------------------------------------------------
// A track's identity is the source webpage URL, encoded into a ytdlp:// path so
// it survives queue persistence and is re-resolved to a fresh stream at play
// time. Dots are percent-escaped so the host's path-extension video detection
// never trips on the encoded URL — a page URL that itself ends in ".mp4" must
// not classify an audio ref as video.
//
// Audio-vs-video no longer rides the URI: the fake ".mp4" suffix is retired.
// The claim travels as PluginTrack.kind (buildTrack), and the resolve intent
// arrives as opts.video on onResolveStreamByUri. decodeRef still parses
// suffixed refs forever — they live in persisted queues.
function encodeRef(url) {
  return "ytdlp://" + encodeURIComponent(url).replace(/\./g, "%2E");
}
// Decode the id portion (everything after "ytdlp://") back to { url, isVideo }.
// isVideo is true only for LEGACY suffixed refs (pre-1.23.0 persisted queues);
// new refs carry no kind and rely on opts.video at resolve time.
// Returns null when the decoded value isn't an http(s) URL (guards exec).
var VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|avi|wmv)$/i;
function decodeRef(id) {
  if (!id) return null;
  var isVideo = VIDEO_EXT_RE.test(id);
  var enc = isVideo ? id.replace(VIDEO_EXT_RE, "") : id;
  var url;
  try { url = decodeURIComponent(enc); } catch (e) { return null; }
  if (!isHttpUrl(url)) return null;
  return { url: url, isVideo: isVideo };
}

// ---------------------------------------------------------------------------
// Legacy youtube:// compatibility
// ---------------------------------------------------------------------------
// Existing queues/playlists may still carry youtube://<11-char-id> paths from the
// old plugin. Keep them playable/downloadable by mapping the id to a watch URL.
var YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;
function youtubeWatchUrl(id) { return "https://www.youtube.com/watch?v=" + id; }

// Extract the 11-char YouTube video id from a watch / youtu.be / shorts URL, else null.
function ytVideoId(url) {
  if (!url) return null;
  var m = url.match(/[?&]v=([A-Za-z0-9_-]{11})/) ||
    url.match(/youtu\.be\/([A-Za-z0-9_-]{11})/) ||
    url.match(/\/shorts\/([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

// Best thumbnail for a search candidate. Flat-playlist search returns no
// thumbnail (%(thumbnail)s == "NA"), and if we pass none the host falls back to
// name-based artwork (the ARTIST image, not the video). So prefer yt-dlp's
// thumbnail when present, else a deterministic per-VIDEO YouTube thumbnail.
function thumbFor(url, ytThumb) {
  if (isHttpUrl(ytThumb)) return ytThumb;
  var id = ytVideoId(url);
  return id ? "https://i.ytimg.com/vi/" + id + "/mqdefault.jpg" : undefined;
}

// ---------------------------------------------------------------------------
// Title parsing (best-effort "Artist - Song")
// ---------------------------------------------------------------------------
var REMASTER_SUFFIX = /\s*-\s*.*remaster.*$/i;
function stripRemasterSuffix(s) { if (!s) return s; return s.replace(REMASTER_SUFFIX, "").trim() || s; }

var TITLE_NOISE = [
  /\s*[\(\[][^\)\]]*official[^\)\]]*[\)\]]\s*$/i,
  /\s*[\(\[][^\)\]]*lyric[^\)\]]*[\)\]]\s*$/i,
  /\s*[\(\[][^\)\]]*(audio|visualizer|hd|hq|4k)[^\)\]]*[\)\]]\s*$/i,
  /\s*-\s*(official video|official audio|hd|hq|4k)\s*$/i,
  /\s+(hd|hq|4k)\s*$/i
];
function cleanTitle(s) {
  if (!s) return s;
  var prev;
  do {
    prev = s;
    for (var i = 0; i < TITLE_NOISE.length; i++) s = s.replace(TITLE_NOISE[i], "");
    s = stripRemasterSuffix(s);
    s = s.trim();
  } while (s !== prev);
  return s;
}
// Returns { artist, title }. Splits on the first " - "/en-dash/em-dash; falls
// back to the uploader/channel as artist.
function parseTrackTitle(rawTitle, uploader) {
  var cleaned = cleanTitle(rawTitle) || rawTitle || "";
  var seps = [" - ", " – ", " — "];
  for (var i = 0; i < seps.length; i++) {
    var idx = cleaned.indexOf(seps[i]);
    if (idx > 0) {
      var left = cleaned.substring(0, idx).trim();
      var right = cleaned.substring(idx + seps[i].length).trim();
      if (left && right) return { artist: left, title: right };
    }
  }
  return { artist: uploader || "", title: cleaned };
}

// A search candidate { url, title, uploader, durationSecs, thumbnail } -> host
// PluginTrack. Shared by Play/Queue/row-click so they can't drift.
function buildTrack(c, isVideo) {
  var parsed = parseTrackTitle(c.title, c.uploader);
  return {
    title: parsed.title || c.title || c.url,
    artist_name: parsed.artist || c.uploader || null,
    duration_secs: c.durationSecs != null ? c.durationSecs : null,
    path: encodeRef(c.url),
    image_url: thumbFor(c.url, c.thumbnail),
    // The one channel for audio-vs-video (PluginTrack.kind). The legacy ".mp4"
    // URI suffix is retired — minAppVersion gates this plugin to hosts that
    // read `kind` and send `opts.video` back at resolve time.
    kind: isVideo ? "video" : "audio"
  };
}

// "Watch YouTube video" queues the SONG the user picked, played from the video
// found for it. The names come from the menu target, not the upload ("Artist -
// Song (Official Video)", the uploader): likes, the scrobble, lyrics and Now
// Playing info key on title + artist, so a video named after itself would like,
// scrobble and look up a different song. Everything that describes the SOURCE —
// the ref, the kind, the thumbnail, the video's own length — stays the video's.
// parseTrackTitle (via buildTrack) is still right for searches and the sidebar
// view, where there is no song to name the result after.
function buildWatchTrack(c, target) {
  var t = buildTrack(c, true);
  t.title = target.title;
  t.artist_name = target.artistName || null;
  t.album_title = target.albumTitle || null;
  return t;
}

// Play a watched video next without touching the rest of the queue. Returns how
// it landed, so the caller can say so:
//   "next"     — the host's playNext inserted it after the playing entry and
//                started it (the canonical insert-next-and-play, vibo#183).
//   "played"   — the queue was empty, so playing it replaces nothing.
//   "inserted" — an older host: inserted after the playing entry (or appended
//                when the host can't report the queue), NOT started. Never
//                playTracks here — that replaced the user's whole queue for a
//                "watch this" click, which is what this exists to stop.
function playWatchTrackNext(api, track) {
  var pb = api.playback;
  if (typeof pb.playNext === "function") {
    pb.playNext(track);
    return "next";
  }
  var q = typeof pb.getQueue === "function" ? pb.getQueue() : null;
  if (q && q.tracks && q.tracks.length === 0) {
    pb.playTracks([track], 0);
    return "played";
  }
  var pos = q && q.tracks && typeof q.index === "number" ? q.index + 1 : -1;
  pb.insertTracks([track], pos);
  return pos === -1 ? "appended" : "inserted";
}

// Split tracks into those not yet in the queue and the ones that are, by
// `path` — exactly the key the host's own duplicate check compares. Used by the
// play_url assistant tool: newer hosts answer a duplicate insertTracks with a
// banner for the user to decide, which is right for a button press but wrong
// for a tool call (the assistant would be told "enqueued" while the tracks
// wait on a prompt nobody asked for). Skipping them here means the host never
// sees a duplicate and the tool can report what really landed.
function splitAlreadyQueued(tracks, queueTracks) {
  var queued = {};
  for (var i = 0; i < queueTracks.length; i++) {
    var p = queueTracks[i] && queueTracks[i].path;
    if (p) queued[p] = true;
  }
  var fresh = [], skipped = [];
  for (var j = 0; j < tracks.length; j++) {
    if (tracks[j].path && queued[tracks[j].path]) skipped.push(tracks[j]);
    else fresh.push(tracks[j]);
  }
  return { fresh: fresh, skipped: skipped };
}

// ---------------------------------------------------------------------------
// Tool status (read-only, from the host — never probed here)
// ---------------------------------------------------------------------------
async function loadToolStatus(api) {
  if (api.system && typeof api.system.getDependency === "function") {
    var results = await Promise.all([
      api.system.getDependency("yt-dlp"),
      api.system.getDependency("ffmpeg")
    ]);
    var y = results[0], f = results[1];
    ytDlpVersion = y && y.installed ? (y.version || "unknown") : null;
    ffmpegVersion = f && f.installed ? (f.version || "unknown") : null;
    ytDlpLatest = y && y.latest ? String(y.latest) : null;
  } else {
    ytDlpVersion = "unknown";
    ffmpegVersion = "unknown";
  }
  statusLoaded = true;
  statusLoadedAt = Date.now();
  // The download qualities depend on ffmpeg; re-prime the host's cache of
  // them whenever its presence changes (first load included).
  if (qualitiesHaveFfmpeg !== !!ffmpegVersion) registerQualities(api);
}

// Re-read now and then, not once per session: the user updates yt-dlp from
// Extensions → Tools while we run, and a status read at activation kept
// reporting the old version in every trace for the rest of the session. The
// host's answer is cache-only, so a re-read costs one IPC round trip.
var TOOL_STATUS_TTL_MS = 60 * 1000;
var statusLoadedAt = 0;

// Pure; exported for tests.
function toolStatusStale(loaded, loadedAt, now) {
  return !loaded || now - loadedAt >= TOOL_STATUS_TTL_MS;
}

async function ensureToolStatus(api) {
  if (toolStatusStale(statusLoaded, statusLoadedAt, Date.now())) await loadToolStatus(api);
}

// Map yt-dlp stderr to a user-facing reason — the host download modal shows
// thrown messages, so the real cause reaches the user instead of a generic
// "could not resolve" failure. Pure; exported for tests.
function classifyYtdlpError(stderr) {
  var s = stderr || "";
  if (/sign in to confirm/i.test(s)) {
    return "YouTube rejected the request with a sign-in / bot check. This is temporary — try again in a few minutes.";
  }
  if (/account authentication is required|--cookies/i.test(s)) {
    return "The site requires a signed-in account to access this item.";
  }
  if (/requested format is not available/i.test(s)) {
    return "The requested format isn't available for this item.";
  }
  // "available in your country", not "not available in your country": yt-dlp's
  // actual geo-block wording is "The uploader has not made this video available
  // in your country", where the negation is nowhere near the phrase.
  if (/video unavailable|private video|has been removed|geo.?restricted|available in your country/i.test(s)) {
    return "The video is unavailable (removed, private or region-locked).";
  }
  if (/HTTP Error 403/i.test(s)) {
    return "The site refused the transfer (HTTP 403) — often temporary; updating yt-dlp may help.";
  }
  // Fall back to the last ERROR: line, minus the "[extractor] id:" prefix.
  var lines = s.split("\n");
  for (var i = lines.length - 1; i >= 0; i--) {
    var m = lines[i].match(/^ERROR:\s*(.*)$/);
    if (m) return "yt-dlp: " + m[1].replace(/^\[[^\]]*\]\s*[^\s:]*:\s*/, "").trim();
  }
  return "yt-dlp could not download this item.";
}

// Absolute filesystem path (POSIX or Windows drive letter)?
function looksLikePath(s) { return /^\/|^[A-Za-z]:[\\\/]/.test(s || ""); }

// True when version a is clearly older than b (dotted numeric segments, e.g.
// yt-dlp's date-style "2026.07.04"). Pure; exported for tests.
function isOlderVersion(a, b) {
  var pa = String(a || "").split("."), pb = String(b || "").split(".");
  for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
    var x = parseInt(pa[i] || "0", 10), y = parseInt(pb[i] || "0", 10);
    if (isNaN(x) || isNaN(y)) return false;
    if (x !== y) return x < y;
  }
  return false;
}

// Append an "outdated yt-dlp" note when the host's cached dependency check
// knows a newer version exists — stale yt-dlp is the usual cause of
// persistent YouTube failures and otherwise reads as an app bug. Cache-only;
// never hits the network.
async function withOutdatedHint(api, message) {
  try {
    var dep = await api.system.getDependency("yt-dlp");
    if (dep && dep.installed && dep.latest && isOlderVersion(dep.version, dep.latest)) {
      return message + " Installed yt-dlp " + dep.version + " is outdated (latest " + dep.latest + ") — update it in Extensions → Tools.";
    }
  } catch (e) { console.error("[ytdlp] outdated-hint lookup failed:", e); }
  return message;
}

// YouTube sometimes rate-gates a device ("Sign in to confirm you're not a
// bot"): every extraction fails for a while, playback silently falls back
// (e.g. to a local audio copy of the song) and searches return nothing — with
// no clue why. Surface it ONCE per session as a notification.
//
// Call it only where the request has really failed. The check is often a single
// refusal that the next request doesn't get, so a caller with something left to
// try (enumerateFormats: a retry, then the single muxed stream) must not
// announce an outage, and neither must background work the user never asked for
// (storyboards).
var botGateNotified = false;
function isBotGate(stderr) { return /sign in to confirm/i.test(stderr || ""); }
function noteBotGate(api, stderr) {
  if (botGateNotified || !isBotGate(stderr)) return;
  botGateNotified = true;
  api.log("warn", "YouTube bot gate detected — extractions will fail until it lifts", "ytdlp");
  api.ui.showNotification("YouTube is temporarily rate-limiting this device (sign-in / bot check). YouTube playback, search and downloads may fail for a while."
    + (signInRefused ? " It refused your YouTube sign-in too — sign in again under Settings → yt-dlp."
      : hostCanSignIn(api) && !signedIn ? " Signing in to YouTube under Settings → yt-dlp can get past it." : ""));
}

// ---------------------------------------------------------------------------
// YouTube sign-in (optional)
// ---------------------------------------------------------------------------
// A signed-in request gets past the bot check. The host owns the sign-in window
// and the session (`api.system.siteSignIn`) and runs yt-dlp with it when asked
// (`exec`'s `signIn`); this plugin never sees the cookies. Used only after
// YouTube refused an anonymous request, because every signed-in one is traffic
// on the user's account. The host accepts nothing but read-only arguments for
// such a run, so a download signs in for the lookup alone (execDownload).
// Searches don't use it: the bot check doesn't refuse them.
var SIGN_IN_SITE = "youtube.com";
// After a refusal that signing in got past, go straight to the signed-in
// request for this long: trying anonymously first costs ~5s a song. Not extended
// by those requests, so the anonymous way is tried again when it runs out.
var SIGNED_IN_FIRST_MS = 10 * 60 * 1000;
var signedIn = false, signingIn = false, signInRefused = false, signedInFirstUntil = 0;

function hostCanSignIn(api) {
  return !!(api.system.siteSignIn && typeof api.system.siteSignIn.open === "function");
}

// Pure: whether the host would run this link signed in. Exported for tests.
function isSignInUrl(url) {
  return /^https:\/\/([a-z0-9-]+\.)*(youtube\.com|youtu\.be)\//i.test(url || "");
}

async function loadSignInStatus(api) {
  if (!hostCanSignIn(api)) return;
  try { signedIn = await api.system.siteSignIn.status(SIGN_IN_SITE); }
  catch (e) { signedIn = false; api.log("warn", "Couldn't read the YouTube sign-in: " + errText(e), "ytdlp"); }
}

// The signed-in run, or null when the host wouldn't start it (signed out or
// not allowed meanwhile). A cancel still throws.
async function execSignedIn(api, trace, label, args) {
  var res;
  try { res = await execLogged(api, trace, label + " (signed in)", args, { cwd: null, signIn: SIGN_IN_SITE }); }
  catch (e) {
    if (errText(e).trim() === "Cancelled") throw e;
    await loadSignInStatus(api);
    renderSettings(api);
    return null;
  }
  var refused = res.exitCode !== 0 && isBotGate(res.stderr);
  if (refused) signedInFirstUntil = 0;
  if (refused !== signInRefused) { signInRefused = refused; renderSettings(api); }
  return res;
}

// The other outcome of a bot check: the format list was refused (retry
// included) but the single muxed stream came through, on YouTube 360p. The video
// plays, so say what the user got instead of announcing an outage. Once per
// session, like the warning above.
var reducedQualityNotified = false;
function noteReducedQuality(api, trace, playable) {
  if (reducedQualityNotified || !trace || !trace.formatsGated) return;
  if (!playable || !playable.url || !playable.height) return;
  if (maxVideoHeight && playable.height >= maxVideoHeight) return; // as good as the user asked for
  reducedQualityNotified = true;
  api.ui.showNotification("YouTube only gave us " + Math.round(playable.height) + "p this time. Play the video again later for better quality.");
}

// ---------------------------------------------------------------------------
// Diagnostics — re-run extraction in verbose simulate mode to surface WHY a
// download/stream failed (PO-token/SABR/403). Best-effort; never throws.
//
// This is a SECOND full extraction, so who waits for it differs by caller. A
// download is one deliberate action with a user watching a modal: it awaits,
// because the answer is the point. Playback is automatic and repeats per track:
// it goes through maybeDeepDiagnostics below, which neither waits nor repeats.
// ---------------------------------------------------------------------------
async function logExtractionDiagnostics(api, url, trace) {
  try {
    var diag = await execLogged(api, trace, "diagnostics probe", ["-v", "--simulate", "-f", "bestaudio", url], { cwd: null });
    var out = ((diag.stderr || "") + "\n" + (diag.stdout || "")).trim();
    var keep = [], lines = out.split("\n");
    for (var i = 0; i < lines.length; i++) {
      if (/po.?token|sabr|gvs|skipped|missing a URL|forcing|403|forbidden|player_client|experiment/i.test(lines[i])) {
        keep.push(lines[i].trim());
      }
    }
    var summary = keep.length ? keep.join("\n") : out;
    if (summary) logLine(api, trace, "warn", "yt-dlp diagnostics:\n" + summary);
  } catch (e) {
    logLine(api, trace, "warn", "yt-dlp diagnostics probe failed: " + errText(e));
  }
}

// Which stream failures a deep probe can actually explain. A bot gate, a removed
// or private video and a login wall already say exactly what they are, and
// re-running the extraction verbosely would add a request to a source that is
// already refusing us to learn nothing. The ambiguous ones — a 403, a missing
// format, or an exit 0 that produced no URL — are precisely where a PO-token /
// SABR gate hides, and they are what this probe exists to name.
// Pure; exported for tests.
function warrantsDeepDiagnostics(stderr) {
  var s = stderr || "";
  if (/sign in to confirm|account authentication is required|--cookies/i.test(s)) return false;
  if (/video unavailable|private video|has been removed|geo.?restricted|available in your country/i.test(s)) return false;
  return true;
}

// Deep diagnostics for a FAILED playback resolve. Two deliberate restraints,
// because unlike a download this runs by itself and once per track:
//
//  - Not awaited. The host has already given up on us and moved to the next
//    resolver in its chain; blocking that fallback for seconds to produce a log
//    line nobody is waiting on would turn a diagnostic into a stall.
//  - Once per session. A bot gate or an offline network fails every track, and
//    a probe per failure would mean dozens of extra extractions aimed at a
//    source that is already rate-limiting us — making the problem worse while
//    logging the same paragraph each time. The first one has the answer.
//
// Settings → Debug's on-demand report is the way to get a fresh one after this.
var deepDiagnosticsRun = false;
function maybeDeepDiagnostics(api, url, stderr, trace) {
  if (deepDiagnosticsRun || !warrantsDeepDiagnostics(stderr)) return;
  deepDiagnosticsRun = true;
  // Not awaited, so these lines land AFTER the resolve's own "done:" line. They
  // still carry its id, which is the point — they explain the failure it has
  // just reported.
  logLine(api, trace, "info", "probing why the stream failed (once per session) — " + url);
  logExtractionDiagnostics(api, url, trace).catch(function (e) {
    logLine(api, trace, "warn", "stream diagnostics probe failed: " + errText(e));
  });
}

// ---------------------------------------------------------------------------
// Trace logging — what was tried, with what, and what came back
// ---------------------------------------------------------------------------
// One playback resolve is several yt-dlp invocations deep (search → enumerate
// formats → mint a direct URL → HLS master → audio fallback), and two of them
// are routinely in flight at once: the host preloads the NEXT track while the
// current one is still playing. Flat lines from two resolves interleave into
// something nobody can read afterwards, so every line a resolve emits carries a
// short id and a step number. The id is a counter rather than a random token so
// a test can assert on it, and so a user reading the log can see the order the
// resolves actually started in.
//
// Every helper here is null-safe on `trace`: the resolvers own the traces, and
// the primitives underneath them are also called from paths that have none.
var traceSeq = 0;

// The "Recent" tab: the last RECENT_MAX traces kept whole — the request, every
// step, the yt-dlp commands and the outcome — so a user can see what happened
// to a track without digging through the app log. Memory only (a resolve names
// what the user played); cleared on deactivate. Oldest first.
var RECENT_MAX = 25;
var RECENT_LINES_MAX = 400;
var recentTraces = [];
var recentOpen = false;          // the Recent tab is showing
var recentShowCommands = false;  // include the yt-dlp command lines
var recentRenderTimer = null;

function errText(e) { return e && e.message ? e.message : String(e); }

// Pure: a duration a human reads at a glance. Sub-second work is the
// interesting kind here (a cache hit vs. a real extraction), so it keeps
// millisecond resolution instead of rounding everything to "0.0s".
function fmtMs(ms) {
  if (typeof ms !== "number" || !isFinite(ms)) return "?";
  return ms < 1000 ? Math.round(ms) + "ms" : (ms / 1000).toFixed(1) + "s";
}

// Pure: the only thing the host ever tells us about how it will play what we
// return. The host plays everything through mpv (its browser engine is gone);
// `externalAudio` is set exactly when mpv is about to play this as VIDEO and can
// merge a video-only stream with a separate audio-only one, so that one flag
// decides whether we may hand back a candidate menu or have to find a single
// self-contained stream. Unset means an audio play (or a host that can't merge):
// one stream. It is also the answer to "why did I only get 360p": YouTube's sole
// muxed format is itag 18 at 360p, so a single-stream VIDEO resolve is capped
// there no matter how good the source is. Exported for tests.
function engineLabel(externalAudio) {
  return externalAudio
    ? "mpv/split (merges separate video+audio streams)"
    : "mpv/single (one self-contained stream)";
}

// Pure: a resolve's decision inputs on one line. All of it is context the
// resolve had no choice about, so a log without it can't explain the outcome —
// the same track resolves to a different stream depending on the engine, the
// playback mode and the resolution cap, and none of those are visible in the
// argv we log below. Exported for tests.
function describeContext(ctx) {
  ctx = ctx || {};
  var parts = [];
  // Omitted entirely when the caller had no such hint to report — a download
  // resolve involves no playback engine, and printing one there would be an
  // invented fact rather than a missing one.
  if (ctx.externalAudio != null) parts.push("engine=" + engineLabel(ctx.externalAudio));
  if (ctx.mode) parts.push("playback=" + ctx.mode);
  if (ctx.preferVideo != null) parts.push("preferVideo=" + (ctx.preferVideo ? "yes" : "no"));
  // `fresh` means the host is retrying because what we last handed it would not
  // play, which is why the resolve below deliberately ignores its own cache.
  if (ctx.fresh) parts.push("fresh=yes (host retrying a refused stream)");
  parts.push("cap=" + (ctx.maxHeight > 0 ? ctx.maxHeight + "p" : "none"));
  parts.push("yt-dlp=" + (ctx.ytDlp || "missing"));
  parts.push("ffmpeg=" + (ctx.ffmpeg || "missing"));
  return parts.join(" · ");
}

// The context of the CURRENT module state, for a trace header. Impure by
// design — describeContext above is the pure half the tests drive.
function currentContext(extra) {
  var ctx = { mode: playbackMode, maxHeight: maxVideoHeight, ytDlp: ytDlpVersion, ffmpeg: ffmpegVersion };
  if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) ctx[k] = extra[k];
  return ctx;
}

// `isCommand` marks the exec plumbing (the argv, the exit line) so the Recent
// tab can fold it away by default; the app log gets every line regardless.
function traceLog(trace, level, msg, isCommand) {
  if (!trace || !trace.api) return;
  if (trace.lines && trace.lines.length < RECENT_LINES_MAX) {
    trace.lines.push({ at: Date.now(), level: level, msg: msg, command: !!isCommand });
    noteRecentChanged(trace.api);
  }
  trace.api.log(level, "[" + trace.id + "] " + msg, "ytdlp");
}

// A line that belongs to a trace when there is one and stands alone when there
// isn't. The primitives below are also reachable from paths that own no trace,
// and a line that vanished on those paths would be a worse bug than an
// unattributed one.
function logLine(api, trace, level, msg, isCommand) {
  if (trace && trace.api) traceLog(trace, level, msg, isCommand);
  else if (api) api.log(level, msg, "ytdlp");
}

// Redraw the Recent tab as traces log their steps — only while it is showing,
// and at most a few times a second (a resolve logs a burst of lines).
function noteRecentChanged(api) {
  if (!recentOpen || !api || recentRenderTimer) return;
  recentRenderTimer = setTimeout(function () {
    recentRenderTimer = null;
    if (recentOpen) renderSearchView(api);
  }, 300);
}

// Open a trace: one header line naming what is being resolved, one context line.
// `signal` (optional): the host's resolve signal (opts.signal on
// onStreamResolve / onResolveStreamByUri). Every exec of this trace honours it —
// see execLogged.
function startTrace(api, kind, subject, ctx, signal) {
  traceSeq++;
  var trace = {
    api: api, id: "r" + traceSeq, n: 0, startedAt: Date.now(), signal: signal || null,
    kind: kind, subject: subject, lines: [], result: null, cancelled: false
  };
  recentTraces.push(trace);
  if (recentTraces.length > RECENT_MAX) recentTraces.splice(0, recentTraces.length - RECENT_MAX);
  traceLog(trace, "info", kind + " — " + subject);
  traceLog(trace, "info", "  " + describeContext(ctx));
  noteRecentChanged(api);
  return trace;
}

// Begin a step; returns the settle function. Only the SETTLE is logged (with
// its duration) — the exec wrapper below already announces the work as it
// starts, and logging both ends of every step would double the line count for
// nothing.
function traceStep(trace, name) {
  if (!trace) return function () {};
  trace.n++;
  var n = trace.n, t0 = Date.now();
  return function (outcome, level) {
    traceLog(trace, level || "info", n + ". " + name + " → " + outcome + " (" + fmtMs(Date.now() - t0) + ")");
  };
}

function traceDone(trace, outcome, level) {
  if (!trace) return;
  trace.result = { outcome: outcome, level: level || "info", at: Date.now() };
  traceLog(trace, level || "info", "done: " + outcome + " (total " + fmtMs(Date.now() - trace.startedAt) + ")");
  noteRecentChanged(trace.api);
}

// A resolve the host stopped waiting for (its timeout, or the play moved on)
// ends in a "Cancelled" throw. That is the host's decision, not a failure, so
// it is recorded as such rather than as "threw — Cancelled".
function traceCancelledOrThrew(trace, what, e) {
  if (errText(e).trim() === "Cancelled") {
    trace.cancelled = true;
    traceDone(trace, "cancelled — the app stopped waiting for this " + what, "info");
    return true;
  }
  traceDone(trace, what + " threw — " + errText(e), "error");
  return false;
}

// The first ERROR: line of a stderr blob, else its first non-empty line —
// enough to tell a bot gate from a missing format without pasting a whole
// verbose dump into the log. Pure; exported for tests.
function stderrGist(stderr, max) {
  var lines = String(stderr || "").split("\n"), first = "";
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (!l) continue;
    if (!first) first = l;
    if (/^ERROR:/i.test(l)) { first = l; break; }
  }
  max = max || 200;
  return first.length > max ? first.slice(0, max) + "…" : first;
}

// Run yt-dlp, logging the invocation AND its outcome. Every call site already
// logged its argv; the missing half was whether it worked, how long it ran, and
// why not — "yt-dlp is slow" and "yt-dlp failed instantly" are different
// problems and the old log could not tell them apart. Rethrows exec failures
// verbatim, because callers discriminate on the message (the host's "Cancelled").
//
// `opts` is passed to the host VERBATIM, including when it is undefined: an
// absent `cwd` means the app data dir while `{ cwd: null }` means none, so
// defaulting one to the other here would quietly change where a child runs.
//
// A trace carrying the host's resolve `signal` (see traceSignal) makes the run
// cancellable: when the host stops waiting — its per-resolver timeout, or the
// play was superseded — the process is killed through exec's `onStart` handle,
// and any later step of the same resolve is refused before it spawns. Without
// this a yt-dlp search on a bad network ran on for minutes (once ~42) after
// the host had moved on. Older hosts send no signal; nothing changes there.
async function execLogged(api, trace, label, args, opts) {
  var t0 = Date.now();
  var signal = trace && trace.signal;
  if (signal && signal.aborted) {
    traceLog(trace, "info", label + " skipped — the host stopped waiting for this resolve");
    throw new Error("Cancelled");
  }
  var onAbort = null;
  if (signal) {
    var withStart = {};
    if (opts) for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) withStart[k] = opts[k];
    withStart.onStart = function (handle) {
      onAbort = function () {
        traceLog(trace, "info", "host stopped waiting — killing " + label);
        Promise.resolve(handle.cancel()).catch(function (e) {
          api.log("warn", "Failed to cancel " + label + ": " + errText(e), "ytdlp");
        });
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort);
    };
    opts = withStart;
  }
  logLine(api, trace, "info", "run " + label + ": " + formatCmd("yt-dlp", args), true);
  var res;
  try {
    res = await api.system.exec("yt-dlp", args, opts);
  } catch (e) {
    var msg = errText(e);
    // A cancel is the user's own doing, not a fault — the host kills the
    // process group when they dismiss a download. Logging it as a failure
    // sends whoever reads this log hunting for a broken install.
    var cancelled = msg.trim() === "Cancelled";
    traceLog(trace, cancelled ? "info" : "warn",
      label + (cancelled ? " cancelled" : " could not be run") + " after " + fmtMs(Date.now() - t0) + (cancelled ? "" : " — " + msg));
    throw e;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
  var outcome = "exit " + res.exitCode + " in " + fmtMs(Date.now() - t0);
  if (res.exitCode !== 0) {
    var gist = stderrGist(res.stderr);
    // A failed exit is news, not plumbing — it stays visible in the Recent tab.
    traceLog(trace, "warn", label + ": " + outcome + (gist ? " — " + gist : ""));
  } else {
    traceLog(trace, "info", label + ": " + outcome, true);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Format reporting
// ---------------------------------------------------------------------------
// Which streams a source actually offers is the single most useful fact when a
// playback or download result is disappointing, and until now none of it was
// written anywhere: the log said "42 candidates" and left the reader to guess
// whether the 4K stream was absent, filtered by the resolution cap, or present
// but unusable by the engine in play. Both summaries below are derived from
// data an extraction ALREADY returned — neither spawns a process of its own.

// Rows past this are counted, not printed: some extractors publish 60+ formats
// and a full table per track would bury everything else in the log.
var FORMAT_ROWS_MAX = 30;

function padCol(s, n) {
  s = s == null ? "" : String(s);
  while (s.length < n) s += " ";
  return s;
}

function fmtSize(bytes) {
  if (typeof bytes !== "number" || !isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(1) + " GB";
  if (bytes >= 1024 * 1024) return Math.round(bytes / 1024 / 1024) + " MB";
  return Math.round(bytes / 1024) + " KB";
}

function formatKind(f) {
  var hasV = f && f.vcodec && f.vcodec !== "none";
  var hasA = f && f.acodec && f.acodec !== "none";
  return hasV && hasA ? "muxed" : hasV ? "video" : hasA ? "audio" : "other";
}

// Pure: yt-dlp's `formats` array as a readable table. `maxHeight` (0 = no cap)
// is reported rather than applied — a format the user's own setting hid is the
// most confusing kind of absence, so the table names it explicitly instead of
// silently omitting it. Exported for tests.
function summarizeFormats(formats, maxHeight) {
  formats = formats || [];
  var counts = { video: 0, audio: 0, muxed: 0, other: 0 };
  var rows = [], hidden = [];
  for (var i = 0; i < formats.length; i++) {
    var f = formats[i] || {};
    var kind = formatKind(f);
    counts[kind]++;
    // "other" is storyboards, images and mhtml — never playable, always
    // numerous, and they are what makes a raw format list unreadable.
    if (kind === "other") continue;
    if (kind !== "audio" && maxHeight > 0 && f.height && f.height > maxHeight) hidden.push(f.height + "p");
    var res = kind === "audio" ? "" : (f.width || "?") + "x" + (f.height || "?") + (f.fps ? "@" + Math.round(f.fps) : "");
    var codecs = kind === "audio"
      ? (f.acodec || "?")
      : (f.vcodec || "?") + (kind === "muxed" ? " + " + f.acodec : "");
    var rate = typeof f.tbr === "number" ? Math.round(f.tbr) + "k"
      : typeof f.abr === "number" ? Math.round(f.abr) + "k" : "";
    var row = "  " + padCol(kind, 6) + padCol(f.format_id, 8) + padCol(f.ext, 6) +
      padCol(res, 15) + padCol(codecs, 26) + padCol(rate, 8) +
      padCol(fmtSize(typeof f.filesize === "number" ? f.filesize : f.filesize_approx), 9) +
      (f.format_note || "");
    rows.push(row.replace(/\s+$/, ""));
  }
  var head = formats.length + " format(s): " + counts.video + " video-only · " +
    counts.audio + " audio-only · " + counts.muxed + " muxed · " + counts.other + " other";
  var out = [head].concat(rows.slice(0, FORMAT_ROWS_MAX));
  if (rows.length > FORMAT_ROWS_MAX) out.push("  (+" + (rows.length - FORMAT_ROWS_MAX) + " more)");
  if (hidden.length) out.push("  cap " + maxHeight + "p hides " + hidden.length + " video format(s): " + hidden.join(", "));
  return out.join("\n");
}

// Pure: describe one StreamCandidate compactly (the menu rows the host chooses
// from). Exported for tests.
function describeCandidate(c) {
  if (!c) return "none";
  var bits = [c.kind];
  if (c.height) bits.push(c.height + "p");
  if (c.container) bits.push(c.container);
  var codec = c.kind === "audio" ? c.acodec : c.vcodec;
  if (codec) bits.push(codec);
  if (typeof c.tbr === "number") bits.push(Math.round(c.tbr) + "k");
  return bits.join(" ");
}

// Pure: the candidate MENU we hand the host, summarized by kind with the best of
// each. This is the list the host's selectStream picks from, so it — not the raw
// format table — is what explains the stream that actually played. Exported for
// tests.
function summarizeCandidates(candidates) {
  candidates = candidates || [];
  if (!candidates.length) return "0 candidates";
  var groups = { video: [], audio: [], muxed: [] };
  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i];
    if (groups[c.kind]) groups[c.kind].push(c);
  }
  function best(list) {
    var top = null;
    for (var j = 0; j < list.length; j++) {
      var c = list[j];
      if (!top) { top = c; continue; }
      var a = (c.height || 0), b = (top.height || 0);
      if (a > b || (a === b && (c.tbr || 0) > (top.tbr || 0))) top = c;
    }
    return top;
  }
  var parts = [];
  var order = ["video", "audio", "muxed"];
  for (var k = 0; k < order.length; k++) {
    var list = groups[order[k]];
    if (list.length) parts.push(order[k] + " " + list.length + " (best " + describeCandidate(best(list)) + ")");
  }
  return candidates.length + " candidate(s): " + parts.join(" · ");
}

// A tagged `--print` line so a direct-URL extraction can also name the format
// yt-dlp actually chose — free, since it rides the extraction we already run.
// The tag is what keeps it unambiguous: parseDirectOutput scans the same stdout
// for the URL and the header JSON, and a bare tab-separated line would be one
// more thing for it to guess about.
var CHOSEN_FMT_TAG = "ytdlp-fmt";
// `available_at` rides last so a line from an older yt-dlp (no such field)
// still parses every column before it.
var CHOSEN_FMT_PRINT = CHOSEN_FMT_TAG +
  "\t%(format_id)s\t%(ext)s\t%(vcodec)s\t%(acodec)s\t%(height)s\t%(tbr)s\t%(protocol)s\t%(format)s\t%(available_at)s";

// YouTube releases some clients' stream URLs only after the pre-roll ad the
// client is expected to sit through ("Detected a 6s ad for tv_samsung"):
// before `available_at` (epoch seconds, set per format by yt-dlp) the CDN
// answers 403. yt-dlp honours it for its own downloads ("Sleeping 5.00 seconds
// as required by the site") — but a URL we print is fetched by mpv ~100ms
// later, so every stream failed with mpv's "loading failed (-13)", and each
// host retry minted a new URL with a new wait and failed the same way. So we
// wait it out before handing the URL over. Measured on 2026-10-18: URLs
// printed ~2.5–3s before their `available_at`, 403 until about then.
var STREAM_RELEASE_MARGIN_MS = 250;
// A wait longer than this is not an ad gate we understand — hand the URL over
// and let the host's retry path deal with it rather than hold playback hostage.
var STREAM_RELEASE_MAX_WAIT_MS = 15000;

// Pure: how long to wait before a stream with this `available_at` (epoch
// seconds, or anything non-numeric for "none") can be fetched. Exported for tests.
function streamReleaseWaitMs(availableAt, nowMs) {
  var at = typeof availableAt === "string" ? parseFloat(availableAt) : availableAt;
  if (typeof at !== "number" || !isFinite(at) || at <= 0) return 0;
  var ms = at * 1000 + STREAM_RELEASE_MARGIN_MS - nowMs;
  if (ms <= 0) return 0;
  return Math.min(ms, STREAM_RELEASE_MAX_WAIT_MS);
}

// Pure: the latest `available_at` across a format list (one extraction, so in
// practice they share one), or null. Exported for tests.
function latestAvailableAt(formats) {
  var max = null;
  for (var i = 0; formats && i < formats.length; i++) {
    var at = formats[i] && formats[i].available_at;
    if (typeof at === "number" && isFinite(at) && (max === null || at > max)) max = at;
  }
  return max;
}

// Pure: the latest `available_at` among just the formats offered as
// `candidates` (matched by URL). One extraction can merge several player
// clients, and an ungated client's streams shouldn't wait on a gated one's.
// Exported for tests.
function offeredAvailableAt(formats, candidates) {
  var offered = {};
  for (var i = 0; candidates && i < candidates.length; i++) offered[candidates[i].url] = true;
  return latestAvailableAt((formats || []).filter(function (f) { return f && offered[f.url]; }));
}

// Sleep, ending early when `signal` aborts. Resolves true when it was aborted.
function abortableDelay(ms, signal) {
  if (signal && signal.aborted) return Promise.resolve(true);
  return new Promise(function (resolve) {
    var onAbort = null;
    var timer = setTimeout(function () {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    if (signal) {
      onAbort = function () {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(true);
      };
      signal.addEventListener("abort", onAbort);
    }
  });
}

// Honours the trace's resolve signal like execLogged does: once the host has
// stopped waiting, the wait ends at once and throws "Cancelled", rather than
// sleeping on to hand a URL to nobody.
async function waitForStreamRelease(availableAt, trace) {
  var ms = streamReleaseWaitMs(availableAt, Date.now());
  if (!ms) return;
  var signal = trace && trace.signal;
  if (signal && signal.aborted) {
    traceLog(trace, "info", "release wait skipped — the host stopped waiting for this resolve");
    throw new Error("Cancelled");
  }
  var settle = traceStep(trace, "wait for YouTube to release the stream");
  var cancelled = await abortableDelay(ms, signal);
  if (cancelled) {
    settle("cancelled — the host stopped waiting for this resolve", "info");
    throw new Error("Cancelled");
  }
  settle("waited " + (ms / 1000).toFixed(1) + "s (available_at " + availableAt + ")");
}

// Pure: parse that line back out of a direct-URL extraction's stdout, or null
// when yt-dlp printed none (an older build, or an extraction that failed before
// format selection). Exported for tests.
function parseChosenFormat(stdout) {
  var lines = String(stdout || "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (l.indexOf(CHOSEN_FMT_TAG + "\t") !== 0) continue;
    var c = l.split("\t");
    var num = function (v) { var n = parseFloat(v); return isFinite(n) ? n : null; };
    var str = function (v) { return v && v !== "NA" ? v : null; };
    return {
      id: str(c[1]), ext: str(c[2]), vcodec: str(c[3]), acodec: str(c[4]),
      height: num(c[5]), tbr: num(c[6]), protocol: str(c[7]), format: str(c[8]),
      availableAt: num(c[9])
    };
  }
  return null;
}

// Pure: that chosen format as one readable line. Exported for tests.
function describeChosenFormat(f) {
  if (!f) return "format not reported by yt-dlp";
  var bits = [];
  if (f.id) bits.push("id " + f.id);
  if (f.height) bits.push(Math.round(f.height) + "p");
  if (f.ext) bits.push(f.ext);
  // yt-dlp says "none" for the absent half of a split stream; printing
  // "v:none" reads as a codec rather than as "this is audio only".
  if (f.vcodec && f.vcodec !== "none") bits.push("v:" + f.vcodec);
  if (f.acodec && f.acodec !== "none") bits.push("a:" + f.acodec);
  if (f.tbr) bits.push(Math.round(f.tbr) + "k");
  if (f.protocol) bits.push(f.protocol);
  if (!bits.length) return "format not reported by yt-dlp";
  return bits.join(" · ") + (f.format ? "  [" + f.format + "]" : "");
}

// yt-dlp codec ids → the names people know. Unknown ids keep their family
// prefix ("hev1.1.6.L93" → "hev1") rather than the whole profile string.
var CODEC_NAMES = [
  [/^(avc1|h264)/i, "H.264"], [/^(hev1|hvc1|h265|hevc)/i, "H.265"],
  [/^vp0?9/i, "VP9"], [/^av01/i, "AV1"],
  [/^(mp4a|aac)/i, "AAC"], [/^opus/i, "Opus"], [/^vorbis/i, "Vorbis"],
  [/^mp3/i, "MP3"], [/^flac/i, "FLAC"]
];
function codecName(c) {
  if (!c || c === "none") return null;
  for (var i = 0; i < CODEC_NAMES.length; i++) if (CODEC_NAMES[i][0].test(c)) return CODEC_NAMES[i][1];
  return c.split(".")[0];
}

// Pure: what a download actually fetched, as the one line the host's download
// modal shows under "Quality" — e.g. "480p · H.264 + AAC · 714 kbps". This is
// the answer to "did I get the 1080p I picked?": a quality option is a CAP, and
// the selector's fallback chain can land well below it, so when it did, the line
// says the source had nothing better rather than leaving the label's claim
// standing. `opts`: { video, maxHeight, audioFormat } as passed to
// buildDownloadArgs. Null when yt-dlp reported no format. Exported for tests.
function describeDownloadQuality(f, opts) {
  if (!f) return null;
  opts = opts || {};
  var v = codecName(f.vcodec), a = codecName(f.acodec);
  var kbps = f.tbr ? Math.round(f.tbr) + " kbps" : null;
  if (opts.video) {
    var bits = [];
    if (f.height) bits.push(Math.round(f.height) + "p");
    var codecs = [v, a].filter(Boolean).join(" + ");
    if (codecs) bits.push(codecs);
    if (kbps) bits.push(kbps);
    if (!bits.length) return null;
    var line = bits.join(" · ");
    // The selector's first tiers rank H.264 only, so "best this source offers"
    // is only true of H.264 when that is what won — say so.
    if (opts.maxHeight > 0 && f.height && f.height < opts.maxHeight) {
      line += " — the best " + (v === "H.264" ? "H.264 " : "") + "this source offers up to " + opts.maxHeight + "p";
    }
    return line;
  }
  var src = [a, kbps].filter(Boolean).join(" · ");
  if (!src) return null;
  // A re-encode's bitrate is the encoder's, not the source's: name the source.
  return opts.audioFormat ? opts.audioFormat.toUpperCase() + " re-encoded from " + src : src;
}

// ---------------------------------------------------------------------------
// Caches — resolved stream URLs and search results
// ---------------------------------------------------------------------------
// These exist to cut yt-dlp INVOCATIONS, not just milliseconds. Every extraction
// is an API request to the source, and YouTube rate-gates a device that makes
// too many of them ("Sign in to confirm you're not a bot"), after which nothing
// resolves until it lifts. So a hit is worth more than the seconds it saves.
//
// Measured: yt-dlp costs ~360ms to boot before doing any work; a search is
// ~1.5s and a resolve ~1.8s, so playing a track found by metadata is ~3.2s
// across two processes. Forcing a single `player_client` was tried and is NOT a
// win — yt-dlp already picks the fastest (android_vr) and only tries one.
//
// Deliberately in MEMORY rather than plugin storage. A signed media URL is bound
// to the IP that minted it (`ip=` is in the query string), so one persisted
// across a restart could be handed to a different network and 403 — and the
// plugin is never told about a playback failure, so it could not self-correct.
// A restart is a free and honest invalidation point.

var CACHE_MAX_ENTRIES = 200;

// Pure: the live value for `key`, or null when absent or aged out. Expired
// entries are dropped on read; there is no sweeper, because an entry nobody
// looks up costs nothing but a little memory the cap already bounds.
// Exported for tests.
function cacheGet(store, key, now) {
  var e = store[key];
  if (!e) return null;
  if (now >= e.expiresAt) { delete store[key]; return null; }
  return e.value;
}

// Insert, then evict the SOONEST-TO-EXPIRE entries past `max` — not the oldest
// inserted. The entries worth keeping are the ones with the most life left,
// which is what a re-play or a repeated search is most likely to want.
// Exported for tests.
function cachePut(store, key, value, expiresAt, max) {
  store[key] = { value: value, expiresAt: expiresAt };
  var cap = max || CACHE_MAX_ENTRIES;
  var keys = Object.keys(store);
  if (keys.length <= cap) return;
  keys.sort(function (a, b) { return store[a].expiresAt - store[b].expiresAt; });
  for (var i = 0; i < keys.length - cap; i++) delete store[keys[i]];
}

// A signed URL carries its own deadline in the query string (`expire`, in unix
// seconds — YouTube's observed window is 6 hours). Trust it, but never serve one
// with less than this margin left: a track runs for minutes and the engine
// re-requests ranges as it plays and seeks, so a URL that dies mid-song is a
// worse outcome than one extra extraction.
var STREAM_URL_EXPIRY_MARGIN_MS = 15 * 60 * 1000;
// Hard ceiling regardless of what the URL claims, and the whole TTL for sources
// that publish no `expire` at all. Bounds how long a cached URL can outlive the
// network change that invalidated it.
var STREAM_URL_MAX_AGE_MS = 30 * 60 * 1000;

// Pure: when a resolved URL stops being safe to reuse, in epoch ms — or null if
// it is already too close to its own deadline to be worth caching.
// Exported for tests.
function streamUrlExpiry(url, now) {
  var ceiling = now + STREAM_URL_MAX_AGE_MS;
  var m = /[?&]expire=(\d+)/.exec(url || "");
  if (!m) return ceiling;
  var signed = parseInt(m[1], 10) * 1000 - STREAM_URL_EXPIRY_MARGIN_MS;
  if (!isFinite(signed)) return ceiling;
  if (signed <= now) return null;
  return signed < ceiling ? signed : ceiling;
}

// Search results move slowly, and a user re-runs the same query constantly —
// retyping, going back, reopening the view. Short enough that a new upload
// surfaces soon; long enough to cover a session's worth of navigation.
var SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;

var streamUrlCache = {};
var searchCache = {};

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
// Run a search (or resolve a pasted URL) and return candidates:
// [{ url, title, uploader, durationSecs, thumbnail }]. Returns [] on failure.
// View-boost reranked (the sidebar/interactive-search order).
async function runSearch(api, source, query, count) {
  return (await runSearchFull(api, source, query, count)).candidates;
}

// Raw variant: candidates in yt-dlp's own relevance order (NO view rerank), so a
// profile can score them off the true relevance position. Used by the resolve
// paths and the Tuning tab, which do their own ranking.
async function runSearchRaw(api, source, query, count, trace) {
  return (await runSearchFull(api, source, query, count, { rank: "none" }, trace)).candidates;
}

// Full variant: also returns `meta` — the fetched playlist's { title, count }
// for a pasted URL, null for plain searches and single videos. The sidebar
// Link tab uses it for its playlist header; every other caller goes through
// runSearch and ignores it.
async function runSearchFull(api, source, query, count, opts, trace) {
  var none = { candidates: [], meta: null };
  var q = (query || "").trim();
  if (!q) return none;
  var n = count || 25;
  var target;
  var isUrl = isHttpUrl(q);
  // `rank` is in the key because it changes the ORDER of what we return, and a
  // caller that ranks itself (the resolve paths, the Tuning tab) must not be
  // handed the view-boosted order from a sidebar search of the same words.
  // JSON rather than a joined string: no separator can collide with a query
  // that happens to contain it.
  var cacheKey = JSON.stringify([source, q, n, (opts && opts.rank) || "views"]);
  var cached = cacheGet(searchCache, cacheKey, Date.now());
  if (cached) {
    logLine(api, trace, "info", "search served from cache (" + cached.candidates.length + " result(s)): " + q);
    return cloneSearchResult(cached);
  }
  if (isUrl) {
    // Pasted URL (any of yt-dlp's sites — Bandcamp/Vimeo/etc. have no search
    // prefix, but a direct URL always works). A single video → one row; a
    // playlist / album / set → its entries (capped below). --no-playlist only
    // disambiguates a "video + &list=" watch URL toward the single video; it does
    // NOT stop a pure playlist URL from expanding.
    target = q;
  } else {
    var src = SOURCES[source] || SOURCES.youtube;
    if (!src.prefix) return none;
    target = src.prefix + n + ":" + q;
  }
  var args = [
    target,
    "--flat-playlist",
    "--no-playlist",
    "--no-warnings"
  ].concat(ENCODING_ARGS);
  // Bound a pasted playlist so a huge list can't flood the view/queue.
  if (isUrl) args.push("-I", "1:" + LINK_MAX);
  // Comma fields = first non-null. thumbnail + view_count are best-effort
  // (view_count is "NA" on sources/entries that don't report it — SoundCloud
  // flat search, most non-YouTube sites). URL fetches also carry the playlist's
  // title/count (NA for a single video) so the Link tab can name what it fetched
  // and show how much the -I cap hid. Keep view_count BEFORE the playlist fields
  // so its column index is stable whether or not they're appended.
  var printFields = "%(url,webpage_url)s\t%(duration)s\t%(uploader,channel,uploader_id)s\t%(title)s\t%(thumbnail)s\t%(view_count)s";
  if (isUrl) printFields += "\t%(playlist_title)s\t%(playlist_count)s";
  args.push("--print", printFields);
  var res;
  try {
    res = await execLogged(api, trace, "search", args, undefined);
  } catch (e) {
    logLine(api, trace, "warn", "yt-dlp search exec failed: " + errText(e));
    return none;
  }
  if (res.exitCode !== 0 || !res.stdout) {
    logLine(api, trace, "warn", "yt-dlp search returned no results (exit " + res.exitCode + ")" +
      (res.stderr ? ": " + res.stderr.trim() : ""));
    noteBotGate(api, res.stderr);
    return none;
  }
  var parsed = parseSearchOutput(res.stdout, isUrl);
  var candidates = dropSoundcloudPreviews(parsed.candidates, source, isUrl, api);
  // Promote high-view results for real searches (official music videos usually
  // dwarf covers/lyric re-uploads in views). A pasted URL / playlist keeps its
  // source order untouched, and callers that rank themselves (resolve paths,
  // Tuning tab) pass rank: "none" to get the raw relevance order.
  if (!isUrl && !(opts && opts.rank === "none")) candidates = rerankByViews(candidates, api);
  var result = { candidates: candidates, meta: parsed.meta };
  // Only cache a NON-EMPTY result. Every failure above returns `none`, and a bot
  // gate makes every search empty — caching that would pin the outage in place
  // for the whole TTL and make a retry pointless, which is exactly when a user
  // retries most.
  if (candidates.length) cachePut(searchCache, cacheKey, result, Date.now() + SEARCH_CACHE_TTL_MS, CACHE_MAX_ENTRIES);
  return cloneSearchResult(result);
}

// Hand every caller its OWN candidate objects. `rankByProfile` stamps
// `_profileScore` onto each one and the sidebar keeps results in view state, so
// sharing the cached objects would let one caller's ranking show up in another's
// list — and let the view mutate what the cache hands out next.
// Pure; exported for tests.
function cloneSearchResult(result) {
  return {
    candidates: (result.candidates || []).map(function (c) { return Object.assign({}, c); }),
    meta: result.meta,
  };
}

// Parse `--print` output lines into candidates, plus the playlist meta when
// the extra URL-fetch fields were requested (every entry line repeats them;
// the first line with a non-NA value wins). Pure — exported for tests.
function parseSearchOutput(stdout, withPlaylistFields) {
  var lines = (stdout || "").split("\n"), out = [], meta = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (!line || !line.trim()) continue;
    var cols = line.split("\t");
    var url = cols[0];
    if (!isHttpUrl(url)) continue;
    var durRaw = cols[1];
    var dur = durRaw && durRaw !== "NA" ? parseInt(durRaw, 10) : NaN;
    var uploader = cols[2] && cols[2] !== "NA" ? decodeHtmlEntities(cols[2]) : "";
    var title = cols[3] && cols[3] !== "NA" ? decodeHtmlEntities(cols[3]) : null;
    var thumb = cols[4] && cols[4] !== "NA" && isHttpUrl(cols[4]) ? cols[4] : null;
    var viewsRaw = cols[5];
    var views = viewsRaw && viewsRaw !== "NA" ? parseInt(viewsRaw, 10) : NaN;
    out.push({
      url: url, title: title, uploader: uploader,
      durationSecs: isNaN(dur) ? null : dur,
      thumbnail: thumb, views: isNaN(views) ? null : views
    });
    if (withPlaylistFields && !meta) {
      var pTitle = cols[6] && cols[6] !== "NA" ? decodeHtmlEntities(cols[6]) : null;
      var pCount = cols[7] && cols[7] !== "NA" ? parseInt(cols[7], 10) : NaN;
      if (pTitle || !isNaN(pCount)) meta = { title: pTitle, count: isNaN(pCount) ? null : pCount };
    }
  }
  return { candidates: out, meta: meta };
}

// Re-rank search candidates so popular results (usually the official music
// video) surface, WITHOUT throwing away yt-dlp's relevance ordering. Each
// candidate keeps its relevance position `rel` (0 = top); we add a boost that
// grows with log10(views), so an order-of-magnitude more views is worth about
// VIEW_WEIGHT relevance positions. That lets a runaway view lead (an official
// video with 100–1000× the views of a cover) climb several spots, while a
// modest view edge barely moves anything — "a bit more", not a pure view sort.
// Unknown/zero views contribute no boost (they sink toward their relevance
// spot). No-op unless at least two candidates report a positive view count, so
// sources that don't expose views (SoundCloud flat search) keep source order.
// Stable on ties (falls back to relevance). Pure; exported for tests.
var VIEW_WEIGHT = 1.5;

// Compute the ranking score breakdown for each candidate, in the SAME order as
// the input (i.e. yt-dlp's own relevance order). Returns a parallel array of
// { rel, views, viewBoost, score, viewsActive }:
//   - rel        the 0-based relevance position (yt-dlp's order; the tie-break)
//   - views      the view count used (0 when unknown/zero)
//   - viewBoost  VIEW_WEIGHT · log10(views+1), or 0 when views aren't in play
//   - score      -rel + viewBoost  (higher = better)
//   - viewsActive false when fewer than two candidates report a positive view
//                 count — then every viewBoost is 0, so sorting by score is a
//                 no-op and source order is preserved.
// This is the single source of truth for ranking: rerankByViews sorts by it,
// and the debug UI displays it. Pure; exported for tests.
function scoreCandidates(candidates) {
  var list = candidates || [];
  var withViews = 0;
  for (var k = 0; k < list.length; k++) {
    if (list[k] && list[k].views != null && list[k].views > 0) withViews++;
  }
  var viewsActive = withViews >= 2;
  return list.map(function (c, i) {
    var v = c && c.views != null && c.views > 0 ? c.views : 0;
    var viewBoost = viewsActive ? VIEW_WEIGHT * Math.log(v + 1) / Math.LN10 : 0;
    return { rel: i, views: v, viewBoost: viewBoost, score: -i + viewBoost, viewsActive: viewsActive };
  });
}

function rerankByViews(candidates, api) {
  if (!candidates || candidates.length < 2) return candidates || [];
  var breakdowns = scoreCandidates(candidates);
  // Stamp each candidate with its breakdown so the debug UI can show it even
  // after reordering (the pre-rerank position survives as _score.rel).
  for (var i = 0; i < candidates.length; i++) candidates[i]._score = breakdowns[i];
  // No-op when views aren't in play (SoundCloud flat search, etc.): keep the
  // source array + order untouched so callers relying on identity still see it.
  if (!breakdowns[0].viewsActive) return candidates;
  var scored = candidates.map(function (c, idx) { return { c: c, rel: idx, score: breakdowns[idx].score }; });
  scored.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    return a.rel - b.rel; // deterministic tie-break: keep relevance order
  });
  var reordered = scored.map(function (s) { return s.c; });
  if (api && reordered[0] !== candidates[0]) {
    api.log("info", "Re-ranked search by views: top is now \"" +
      (reordered[0].title || reordered[0].url) + "\" (" + (reordered[0].views || 0) + " views)", "ytdlp");
  }
  return reordered;
}

// Compact one-line score breakdown for a candidate at final display position
// `pos`, for the debug UI. "" when the candidate carries no score (link fetches
// / playlists keep source order and aren't scored). Pure; exported for tests.
function formatScoreDebug(c, pos) {
  var s = c && c._score;
  if (!s) return "";
  var parts = ["#" + (pos + 1)];
  if (s.rel !== pos) parts.push("was #" + (s.rel + 1)); // moved by the view rerank
  parts.push("score " + s.score.toFixed(2));
  if (s.viewsActive) {
    if (s.viewBoost > 0) parts.push("boost +" + s.viewBoost.toFixed(2));
  } else {
    parts.push("no view data");
  }
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// Scoring profiles (audio vs video track-finding)
// ---------------------------------------------------------------------------
// When RESOLVING a track (playback/download fallback, "Watch YouTube video",
// preferVideo streaming) we pick ONE candidate out of a yt-dlp search. The right
// pick differs by intent: for audio we want the clean official-audio / "- Topic"
// upload whose length matches the album track; for video we want the official
// music video / VEVO upload, popularity-led. So the pick is driven by one of two
// tunable PROFILES — a map of weights over signals extracted from each
// candidate's title / uploader / duration / views. The Tuning tab (visible when
// Settings → Debugging → "Show scoring in results" is on) edits these live and
// validates the resulting rank. The sidebar's own manual search is unaffected —
// it keeps its view-boost order (rerankByViews).
//
// Each param: key, human label, `type` ("weight" = continuous multiplier,
// "flag" = keyword bonus/penalty applied when the signal is present), and the
// per-profile default. Order drives the Tuning editor layout AND the debug
// breakdown order. Pure data; exported for tests.
var SCORING_PARAMS = [
  { key: "w_rel",         type: "weight", label: "Relevance weight",            audio: 1.0, video: 1.0 },
  { key: "w_views",       type: "weight", label: "Views weight",                audio: 1.0, video: 2.5 },
  { key: "w_dur",         type: "weight", label: "Duration-match weight",       audio: 5.0, video: 1.0 },
  { key: "official",      type: "flag",   label: "“official”",        audio: 1,   video: 2 },
  { key: "officialAudio", type: "flag",   label: "“official audio”",  audio: 3,   video: -2 },
  { key: "officialVideo", type: "flag",   label: "“official video” / MV", audio: -1, video: 4 },
  { key: "topic",         type: "flag",   label: "“- Topic” channel", audio: 4,   video: -4 },
  { key: "vevo",          type: "flag",   label: "VEVO channel",                audio: 1,   video: 3 },
  { key: "lyrics",        type: "flag",   label: "lyric video",                 audio: 1,   video: -2 },
  { key: "live",          type: "flag",   label: "live",                        audio: -4,  video: -1 },
  { key: "cover",         type: "flag",   label: "cover",                       audio: -3,  video: -3 },
  { key: "remix",         type: "flag",   label: "remix",                       audio: -2,  video: -1 },
  { key: "instrumental",  type: "flag",   label: "instrumental",                audio: -3,  video: -2 },
  { key: "effects",       type: "flag",   label: "sped up / nightcore / 8D",    audio: -4,  video: -3 }
];
// Fixed contribution order for the debug breakdown (weights first, then flags in
// param order) so the readout is deterministic regardless of object key order.
var CONTRIB_ORDER = (function () {
  var o = ["rel", "views", "dur"];
  for (var i = 0; i < SCORING_PARAMS.length; i++) {
    if (SCORING_PARAMS[i].type === "flag") o.push(SCORING_PARAMS[i].key);
  }
  return o;
})();

// A profile filled with a kind's ("audio" | "video") defaults. Pure.
function defaultProfile(kind) {
  var p = {};
  for (var i = 0; i < SCORING_PARAMS.length; i++) p[SCORING_PARAMS[i].key] = SCORING_PARAMS[i][kind];
  return p;
}
// Merge a stored profile over the kind's defaults: every known key gets the
// stored numeric value if present, else the default; unknown/NaN keys are
// dropped. So adding a new param later still yields a valid profile from old
// storage. Pure; exported for tests.
function normalizeProfile(kind, stored) {
  var p = defaultProfile(kind);
  if (stored && typeof stored === "object") {
    for (var i = 0; i < SCORING_PARAMS.length; i++) {
      var k = SCORING_PARAMS[i].key, v = stored[k];
      if (typeof v === "number" && isFinite(v)) p[k] = v;
    }
  }
  return p;
}

// Lowercase + collapse whitespace, padded with spaces so \b-free substring
// checks still see word edges. Pure.
function normForMatch(s) {
  return " " + String(s == null ? "" : s).toLowerCase().replace(/\s+/g, " ").trim() + " ";
}

// Duration closeness in [-1, 1]: exact match = +1, decays linearly to 0 at 15s
// off and floors at -1 by 30s off (so a wildly wrong length is penalized, not
// merely un-rewarded). Neutral 0 when either duration is unknown. Pure.
function durationScore(dur, target) {
  if (target == null || target <= 0 || dur == null) return 0;
  var s = 1 - Math.abs(dur - target) / 15;
  return s > 1 ? 1 : (s < -1 ? -1 : s);
}

// Parse a target-duration input into seconds: plain seconds ("238"), "m:ss"
// ("3:58" -> 238) or "h:mm:ss". Returns null for blank/garbage. Pure; exported.
function parseDurationInput(s) {
  var str = String(s == null ? "" : s).trim();
  if (!str) return null;
  var parts = str.split(":");
  if (parts.length === 1) {
    var n = parseInt(parts[0], 10);
    return isNaN(n) || n < 0 ? null : n;
  }
  var total = 0;
  for (var i = 0; i < parts.length; i++) {
    var p = parseInt(parts[i], 10);
    if (isNaN(p) || p < 0) return null;
    total = total * 60 + p;
  }
  return total;
}

// Extract the keyword/channel signals (0/1 flags matching the SCORING_PARAMS
// "flag" keys) from a candidate. Pure; exported for tests.
function candidateSignals(c) {
  var t = normForMatch(c && c.title);
  var u = normForMatch(c && c.uploader);
  var officialVideo = /\bofficial\s+(music\s+)?video\b/.test(t) || /\bofficial\s+mv\b/.test(t) || /\bmv\b/.test(t);
  var officialAudio = /\bofficial\s+audio\b/.test(t);
  return {
    official: /\bofficial\b/.test(t) ? 1 : 0,
    officialAudio: officialAudio ? 1 : 0,
    officialVideo: officialVideo ? 1 : 0,
    topic: /-\s*topic\s*$/.test(u) ? 1 : 0,
    vevo: /vevo/.test(u) ? 1 : 0,
    lyrics: /\blyric/.test(t) ? 1 : 0,
    live: /\blive\b/.test(t) ? 1 : 0,
    cover: /\bcover\b/.test(t) ? 1 : 0,
    remix: /\bremix\b/.test(t) ? 1 : 0,
    instrumental: /\binstrumental\b/.test(t) ? 1 : 0,
    effects: /\b(sped\s*up|nightcore|8d|slowed|reverb|daycore)\b/.test(t) ? 1 : 0
  };
}

// Score one candidate under a profile. `ctx` = { rel, target }. Returns
// { score, parts, rel, views, signals } where `parts` is the per-signal
// contribution (for the debug breakdown). Pure; exported for tests.
function scoreWithProfile(c, ctx, params) {
  var rel = ctx && ctx.rel != null ? ctx.rel : 0;
  var target = ctx ? ctx.target : null;
  var views = c && c.views != null && c.views > 0 ? c.views : 0;
  var dur = c && c.durationSecs != null ? c.durationSecs : null;
  var sig = candidateSignals(c);
  var parts = {}, total = 0;
  function add(name, val) { parts[name] = val; total += val; }
  add("rel", -rel * (params.w_rel || 0));
  add("views", (params.w_views || 0) * Math.log(views + 1) / Math.LN10);
  add("dur", (params.w_dur || 0) * durationScore(dur, target));
  for (var i = 0; i < SCORING_PARAMS.length; i++) {
    var sp = SCORING_PARAMS[i];
    if (sp.type === "flag" && sig[sp.key]) add(sp.key, params[sp.key] || 0);
  }
  return { score: total, parts: parts, rel: rel, views: views, signals: sig };
}

// Rank candidates by a profile (highest score first, stable on the original
// yt-dlp relevance order). Stamps each candidate with `_profileScore` so the
// Tuning UI can show why it placed where it did. Pure (aside from the stamp);
// exported for tests.
function rankByProfile(candidates, params, target) {
  var list = candidates || [];
  var scored = list.map(function (c, i) {
    return { c: c, rel: i, res: scoreWithProfile(c, { rel: i, target: target != null ? target : null }, params) };
  });
  scored.sort(function (a, b) {
    if (b.res.score !== a.res.score) return b.res.score - a.res.score;
    return a.rel - b.rel;
  });
  return scored.map(function (s, pos) {
    s.c._profileScore = { pos: pos, rel: s.rel, score: s.res.score, parts: s.res.parts, signals: s.res.signals };
    return s.c;
  });
}

// Compact one-line profile-score breakdown for the Tuning result list. ""
// when the candidate carries no profile score. Pure; exported for tests.
function formatProfileScore(c) {
  var s = c && c._profileScore;
  if (!s) return "";
  var parts = ["#" + (s.pos + 1)];
  if (s.rel !== s.pos) parts.push("was #" + (s.rel + 1));
  parts.push("score " + s.score.toFixed(2));
  var contribs = [];
  for (var i = 0; i < CONTRIB_ORDER.length; i++) {
    var k = CONTRIB_ORDER[i], v = s.parts[k];
    if (typeof v === "number" && Math.abs(v) >= 0.005) {
      contribs.push(k + " " + (v >= 0 ? "+" : "") + v.toFixed(2));
    }
  }
  if (contribs.length) parts.push(contribs.join(" "));
  return parts.join(" · ");
}

// SoundCloud Go+/paid tracks expose only a 30s preview without auth. Real tracks
// are rarely exactly ~30s, so treat a ~30s SoundCloud result as an "obvious
// preview" and drop it — but never for a directly pasted URL (there the user
// asked for that exact item).
function isPreviewDuration(d) { return d != null && d >= 29 && d <= 31; }
function dropSoundcloudPreviews(candidates, source, isUrlPaste, api) {
  if (source !== "soundcloud" || isUrlPaste) return candidates;
  var kept = candidates.filter(function (c) { return !isPreviewDuration(c.durationSecs); });
  if (api && kept.length < candidates.length) {
    api.log("info", "Hid " + (candidates.length - kept.length) + " SoundCloud preview(s) (~30s)", "ytdlp");
  }
  return kept;
}

// The active scoring profile for a kind ("audio" | "video"), falling back to the
// baked defaults if activate hasn't populated them yet.
function profileFor(kind) {
  if (kind === "video") return scoringVideo || defaultProfile("video");
  return scoringAudio || defaultProfile("audio");
}

// Capture an automated resolve for the debug panel and refresh the sidebar so
// it shows immediately. No-op (and clears any stale capture) when debug scoring
// is off, so normal playback never re-renders the view.
function recordResolve(api, info) {
  if (!debugScoring) { lastResolve = null; return; }
  lastResolve = info;
  renderSearchView(api);
}

// Shared resolve: fetch RAW candidates (yt-dlp relevance order), rank them by
// the given profile ("audio" | "video"), record the resolve for the debug panel
// and return the winner (or null). `target` is the known duration in secs (or
// null); `resolveKind` is the human label shown in the panel.
// `skip(url)`, when given, passes over the candidates it returns true for (the
// playback fallback's refused sources) and takes the best one left.
async function resolvePick(api, source, query, target, profileKind, resolveKind, trace, skip) {
  var settle = traceStep(trace, "search " + source + " for “" + query + "”" +
    (target != null ? " (target " + Math.round(target) + "s)" : ""));
  var candidates = await runSearchRaw(api, source, query, 7, trace);
  var ranked = rankByProfile(candidates, profileFor(profileKind), target);
  var picked = pickUnskipped(ranked, skip);
  var cand = picked.cand;
  var skipNote = picked.skipped ? "; passed over " + picked.skipped + " refused upload(s)" : "";
  var pick = cand
    ? ranked.length + " hit(s); " + profileKind + " profile chose " + cand.url +
      " (score " + cand._profileScore.score.toFixed(2) + ")" + skipNote
    : ranked.length
      ? ranked.length + " hit(s), every one refused" + skipNote
      : "no usable results (parsed 0 valid candidates)";
  settle(pick, cand ? "info" : "warn");
  // Without a trace this is a search run from the sidebar or the tuner, where
  // the pick is still the one line worth keeping.
  if (!trace && api) api.log(cand ? "info" : "warn", pick, "ytdlp");
  recordResolve(api, {
    kind: resolveKind, query: query, source: source, profile: profileKind,
    target: target != null ? target : null, candidates: ranked, chosen: cand
  });
  return cand;
}

// The best-ranked candidate `skip` doesn't rule out, and how many it passed
// over. Pure; exported for tests.
function pickUnskipped(ranked, skip) {
  var skipped = 0;
  for (var i = 0; i < ranked.length; i++) {
    if (skip && skip(ranked[i].url)) { skipped++; continue; }
    return { cand: ranked[i], skipped: skipped };
  }
  return { cand: null, skipped: skipped };
}

// Resolve a track that has no direct source of its own (played from Spotify, a
// library miss, or a metadata download) via the configurable fallback source
// (YouTube by default). `profileKind` selects the scoring profile — "audio" for
// ordinary playback/downloads, "video" when the host wants a video stream.
// `opts.skipRefused` passes over uploads whose streams the site refused.
async function searchByMetadata(api, title, artistName, durationSecs, profileKind, trace, opts) {
  var query = artistName ? title + " " + artistName : title;
  var skip = opts && opts.skipRefused
    ? function (url) { return isRefusedSource(refusedSources, url, Date.now()); }
    : null;
  return resolvePick(api, resolverSource, query,
    durationSecs != null ? durationSecs : null,
    profileKind === "video" ? "video" : "audio",
    "Playback / download fallback", trace, skip);
}

// Context-menu "Watch YouTube video": search YouTube by the track's metadata and
// play the top hit as a VIDEO in the theater, NEXT — after the playing entry,
// with the rest of the queue kept (playWatchTrackNext). The queued entry carries
// the target's names (buildWatchTrack). Always searches YouTube (the video
// source), NOT the configurable fallback resolver, and always ranks with the
// VIDEO profile. Feedback is a notification (context-menu actions have no loading
// modal); errors surface the same way and never throw.
async function watchVideoFor(api, target) {
  var title = target.title, artistName = target.artistName || null;
  await ensureToolStatus(api);
  if (!ytDlpVersion) {
    api.ui.showNotification("yt-dlp isn't installed — see Extensions → Tools.");
    return;
  }
  var clean = stripRemasterSuffix((title || "").trim());
  if (!clean) return;
  api.ui.showNotification("Searching YouTube for a video…");
  var trace = startTrace(api, "watch video", clean + (artistName ? " — " + artistName : ""),
    currentContext({ preferVideo: true }));
  try {
    var query = artistName ? clean + " " + artistName : clean;
    var cand = await resolvePick(api, "youtube", query, null, "video", "Watch YouTube video", trace);
    if (!cand) {
      traceDone(trace, "no video found", "warn");
      api.ui.showNotification("No video found for “" + clean + "”.");
      return;
    }
    // The queued track resolves its own stream on play (the ytdlp:// resolver
    // above), so this trace ends at the pick — the stream resolve gets its own.
    // The video's own title goes here, where it describes the source; the
    // queued entry is named after the song.
    var landed = playWatchTrackNext(api, buildWatchTrack(cand, target));
    traceDone(trace, (landed === "next" || landed === "played" ? "playing " : "queued ")
      + "“" + (cand.title || cand.url) + "” " + cand.url);
    if (landed === "inserted") api.ui.showNotification("Added the video after the current track.");
    else if (landed === "appended") api.ui.showNotification("Added the video to the end of the queue.");
  } catch (e) {
    traceDone(trace, "threw — " + errText(e), "error");
    api.log("error", "Watch video failed: " + errText(e), "ytdlp");
    api.ui.showNotification("Couldn't find a video for “" + clean + "”.");
  }
}

// Context-menu "Download with yt-dlp": search the configured fallback source by
// the track's metadata (AUDIO profile — the modal's quality picker is where the
// user chooses video) and open the host's download modal on the top hit. The
// track sent to the modal keeps the TARGET's own title/artist/album — those are
// the tags and filename the user wants, not the uploader's video title — while
// the uri carries the found page. Feedback is a notification (context-menu
// actions have no loading modal); errors surface the same way and never throw.
// This replaces the host's old "Download from yt-dlp…" entry, which was removed
// when per-provider menu generation left the host (plugin-first).
async function downloadTrackFor(api, target) {
  await ensureToolStatus(api);
  if (!ytDlpVersion) {
    api.ui.showNotification("yt-dlp isn't installed — see Extensions → Tools.");
    return;
  }
  var clean = stripRemasterSuffix((target.title || "").trim());
  if (!clean) return;
  var artistName = target.artistName || null;
  api.ui.showNotification("Searching for “" + clean + "”…");
  var trace = startTrace(api, "download track", clean + (artistName ? " — " + artistName : ""), currentContext({}));
  try {
    var query = artistName ? clean + " " + artistName : clean;
    var cand = await resolvePick(api, resolverSource, query, null, "audio", "Download with yt-dlp", trace);
    if (!cand) {
      traceDone(trace, "no match found", "warn");
      api.ui.showNotification("No match found for “" + clean + "”.");
      return;
    }
    traceDone(trace, "opening download modal for " + cand.url);
    api.ui.requestAction("download-tracks", {
      providerId: "ytdlp:ytdlp-download",
      providerName: "yt-dlp",
      tracks: [{
        title: target.title,
        artist_name: artistName,
        album_title: target.albumTitle || null,
        uri: encodeRef(cand.url),
        durationSecs: cand.durationSecs != null ? cand.durationSecs : null
      }]
    });
  } catch (e) {
    traceDone(trace, "threw — " + errText(e), "error");
    api.log("error", "Download with yt-dlp failed: " + errText(e), "ytdlp");
    api.ui.showNotification("Couldn't find a download for “" + clean + "”.");
  }
}

// ---------------------------------------------------------------------------
// Downloads — yt-dlp does the transcode AND embeds tags (metadata only)
// ---------------------------------------------------------------------------
// Audio formats offered as a RE-ENCODE (yt-dlp `-x --audio-format`). "original"
// keeps the source stream verbatim (best quality) and is not listed here.
var TRANSCODE_FORMATS = { aac: 1, mp3: 1, opus: 1, flac: 1 };

// Parse a download `format` value into video intent + a height cap. "video" =
// best; "video-<N>" = capped at N px; anything else = not a video download.
// Pure; exported for tests.
function parseVideoFormat(fmt) {
  if (fmt === "video") return { isVideo: true, maxHeight: 0 };
  var m = /^video-(\d+)$/.exec(fmt || "");
  if (m) return { isVideo: true, maxHeight: parseInt(m[1], 10) };
  return { isVideo: false, maxHeight: 0 };
}

// yt-dlp `-f` selector for a merged video download, optionally height-capped.
//
// Codec choice matters as much as resolution: yt-dlp's DEFAULT ranking prefers
// AV1 > VP9 > H.264 and Opus > AAC, so a bare `bestvideo*+bestaudio` merged into
// .mp4 yields AV1 video + Opus audio in an MP4 — which QuickTime, Finder/Quick
// Look and the app's own webview all refuse to decode (it opens as "an .mp4 with
// no video"). So ask for H.264 + AAC first — universally playable, and on
// YouTube available up to 1080p — and only fall back to the unconstrained best
// when the source offers no such pair. `avc1`/`mp4a` is YouTube's naming,
// `h264`/`aac` is what most other extractors report.
// Pure; exported for tests.
//
// The H.264 tiers say `bestvideo`, not `bestvideo*`: the starred form also
// admits muxed formats (YouTube's itag 18, 360p video WITH audio), which then
// get a second audio track merged on top. Only the open tier keeps the star,
// for sources that publish nothing but muxed streams.
function videoFormatSelector(maxHeight) {
  var cap = maxHeight > 0 ? "[height<=" + maxHeight + "]" : "";
  return [
    "bestvideo[vcodec^=avc1]" + cap + "+bestaudio[acodec^=mp4a]",
    "bestvideo[vcodec^=h264]" + cap + "+bestaudio[acodec^=aac]",
    "bestvideo*" + cap + "+bestaudio",
    "best" + cap
  ].join("/");
}

// Ranking inside the selector's tiers: resolution, then frame rate, then total
// bitrate. yt-dlp's default order puts an extractor's own preference before
// bitrate, which for HLS sources (several renditions at one height) could
// land on the leanest rendition of the right size.
var VIDEO_FORMAT_SORT = "res,fps,tbr";

// The download quality options with no particular video in mind — the list
// `onGetQualities` gives and older hosts show. Labels are "Type · Format — note"
// (all an old host shows); `description` renders under the picker on newer
// hosts. Pure; exported for tests.
//
// "Original" keeps the source stream verbatim — the best quality and the right
// default. Lossy sources (YouTube tops out at Opus ~160k / AAC ~128k) have no
// lossless master to recover, so the re-encode options are only for users who
// want a uniform library format. FLAC in particular does NOT improve quality:
// it wraps already-lossy audio in a lossless container (much larger file, zero
// quality gain). (Opus re-encode was dropped in v1.8.0 — unused.)
function staticQualityOptions(hasFfmpeg) {
  var q = [{
    value: "original",
    label: "Audio · Original — keeps the source codec",
    description: "Best quality: the source audio is copied, not re-encoded, into a taggable file. The format follows the source — YouTube is usually Opus ~160k (.ogg), SoundCloud/Bandcamp MP3 128k. Tags embedded."
  }];
  if (!hasFfmpeg) return q;
  q = q.concat(reencodeOptions());
  // Video download options mirror the streaming resolution choices: best +
  // per-resolution caps. Each merges the best H.264 video ≤ cap with the best
  // AAC audio into an .mp4. The host defaults to the first `video:true` option
  // when the item being downloaded is itself a video.
  for (var i = 0; i < VIDEO_RESOLUTIONS.length; i++) {
    var r = VIDEO_RESOLUTIONS[i];
    q.push({
      value: r.height === 0 ? "video" : "video-" + r.height,
      label: "Video · MP4 · " + (r.height === 0 ? "Best" : r.label),
      video: true,
      description: (r.height === 0
        ? "Downloads the best video and merges it with the best audio into an .mp4. "
        : "Downloads the best video up to " + r.label + " and merges it with the best audio into an .mp4. ")
        + "Prefers H.264 + AAC so the file plays everywhere — a higher-resolution AV1/VP9 stream is skipped, since most players can't decode those. Sources with no H.264 are saved as .mkv instead."
    });
  }
  return q;
}

function reencodeOptions() {
  return [{
    value: "aac",
    label: "Audio · AAC (.m4a) — re-encode",
    description: "Re-encodes the source to AAC. Pick for maximum device compatibility; slight quality loss vs Original. Tags embedded."
  }, {
    value: "mp3",
    label: "Audio · MP3 — re-encode",
    description: "Re-encodes the source to MP3. Pick for maximum device compatibility; slight quality loss vs Original. Tags embedded."
  }, {
    value: "flac",
    label: "Audio · FLAC — lossless wrap of a lossy source",
    description: "No quality gain over Original — the source is already lossy, so FLAC only makes the file much larger. Only useful for a uniform-format library. Tags embedded."
  }];
}

// The quality options ONE video really offers, from its yt-dlp `formats` — the
// list the download window shows once it has looked the video up. A fixed list
// offered "1080p" for a video that tops out at 480p and quietly saved 480p;
// this one only offers sizes the video has, and names the codec the original
// audio really is. Mirrors the download selector: H.264 is preferred, so "best"
// is the tallest H.264 stream when there is one. Null when the formats say
// nothing usable (the caller keeps the fixed list). Pure; exported for tests.
function qualityOptionsForFormats(formats, hasFfmpeg) {
  if (!formats || !formats.length) return null;
  var bestAudio = null, maxH = 0, maxH264 = 0;
  for (var i = 0; i < formats.length; i++) {
    var f = formats[i] || {};
    var hasV = f.vcodec && f.vcodec !== "none";
    var hasA = f.acodec && f.acodec !== "none";
    if (hasA && !hasV) {
      var br = f.abr || f.tbr || 0;
      if (!bestAudio || br > (bestAudio.abr || bestAudio.tbr || 0)) bestAudio = f;
    }
    if (hasV && f.height) {
      if (f.height > maxH) maxH = f.height;
      if (/^(avc1|h264)/i.test(f.vcodec) && f.height > maxH264) maxH264 = f.height;
    }
  }
  if (!bestAudio && !maxH) return null;
  var audioName = bestAudio ? codecName(bestAudio.acodec) : null;
  var audioBr = bestAudio && (bestAudio.abr || bestAudio.tbr) ? Math.round(bestAudio.abr || bestAudio.tbr) + " kbps" : null;
  var q = [{
    value: "original",
    label: "Audio · Original" + (audioName ? " — " + [audioName, audioBr].filter(Boolean).join(" ") : " — keeps the source codec"),
    description: "Best quality: the source audio is copied, not re-encoded, into a taggable file. Tags embedded."
  }];
  if (!hasFfmpeg) return q;
  q = q.concat(reencodeOptions());
  if (!maxH) return q;
  var best = maxH264 || maxH;
  var container = maxH264 ? "MP4" : "MKV";
  var skipped = maxH264 && maxH > maxH264
    ? " This video also has " + maxH + "p in AV1/VP9, which most players can't decode, so it is skipped."
    : "";
  q.push({
    value: "video",
    label: "Video · " + container + " · Best (" + best + "p)",
    video: true,
    description: "The best this video offers: " + best + "p " + (maxH264 ? "H.264" : "video") + " merged with the best audio into an ." + container.toLowerCase() + "." + skipped
  });
  for (var j = 0; j < VIDEO_RESOLUTIONS.length; j++) {
    var r = VIDEO_RESOLUTIONS[j];
    if (r.height === 0 || r.height >= best) continue;
    q.push({
      value: "video-" + r.height,
      label: "Video · " + container + " · " + r.label,
      video: true,
      description: "A smaller file: the best video up to " + r.label + ", merged with the best audio."
    });
  }
  return q;
}

// Containers offered to `--merge-output-format`, best-fit first. yt-dlp picks the
// first one whose codecs are actually compatible, so the fallback tiers above
// (AV1/VP9/Opus, when a source has no H.264) land in .mkv instead of being forced
// into an .mp4 that no player can open. The saved file is named from the real
// container (the host uses the resolver's `ext`), so the name never lies.
var MERGE_CONTAINERS = "mp4/mkv";

// Metadata --print template: first non-null of each comma group wins.
// track/title | artist/creator/uploader | album | release_year | title
var META_PRINT = "%(track,title)s\t%(artist,creator,uploader)s\t%(album)s\t%(release_year)s\t%(title)s";

// --- Download progress -----------------------------------------------------
// A download resolve here is not a URL lookup: it fetches the whole file (and
// for video, merges two streams through ffmpeg), which can take minutes. The
// host can only show a spinner unless we tell it what's happening, so the
// download run is asked for machine-readable progress on its own prefixed
// lines, which the stdout parse then drops. `--progress` is required because
// the run is `--quiet`; `--newline` because the default carriage-return redraw
// never completes a line.
var PROG_PREFIX = "[vbprog]";
var PROG_PP_PREFIX = "[vbprog-pp]";
var PROGRESS_ARGS = [
  "--progress", "--newline",
  "--progress-template",
  // The real total is only known once the headers land; before that (and for a
  // chunked stream) yt-dlp has an estimate, so ask for the exact size first and
  // fall back — the comma group is the output template's "first non-null wins".
  // vcodec identifies WHICH stream is downloading. A hi-res video is two
  // separate downloads (video-only, then audio-only) and each runs 0→100%, so
  // without this the bar restarts for no visible reason halfway through.
  "download:" + PROG_PREFIX + "%(progress._percent_str)s|%(progress._downloaded_bytes_str)s|"
    + "%(progress._total_bytes_str,progress._total_bytes_estimate_str)s|"
    + "%(progress._speed_str)s|%(progress.eta)s|%(info.vcodec)s",
  "--progress-template",
  "postprocess:" + PROG_PP_PREFIX + "%(progress.status)s|%(progress.postprocessor)s"
];

function isProgressLine(line) {
  var s = (line || "").trim();
  return s.indexOf(PROG_PREFIX) === 0 || s.indexOf(PROG_PP_PREFIX) === 0;
}

// Parse one progress line into the host's DownloadResolveProgress shape, or
// null when the line isn't one of ours. Pure.
//
// `isVideo` only colours the label: a video download runs the same two phases
// (fetch, then merge) and naming them is most of the value here.
function parseProgressLine(line, isVideo) {
  var s = (line || "").trim();
  if (s.indexOf(PROG_PP_PREFIX) === 0) {
    var pp = s.substring(PROG_PP_PREFIX.length).split("|");
    var name = (pp[1] || "").trim();
    if (/^(NA)?$/.test(name)) name = "";
    // No percentage exists for a merge — yt-dlp reports start/finish only, so
    // reporting a number here would be inventing one.
    return {
      percent: null,
      label: /merger/i.test(name) ? "Merging audio and video…"
        : /extractaudio|ffmpegextract/i.test(name) ? "Extracting audio…"
        : "Processing…",
      detail: null
    };
  }
  if (s.indexOf(PROG_PREFIX) !== 0) return null;
  var f = s.substring(PROG_PREFIX.length).split("|");
  // yt-dlp spells "don't know yet" three ways across these fields — a bare NA,
  // a formatted "N/A" (the _str variants), and "Unknown B/s" for speed before
  // the first sample. All three must read as absent: "1.0MiB / N/A at Unknown
  // B/s" is worse than showing nothing.
  function val(v) {
    var t = (v || "").trim();
    if (!t || /^n\/?a$/i.test(t) || /unknown/i.test(t)) return null;
    return t;
  }
  var pctStr = val(f[0]);
  var pct = pctStr ? parseFloat(pctStr.replace("%", "")) : NaN;
  var got = val(f[1]), total = val(f[2]), speed = val(f[3]);
  var etaStr = val(f[4]);
  var eta = etaStr ? parseInt(etaStr, 10) : NaN;
  var vcodec = val(f[5]);
  var detail = [got && total ? got + " / " + total : got, speed ? speed : null]
    .filter(Boolean).join(" at ");
  // vcodec "none" is the audio half of a split download; a real codec is the
  // video half. Absent (older yt-dlp, muxed stream) falls back to the caller's
  // own idea of what it asked for.
  var label = vcodec
    ? (vcodec === "none" ? "Downloading audio" : "Downloading video")
    : (isVideo ? "Downloading video" : "Downloading audio");
  return {
    percent: isFinite(pct) ? pct : null,
    label: label,
    detail: detail || null,
    etaSecs: isFinite(eta) ? eta : null
  };
}

// Parse a META_PRINT line into { title?, artist?, album?, year? }. Pure.
function parseMetadataLine(line) {
  var cols = (line || "").split("\t");
  function clean(v) { return v && v !== "NA" ? v.trim() : ""; }
  var meta = {};
  var title = clean(cols[0]) || clean(cols[4]);
  if (title) meta.title = title;
  if (clean(cols[1])) meta.artist = clean(cols[1]);
  if (clean(cols[2])) meta.album = clean(cols[2]);
  var yearStr = clean(cols[3]);
  if (/^\d{4}$/.test(yearStr)) meta.year = parseInt(yearStr, 10);
  return meta;
}

// Pure builder for the download argv. opts: { url, video?, audioFormat? } where
// audioFormat is a TRANSCODE_FORMATS key (re-encode) or falsy (keep the source
// codec = "original"). `embed` (= ffmpeg available) embeds tags AND enables
// lossless audio extraction.
//
// We embed metadata (artist/album/year) via ffmpeg but deliberately do NOT embed
// cover art: `--embed-thumbnail` needs the Python `mutagen` module for opus/ogg/
// flac, which the managed yt-dlp zipapp's system Python often lacks — and a failed
// thumbnail embed aborts the whole download. Metadata-only embedding has no such
// dependency, so the download always completes. In-app artwork is unaffected (it
// comes from the track's image_url / the host's image providers, not the file).
//
// "original" uses `-x --audio-format best`: ffmpeg *copies* the source codec
// (no re-encode) into a taggable, non-webm container (opus→ogg, aac→m4a,
// flac→flac). This is deliberate — a raw bestaudio download is Opus-in-webm,
// and the HOST re-encodes any .webm to lossy AAC, so we must hand it a non-webm
// container to preserve quality. Without ffmpeg we can't extract, so we fall
// back to a raw bestaudio download (may be webm; the host handles it degraded).
function buildDownloadArgs(opts, outDir, seq, embed) {
  var args;
  if (opts.video) {
    args = ["-f", videoFormatSelector(opts.maxHeight || 0), "-S", VIDEO_FORMAT_SORT, "--merge-output-format", MERGE_CONTAINERS];
  } else if (opts.audioFormat) {
    args = ["-x", "--audio-format", opts.audioFormat, "--audio-quality", "0"];
  } else if (embed) {
    args = ["-x", "--audio-format", "best"];
  } else {
    args = ["-f", "bestaudio/best"];
  }
  if (embed) args = args.concat(["--embed-metadata"]);
  // Two prints: the META_PRINT line lands at extraction time, the filepath
  // after the file is moved into place — so ONE run yields both the metadata
  // and the file (a separate metadata fetch doubled our request volume, which
  // is what provokes YouTube's bot gate).
  return args.concat(ENCODING_ARGS).concat(PROGRESS_ARGS).concat([
    "--no-warnings", "--quiet", "--no-simulate", "--no-playlist",
    "--print", META_PRINT,
    // Which format the selector above actually resolved to. The selectors are
    // long fallback chains ("avc1+mp4a, else h264+aac, else anything"), so the
    // argv alone never says which tier won — and that is exactly the question
    // behind "why is this download only 480p / why is it an .mkv".
    "--print", CHOSEN_FMT_PRINT,
    "--print", "after_move:filepath",
    "-P", outDir, "-o", "dl." + seq + ".%(ext)s", opts.url
  ]);
}

// Download to the temp dir with tags embedded (no cover art — see
// buildDownloadArgs). Returns { filePath, meta } — `meta` is yt-dlp's own
// metadata, printed by the SAME run (no separate metadata fetch). Throws an
// Error with a user-facing reason on failure; the host download modal shows
// thrown messages, so the real cause (bot check, region lock, missing format)
// reaches the user.
async function downloadForDownload(api, url, opts, trace) {
  var outDir = await ensureDir(api, "temp");
  if (!outDir) throw new Error("The plugin's temp folder is unavailable — cannot download.");
  // Forward yt-dlp's own progress to the host so the download modal shows a real
  // bar instead of an unexplained spinner. Throttled: yt-dlp emits a line per
  // downloaded block, and every one of those would be a host re-render.
  var lastReport = 0, lastPct = -1;
  var onOutput = function (line) {
    if (!api.downloads || typeof api.downloads.reportProgress !== "function") return;
    var p = parseProgressLine(line, !!opts.video);
    if (!p) return;
    var now = Date.now();
    var pct = typeof p.percent === "number" ? p.percent : -1;
    if (pct >= 0 && now - lastReport < 250 && Math.abs(pct - lastPct) < 1) return;
    lastReport = now; lastPct = pct;
    api.downloads.reportProgress(p);
  };
  var attemptNo = 0;
  var attempt = async function (why) {
    attemptNo++;
    var args = buildDownloadArgs({ url: url, video: opts.video, audioFormat: opts.audioFormat, maxHeight: opts.maxHeight }, outDir, convSeq++, !!ffmpegVersion);
    var label = "download attempt " + attemptNo + (why ? " (" + why + ")" : "");
    try {
      return await execDownload(api, trace, label, args, { cwd: null, onOutput: onOutput });
    } catch (e) {
      var msg = errText(e);
      // The host kills the process when the user cancels the download. That is
      // not a broken install, so it must not be reported as one — rethrow it
      // verbatim and let the host recognise its own cancellation.
      if (msg.trim() === "Cancelled") throw e;
      throw new Error("yt-dlp could not be run — check Extensions → Tools.");
    }
  };
  var settle = traceStep(trace, "download " + (opts.video ? "video" : opts.audioFormat ? "audio → " + opts.audioFormat : "audio (original)"));
  var res = await attempt();
  if (res.exitCode !== 0 && isMediaForbidden(res.stderr)) {
    // A 403 on the media URLs is usually YouTube's transient PO-token/SABR
    // gate on the just-minted URLs; a NEW extraction mints fresh URLs and
    // often passes. Retry once before giving up.
    logLine(api, trace, "warn", "HTTP 403 on media download — retrying with a fresh extraction");
    res = await attempt("403 retry");
  }
  if (res.exitCode !== 0) {
    settle("failed after " + attemptNo + " attempt(s) (exit " + res.exitCode + ") — " + stderrGist(res.stderr), "warn");
    // The gist above is the headline; a bug report needs the whole of stderr.
    logLine(api, trace, "error", "yt-dlp download stderr:\n" + (res.stderr || "").trim());
    await logExtractionDiagnostics(api, url, trace);
    throw new Error(await withOutdatedHint(api, classifyYtdlpError(res.stderr)));
  }
  // stdout: the META_PRINT line (extraction time), then the after_move
  // filepath line. Anything that doesn't end in an absolute path means no
  // file actually landed. Progress lines share this stream, so they are
  // dropped first — otherwise the metadata line is no longer the first one.
  var lines = (res.stdout || "").split("\n").filter(function (l) {
    return l.trim() && !isProgressLine(l);
  });
  var last = lines.length ? lines[lines.length - 1].trim() : "";
  if (!looksLikePath(last)) {
    settle("exit 0 but no file — likely SABR/PO-token", "warn");
    await logExtractionDiagnostics(api, url, trace);
    throw new Error("The download produced no file — often a YouTube restriction; updating yt-dlp usually fixes this.");
  }
  var chosen = parseChosenFormat(res.stdout);
  settle("saved " + last + " after " + attemptNo + " attempt(s) — " + describeChosenFormat(chosen));
  return { filePath: last, meta: lines.length > 1 ? parseMetadataLine(lines[0]) : {}, chosen: chosen };
}

// ---------------------------------------------------------------------------
// Cache management (LRU by mtime, budget = cacheMaxMb)
// ---------------------------------------------------------------------------
// Resolve a plugin-storage dir to an absolute path, CREATING it when missing.
// getPath returns null for paths that don't exist on disk — and the startup
// cleanup removes the whole temp dir — so the first download after a restart
// used to build a literal "-P null" argv (the v1.2.0 bug's second home).
// writeText creates parent dirs, so touching a marker materializes the dir.
async function ensureDir(api, name) {
  var p = await api.storage.files.getPath([name]);
  if (p) return p;
  try { await api.storage.files.writeText([name, ".keep"], ""); }
  catch (e) { console.error("[ytdlp] ensureDir " + name + " failed:", e); }
  return await api.storage.files.getPath([name]);
}
async function findCachedDownload(api, stem) {
  try {
    var entries = await api.storage.files.list(["cache"]);
    for (var i = 0; i < entries.length; i++) {
      if (stemOf(entries[i].name) === stem) return await api.storage.files.getPath(["cache", entries[i].name]);
    }
  } catch (e) { /* cache dir may not exist yet */ }
  return null;
}

async function cleanupCache(api, wipeTemp) {
  var maxBytes = cacheMaxMb * 1024 * 1024;
  if (wipeTemp) { try { await api.storage.files.remove(["temp"]); } catch (e) {} }
  var entries;
  try { entries = await api.storage.files.list(["cache"]); } catch (e) { return; }

  var valid = [], removedStray = 0;
  for (var i = 0; i < entries.length; i++) {
    var entry = entries[i];
    if (entry.isDir) continue;
    var stem = stemOf(entry.name);
    if (!STEM_RE.test(stem)) {
      try { await api.storage.files.remove(["cache", entry.name]); removedStray++; } catch (e) {}
    } else {
      valid.push({ name: entry.name, size: entry.size || 0, modifiedAt: entry.modifiedAt || 0 });
    }
  }
  valid.sort(function (a, b) { return a.modifiedAt - b.modifiedAt; });

  var total = 0;
  for (var j = 0; j < valid.length; j++) total += valid[j].size;

  var evicted = 0, idx = 0;
  while (total > maxBytes && idx < valid.length) {
    var oldest = valid[idx];
    if (inFlightFiles[oldest.name] || oldest.name === lastSourceFile) { idx++; continue; }
    try { await api.storage.files.remove(["cache", oldest.name]); evicted++; total -= oldest.size; } catch (e) {}
    valid.splice(idx, 1);
  }
  if (removedStray > 0 || evicted > 0) {
    api.log("info", "Cache cleanup: evicted " + evicted + ", removed " + removedStray + " stray, " + Math.round(total / 1024 / 1024) + " MB left", "ytdlp");
  }
}
function scheduleCleanup(api, wipeTemp) {
  cleanupChain = cleanupChain.then(function () { return cleanupCache(api, wipeTemp); }, function () { return cleanupCache(api, wipeTemp); });
  return cleanupChain;
}

// ---------------------------------------------------------------------------
// Resolution primitives
// ---------------------------------------------------------------------------
// Pure: split the two `--print` lines getDirectUrl asks for into a playable
// stream. `%(urls)s` is newline-separated when a selector picks more than one
// format, so the URL is the FIRST http line and the headers are the LAST line
// that parses as a JSON object — which holds whether one or several were
// printed. Bad/absent header JSON degrades to no headers, never to no URL.
// Exported for tests.
function parseDirectOutput(stdout) {
  var lines = String(stdout || "").split("\n"), url = null, headers = null;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (!l) continue;
    if (!url && isHttpUrl(l)) { url = l; continue; }
    if (l.charAt(0) === "{") {
      try {
        var parsed = JSON.parse(l);
        if (parsed && typeof parsed === "object" && Object.keys(parsed).length) headers = parsed;
      } catch (e) { /* not the header line — leave headers null */ }
    }
  }
  return { url: url, headers: headers };
}

// Run a playback extraction, giving a bot check ONE retry after a short pause: it
// often refuses a single request and serves the same one seconds later. Once per
// resolve (`trace.gateRetried`), not per step or upload tried, so a real outage
// costs one extra request and the resolve stays inside the host's timeout.
// Signed in to YouTube, the signed-in request takes the place of that retry.
// `args` ends with the URL.
var BOT_GATE_RETRY_MS = 2000;
async function execGateRetry(api, trace, label, args) {
  var canSignIn = signedIn && isSignInUrl(args[args.length - 1]);
  if (canSignIn && Date.now() < signedInFirstUntil) {
    var first = await execSignedIn(api, trace, label, args);
    if (first && first.exitCode === 0) return first;
    canSignIn = false; // had its turn
  }
  var res = await execLogged(api, trace, label, args, { cwd: null });
  if (res.exitCode === 0 || !isBotGate(res.stderr)) return res;
  if (canSignIn) {
    traceLog(trace, "info", "YouTube asked for a bot check — trying with your YouTube sign-in");
    var signed = await execSignedIn(api, trace, label, args);
    if (signed) {
      if (signed.exitCode === 0) signedInFirstUntil = Date.now() + SIGNED_IN_FIRST_MS;
      return signed;
    }
  }
  if (!trace || trace.gateRetried) return res;
  trace.gateRetried = true;
  traceLog(trace, "info", "YouTube asked for a bot check — trying once more in " + fmtMs(BOT_GATE_RETRY_MS));
  if (await abortableDelay(BOT_GATE_RETRY_MS, trace.signal)) throw new Error("Cancelled");
  return execLogged(api, trace, label + " retry", args, { cwd: null });
}

// Run a download. `args` ends with the URL. When YouTube refuses it with a bot
// check and the user is signed in, look the video up signed in and download from
// that answer: the media links in it need no sign-in, so the run that writes
// files never has the session.
async function execDownload(api, trace, label, args, opts) {
  var canSignIn = signedIn && isSignInUrl(args[args.length - 1]);
  if (canSignIn && Date.now() < signedInFirstUntil) {
    var first = await downloadFromSignedInLookup(api, trace, label, args, opts);
    // A 403 on the media is the caller's to retry, with a fresh lookup.
    if (first && (first.exitCode === 0 || isMediaForbidden(first.stderr))) return first;
    canSignIn = false; // had its turn
  }
  var res = await execLogged(api, trace, label, args, opts);
  if (res.exitCode === 0 || !isBotGate(res.stderr) || !canSignIn) return res;
  traceLog(trace, "info", "YouTube asked for a bot check — looking the video up with your YouTube sign-in");
  var signed = await downloadFromSignedInLookup(api, trace, label, args, opts);
  if (signed && signed.exitCode === 0) signedInFirstUntil = Date.now() + SIGNED_IN_FIRST_MS;
  return signed || res;
}

function isMediaForbidden(stderr) { return /HTTP Error 403|403 Forbidden/i.test(stderr || ""); }

// The download's result, the failed lookup's, or null when there was no
// signed-in lookup to download from.
async function downloadFromSignedInLookup(api, trace, label, args, opts) {
  var url = args[args.length - 1];
  var info = await execSignedIn(api, trace, "info-json", ["-j", "--no-warnings", "--no-playlist", url]);
  if (!info || info.exitCode !== 0) return info;
  var segs = ["temp", "info." + (convSeq++) + ".json"];
  try {
    var path = await api.storage.files.writeText(segs, info.stdout);
    // Without the URL: yt-dlp would look that up again, anonymously.
    return await execLogged(api, trace, label + " (from the signed-in lookup)",
      args.slice(0, -1).concat(["--load-info-json", path]), opts);
  } finally {
    try { await api.storage.files.remove(segs); }
    catch (e) { api.log("warn", "Couldn't delete " + segs.join("/") + ": " + errText(e), "ytdlp"); }
  }
}

// Get a direct stream URL. audio: bestaudio; video: a single muxed stream
// (streamable without a local merge). Returns `{ url, headers }` or null.
//
// `--print` rather than `-g`, because -g prints URLs and nothing else: signed
// CDN links are commonly bound to the User-Agent that minted them, so the host
// needs `http_headers` to hand mpv alongside the URL (see the plugin API's
// StreamResolveResult.headers). Both come from ONE extraction — asking twice
// would mint a second, differently-signed URL.
//
// Video falls back to the HLS MASTER playlist when no muxed stream exists —
// see getHlsMasterUrl.
async function getDirectUrl(api, url, isVideo, trace) {
  var fmt = isVideo ? "best[ext=mp4]/best" : "bestaudio[ext=m4a]/bestaudio";
  // The third `--print` costs nothing (same extraction) and is the only way this
  // path can say WHICH format it handed over — the URL itself is opaque.
  var args = ["-f", fmt, "--print", "%(urls)s", "--print", "%(http_headers)j",
              "--print", CHOSEN_FMT_PRINT, "--no-warnings", "--no-playlist", url];
  var settle = traceStep(trace, "direct " + (isVideo ? "video" : "audio") + " URL (selector " + fmt + ")");
  var res;
  try { res = await execGateRetry(api, trace, "direct-url", args); }
  catch (e) {
    settle("exec failed — " + errText(e), "warn");
    return null;
  }
  if (res.exitCode === 0 && res.stdout) {
    var out = parseDirectOutput(res.stdout);
    if (out.url) {
      var picked = parseChosenFormat(res.stdout);
      var chosen = describeChosenFormat(picked);
      settle("got a stream — " + chosen + (out.headers ? " · " + Object.keys(out.headers).length + " header(s)" : " · no headers"));
      return { url: out.url, headers: out.headers, availableAt: picked ? picked.availableAt : null, height: picked ? picked.height : null };
    }
  }
  if (res.exitCode !== 0) {
    var reason = await withOutdatedHint(api, classifyYtdlpError(res.stderr));
    settle("failed (exit " + res.exitCode + ") — " + reason, "warn");
    console.error("[ytdlp] direct stream failed (exit " + res.exitCode + "):", (res.stderr || "").trim() || "no stderr");
  } else {
    settle("exit 0 but no usable URL — likely SABR/PO-token", "warn");
    console.warn("[ytdlp] direct stream returned no usable URL");
  }
  // Some sites (e.g. Reddit) have NO muxed video+audio format at all — only
  // split DASH/HLS streams — so `best` matches nothing. The HLS MASTER
  // playlist is one URL carrying the video renditions + the audio group,
  // playable by mpv and the macOS webview alike.
  if (isVideo) {
    var master = await getHlsMasterUrl(api, url, trace);
    if (master) return { url: master, headers: null };
  }
  // Nothing playable came out of this source.
  noteBotGate(api, res.stderr);
  // Probe only HERE, not at the
  // classification above: for video the HLS master often rescues the resolve,
  // and diagnosing a failure that then succeeded would be noise.
  maybeDeepDiagnostics(api, url, res.stderr, trace);
  return null;
}

// Pure: the master manifest URL of the best (last) m3u8 format, or null.
function pickHlsMaster(formats) {
  if (!formats || !formats.length) return null;
  for (var i = formats.length - 1; i >= 0; i--) {
    var f = formats[i];
    if (f && typeof f.protocol === "string" && f.protocol.indexOf("m3u8") === 0 && isHttpUrl(f.manifest_url)) {
      return f.manifest_url;
    }
  }
  return null;
}

async function getHlsMasterUrl(api, url, trace) {
  var args = ["--no-warnings", "--no-playlist", "--skip-download", "--print", "%(formats)j", url];
  var settle = traceStep(trace, "HLS master lookup (no muxed stream)");
  try {
    var res = await execLogged(api, trace, "formats-dump", args, { cwd: null });
    if (res.exitCode !== 0 || !res.stdout) { settle("no formats returned", "warn"); return null; }
    var formats = JSON.parse(res.stdout.split("\n")[0]);
    // This is a failure path by definition, so the full table earns its lines:
    // it is the one place that can show a source publishes only split DASH/HLS
    // streams rather than the muxed one the selector asked for.
    traceLog(trace, "info", "formats for " + url + "\n" + summarizeFormats(formats, 0));
    var master = pickHlsMaster(formats);
    settle(master ? "no muxed stream — using master playlist " + master : "no m3u8 master published",
      master ? "info" : "warn");
    return master;
  } catch (e) {
    settle("lookup failed — " + errText(e), "warn");
    return null;
  }
}

// Pure: map a yt-dlp `--dump-json` formats array to the host's StreamCandidate
// menu. The host's selectStream picks per its active engine — the native mpv
// engine pairs a hi-res video-only stream with a separate audio-only stream;
// the browser engine takes a self-contained muxed stream. `maxHeight` (0 = no
// cap) drops video/muxed streams taller than the user's setting. Exported for
// tests.
function candidatesFromFormats(formats, maxHeight) {
  if (!formats || !formats.length) return [];
  var out = [];
  for (var i = 0; i < formats.length; i++) {
    var f = formats[i];
    if (!f || !isHttpUrl(f.url)) continue;
    var hasV = f.vcodec && f.vcodec !== "none";
    var hasA = f.acodec && f.acodec !== "none";
    var kind = hasV && hasA ? "muxed" : hasV ? "video" : hasA ? "audio" : null;
    if (!kind) continue;
    var height = typeof f.height === "number" ? f.height : undefined;
    if (kind !== "audio" && maxHeight > 0 && height && height > maxHeight) continue;
    var c = { url: f.url, kind: kind };
    if (height) c.height = height;
    if (f.ext) c.container = f.ext;
    if (hasV) c.vcodec = f.vcodec;
    if (hasA) c.acodec = f.acodec;
    if (typeof f.tbr === "number") c.tbr = f.tbr;
    if (f.http_headers && typeof f.http_headers === "object") c.headers = f.http_headers;
    out.push(c);
  }
  // Sources with no progressive muxed stream (e.g. Reddit) still need a
  // self-contained option for the browser engine — the HLS master carries the
  // renditions + audio group in one URL. Add it as a muxed candidate.
  var hasMuxed = out.some(function (c) { return c.kind === "muxed"; });
  if (!hasMuxed) {
    var master = pickHlsMaster(formats);
    if (master) out.push({ url: master, kind: "muxed", container: "m3u8" });
  }
  return out;
}

// Pure: the self-contained stream from a candidate menu — what the host's
// `StreamResolveResult.url` has to be, since that field predates candidates and
// is still what an older host (or the browser engine) plays. Prefers a
// browser-safe muxed mp4, then any muxed, and only then a bare video stream,
// which is the last resort precisely because it has no audio: it is better than
// failing the resolve outright, but every caller that can should be picking from
// the candidate list instead. Null when the menu holds nothing self-contained.
// Exported for tests.
function selfContainedUrl(candidates) {
  if (!candidates || !candidates.length) return null;
  var muxed = [], anyVideo = null;
  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i];
    if (c.kind === "muxed") muxed.push(c);
    else if (c.kind === "video" && !anyVideo) anyVideo = c;
  }
  for (var j = 0; j < muxed.length; j++) {
    if (muxed[j].container === "mp4") return muxed[j].url;
  }
  if (muxed.length) return muxed[0].url;
  return anyVideo ? anyVideo.url : null;
}

// ---------------------------------------------------------------------------
// Seek-preview storyboards
// ---------------------------------------------------------------------------

// Sheets to download for one track. YouTube publishes the same ~2-10s interval at
// every level and grows the SHEET COUNT instead of the interval, so a 3-hour video
// is 45 sheets at 160x90 but only 1 at 48x27. This caps the download; the picker
// trades tile size for staying under it. 16 is sized so sb1 (160x90, 25 tiles per
// sheet, ~35KB each) still qualifies for an hour-long video (~15 sheets at the 10s
// ceiling interval) — under the old cap of 8 those videos fell all the way to sb3.
var STORYBOARD_MAX_SHEETS = 16;
// Below this a tile is too small to read in the host's hover bubble (240px wide).
var STORYBOARD_MIN_TILE_W = 120;

// Pure: choose a storyboard level from a yt-dlp formats array and describe it in the
// host's `Storyboard` shape, with `sheets` still holding REMOTE urls (the caller
// downloads them). Returns null when the source publishes none — short clips often
// don't, which is not an error.
//
// yt-dlp exposes storyboards as `sb0`-`sb3` formats carrying `rows`, `columns` and a
// `fragments` array of sheet urls. The true tile interval is a fragment's duration
// divided by its tiles-per-sheet; `sb3` is special (always one 10x10 sheet, so its
// interval is duration/100 — an overview strip, useless on long videos).
function storyboardFromFormats(formats) {
  if (!formats || !formats.length) return null;
  var levels = [];
  for (var i = 0; i < formats.length; i++) {
    var f = formats[i];
    if (!f || typeof f.format_id !== "string" || f.format_id.indexOf("sb") !== 0) continue;
    var cols = f.columns, rows = f.rows;
    var frags = f.fragments;
    if (!cols || !rows || !frags || !frags.length) continue;
    var perSheet = cols * rows;
    var fragDur = typeof frags[0].duration === "number" ? frags[0].duration : 0;
    if (!(fragDur > 0)) continue;
    var urls = [];
    for (var j = 0; j < frags.length; j++) {
      if (frags[j] && isHttpUrl(frags[j].url)) urls.push(frags[j].url);
    }
    if (!urls.length) continue;
    levels.push({
      id: f.format_id,
      sheets: urls,
      cols: cols,
      rows: rows,
      count: perSheet * urls.length,
      tileW: f.width || 0,
      tileH: f.height || 0,
      startSecs: 0,
      intervalSecs: fragDur / perSheet
    });
  }
  if (!levels.length) return null;

  // Cheapest readable level within the sheet budget wins: fewest sheets among the
  // levels whose tiles read in the hover bubble (sb1 over sb0 — 240px from 160 is
  // fine, and sb0 costs 2-3x the bytes). When no readable level fits the budget
  // (very long videos), take the biggest tile that DOES fit — sb2's ~10s interval
  // still seeks, whereas sb3's duration/100 interval does not (111s/tile at 3h).
  // Only when nothing fits the budget at all does fewest-downloads win outright.
  var inBudget = levels.filter(function (l) { return l.sheets.length <= STORYBOARD_MAX_SHEETS; });
  var readable = inBudget.filter(function (l) { return l.tileW >= STORYBOARD_MIN_TILE_W; });
  if (readable.length) {
    readable.sort(function (a, b) {
      if (a.sheets.length !== b.sheets.length) return a.sheets.length - b.sheets.length;
      return b.tileW - a.tileW;
    });
    return readable[0];
  }
  if (inBudget.length) {
    inBudget.sort(function (a, b) {
      if (b.tileW !== a.tileW) return b.tileW - a.tileW;
      return a.sheets.length - b.sheets.length;
    });
    return inBudget[0];
  }
  var pool = levels.slice();
  pool.sort(function (a, b) { return a.sheets.length - b.sheets.length; });
  return pool[0];
}

// ---------------------------------------------------------------------------
// Storyboard descriptor cache
// ---------------------------------------------------------------------------
// The sheet BYTES have always been cached. What wasn't cached was the knowledge of
// what those bytes are — the grid, the tile size, the interval — so every play paid a
// full `yt-dlp -j` to rediscover it. Measured at ~12s on a dev machine, which is long
// enough that the host's resolve budget expired first and the filmstrip simply never
// appeared. Caching the descriptor makes a repeat play a couple of file checks.
var STORYBOARD_CACHE_KEY = "storyboardCache";
// Bounded so a heavy listener's cache can't grow forever. Entries are tiny (a grid
// plus at most STORYBOARD_MAX_SHEETS names), so this is a few tens of KB.
var STORYBOARD_CACHE_MAX = 200;
// Bump when the cached shape or the level picker changes, so entries written by an
// older build are ignored rather than replayed against new expectations.
// Deliberately NOT bumped for the sheet-budget raise / in-budget fallback: a v1
// entry (possibly a coarser level than the picker would choose today) is still a
// valid, working storyboard, and reusing it beats re-downloading every sheet.
var STORYBOARD_CACHE_VERSION = 1;

// Pure: insert `entry` under `stem`, dropping the oldest entries past `max`. Re-putting
// an existing stem refreshes it in place rather than adding a duplicate.
//
// `at` orders eviction, NOT expiry: a published storyboard never changes, so an entry
// is only ever stale because its sheet files are gone — which cachedStoryboard()
// detects directly rather than guessing at with a TTL.
function putStoryboardCache(map, stem, entry, max, at) {
  var next = {};
  var keys = Object.keys(map || {});
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] !== stem) next[keys[i]] = map[keys[i]];
  }
  next[stem] = Object.assign({}, entry, { at: at });

  var all = Object.keys(next);
  if (all.length <= max) return next;
  all.sort(function (a, b) { return (next[a].at || 0) - (next[b].at || 0); });
  for (var j = 0; j < all.length - max; j++) delete next[all[j]];
  return next;
}

async function readStoryboardCache(api) {
  try {
    var raw = await api.storage.get(STORYBOARD_CACHE_KEY);
    return raw && typeof raw === "object" ? raw : {};
  } catch (e) { return {}; }
}

// Rebuild a host descriptor from a cache entry, or null when there isn't a usable one.
// Sheet NAMES are cached, never the absolute paths: a path embeds the profile
// directory, which differs per profile and per machine, while the name is stable.
async function cachedStoryboard(api, stem) {
  var map = await readStoryboardCache(api);
  var hit = map[stem];
  if (!hit || hit.v !== STORYBOARD_CACHE_VERSION || !hit.names || !hit.names.length) return null;

  var local = [];
  for (var i = 0; i < hit.names.length; i++) {
    var segs = ["storyboards", hit.names[i]];
    try {
      // Self-heal. Plugin storage can be cleared independently of this map, and a
      // descriptor pointing at deleted files would render an empty filmstrip — worse
      // than no filmstrip, because nothing would ever retry.
      if (!(await api.storage.files.exists(segs))) return null;
      local.push(await api.storage.files.getPath(segs));
    } catch (e) { return null; }
  }
  return {
    sheets: local,
    cols: hit.cols,
    rows: hit.rows,
    count: hit.count,
    tileW: hit.tileW,
    tileH: hit.tileH,
    startSecs: hit.startSecs,
    intervalSecs: hit.intervalSecs
  };
}

async function writeStoryboardCache(api, stem, board, names) {
  try {
    var map = await readStoryboardCache(api);
    var entry = {
      v: STORYBOARD_CACHE_VERSION,
      names: names,
      cols: board.cols,
      rows: board.rows,
      count: board.count,
      tileW: board.tileW,
      tileH: board.tileH,
      startSecs: board.startSecs,
      intervalSecs: board.intervalSecs
    };
    await api.storage.set(
      STORYBOARD_CACHE_KEY,
      putStoryboardCache(map, stem, entry, STORYBOARD_CACHE_MAX, Date.now())
    );
  } catch (e) {
    // Non-fatal: the caller already holds a working storyboard, and failing to
    // remember it only costs the next play the discovery pass again.
    api.log("warn", "storyboard: cache write failed: " + (e && e.message ? e.message : e), "ytdlp");
  }
}

// Fetch a source's storyboard and cache the SHEET BYTES under plugin storage.
// Caching the bytes rather than the urls is essential: YouTube signs storyboard urls
// with a short-lived `sqp` parameter while the images themselves never change, so a
// cached url is dead within hours and cached pixels last forever.
async function resolveStoryboard(api, url, refId) {
  var stem = cacheStem(refId || url);

  // Short-circuit the entire discovery pass when we already know this source.
  var cached = await cachedStoryboard(api, stem);
  if (cached) return cached;

  var args = ["-j", "--no-warnings", "--no-playlist", url];
  var res;
  // No trace: a storyboard is its own host callback, not part of a resolve.
  // It still goes through execLogged so every yt-dlp invocation the plugin makes
  // shows up in the log with its exit code and duration — this one runs against
  // a 10 s host timeout, so how long it took is the whole diagnosis.
  try { res = await execLogged(api, null, "storyboard", args, { cwd: null }); }
  catch (e) { api.log("warn", "storyboard: yt-dlp exec failed: " + errText(e), "ytdlp"); return null; }
  if (res.exitCode !== 0 || !res.stdout) return null; // background work: execLogged logged it, no notice

  var board;
  try {
    var info = JSON.parse(res.stdout.split("\n")[0]);
    board = storyboardFromFormats(info.formats || []);
  } catch (e) {
    api.log("warn", "storyboard: parse failed: " + (e && e.message ? e.message : e), "ytdlp");
    return null;
  }
  // Deliberately NOT cached as a negative. A miss here can be transient — a bot gate,
  // a network blip — and a sticky negative would mean this source never gets a
  // filmstrip again. The cost of retrying is one discovery pass.
  if (!board) { api.log("info", "No storyboard published for " + url, "ytdlp"); return null; }

  var local = [];
  var names = [];
  for (var i = 0; i < board.sheets.length; i++) {
    var name = stem + "-sb" + i + ".jpg";
    var segs = ["storyboards", name];
    try {
      if (!(await api.storage.files.exists(segs))) {
        // Hosts before the `init` argument ignore it and send their default.
        await api.storage.files.download(segs, board.sheets[i], withClientUserAgent());
      }
      local.push(await api.storage.files.getPath(segs));
      names.push(name);
    } catch (e) {
      api.log("warn", "storyboard: sheet " + i + " failed: " + (e && e.message ? e.message : e), "ytdlp");
      return null; // a partial sheet set would mis-address later tiles
    }
  }

  // Only after every sheet landed — a half-written entry would be a cache hit that
  // resolves to a broken strip.
  await writeStoryboardCache(api, stem, board, names);
  api.log("info", "Storyboard " + board.id + " for " + url + ": " + board.count +
    " tiles, " + local.length + " sheet(s), every " + board.intervalSecs.toFixed(1) + "s", "ytdlp");
  return {
    sheets: local,
    cols: board.cols,
    rows: board.rows,
    count: board.count,
    tileW: board.tileW,
    tileH: board.tileH,
    startSecs: board.startSecs,
    intervalSecs: board.intervalSecs
  };
}

// Enumerate a source's streams as a StreamCandidate menu via ONE `yt-dlp -j`
// call (formats carry directly-usable URLs). Returns [] on any failure so the
// caller can fall back to the single-stream muxed path.
//
// A bot check is retried (execGateRetry), because giving up on the list costs the
// user the picture (the muxed fallback is 360p on YouTube). If it is still
// refused, `trace.formatsGated` tells the caller why.
async function enumerateFormats(api, url, maxHeight, trace) {
  var args = ["-j", "--no-warnings", "--no-playlist", url];
  var settle = traceStep(trace, "enumerate formats");
  var res;
  try {
    res = await execGateRetry(api, trace, "formats-json", args);
  }
  catch (e) {
    settle("exec failed — " + errText(e), "warn");
    return [];
  }
  if (res.exitCode !== 0 || !res.stdout) {
    settle("no format list (exit " + res.exitCode + ")", "warn");
    if (trace && isBotGate(res.stderr)) trace.formatsGated = true;
    return [];
  }
  try {
    var info = JSON.parse(res.stdout.split("\n")[0]);
    rememberInfo(url, info, Date.now());
    var formats = info.formats || [];
    // The full table, from data this extraction already returned. It is the only
    // record of what the source OFFERED, as opposed to what we ended up playing
    // — without it a disappointing result can't be told apart from a source that
    // never published anything better.
    traceLog(trace, "info", "formats for " + url + "\n" + summarizeFormats(formats, maxHeight || 0));
    var candidates = candidatesFromFormats(formats, maxHeight || 0);
    settle(summarizeCandidates(candidates), candidates.length ? "info" : "warn");
  } catch (e) {
    settle("parse failed — " + errText(e), "warn");
    return [];
  }
  // Same release gate as the direct path: these URLs are fetched by mpv the
  // moment the host picks one.
  if (candidates.length) await waitForStreamRelease(offeredAvailableAt(formats, candidates), trace);
  return candidates;
}

// Download the source media to cache/<stem>.<ext>. audio: bestaudio; video:
// bestvideo+bestaudio merged (needs ffmpeg) into an .mp4, or .mkv when the source
// has no H.264/AAC pair — see videoFormatSelector. Returns the file path or null.
async function downloadToCache(api, url, isVideo, trace) {
  var stem = cacheStem(url, isVideo);
  var cacheSettle = traceStep(trace, "cache lookup");
  var cached = await findCachedDownload(api, stem);
  if (cached) {
    cacheSettle("hit — " + cached);
    return cached;
  }
  cacheSettle("miss (" + stem + ")");

  var cacheDir = await ensureDir(api, "cache");
  if (!cacheDir) { api.log("error", "Cache dir unavailable — cannot download", "ytdlp"); return null; }
  var args, selector;
  if (isVideo) {
    // "Download then play" honors the streaming resolution cap.
    selector = videoFormatSelector(maxVideoHeight);
    args = ["-f", selector, "--merge-output-format", MERGE_CONTAINERS];
  } else {
    selector = "bestaudio[ext=m4a]/bestaudio";
    args = ["-f", selector];
  }
  args = args.concat([
    "--no-warnings", "--quiet", "--no-simulate", "--no-playlist",
    // Same reasoning as buildDownloadArgs: the selector is a fallback chain and
    // only yt-dlp can say which tier it landed on.
    "--print", CHOSEN_FMT_PRINT,
    "--print", "after_move:filepath",
    "-P", cacheDir, "-o", stem + ".%(ext)s", url
  ]);
  var settle = traceStep(trace, "download to cache (selector " + selector + ")");
  var filePath = null;
  try {
    var res = await execDownload(api, trace, "download attempt 1", args, { cwd: null });
    if (res.exitCode !== 0 && isMediaForbidden(res.stderr)) {
      // Transient PO-token/SABR gate on the minted URLs — a fresh extraction
      // often passes (same retry as downloadForDownload).
      logLine(api, trace, "warn", "HTTP 403 on media download — retrying with a fresh extraction");
      res = await execDownload(api, trace, "download attempt 2 (403 retry)", args, { cwd: null });
    }
    if (res.exitCode !== 0) {
      settle("failed (exit " + res.exitCode + ") — " + stderrGist(res.stderr), "warn");
      // The gist above is the headline; this is the whole of yt-dlp's stderr,
      // which is what a bug report actually needs.
      logLine(api, trace, "error", "yt-dlp download stderr:\n" + (res.stderr || "").trim());
      await logExtractionDiagnostics(api, url, trace);
      return null;
    }
    // stdout now carries the chosen-format line as well as the path, so take the
    // LAST non-empty line rather than the whole of stdout.
    var outLines = (res.stdout || "").split("\n").filter(function (l) { return l.trim(); });
    var tail = outLines.length ? outLines[outLines.length - 1].trim() : "";
    filePath = looksLikePath(tail) ? tail : null;
  } catch (e) {
    settle("exec failed — " + errText(e), "warn");
    return null;
  }
  if (!filePath) {
    settle("exit 0 but no file — likely SABR/PO-token", "warn");
    await logExtractionDiagnostics(api, url, trace);
    return null;
  }
  settle("saved " + filePath + " — " + describeChosenFormat(parseChosenFormat(res.stdout)));
  return filePath;
}

// Protect a just-produced cache file from eviction while `work` runs, then
// mark it as the most-recent source and schedule cleanup.
async function withCacheProtection(api, filePath, work) {
  var name = basename(filePath);
  inFlightFiles[name] = (inFlightFiles[name] || 0) + 1;
  try {
    return await work();
  } finally {
    lastSourceFile = name;
    inFlightFiles[name]--;
    if (inFlightFiles[name] <= 0) delete inFlightFiles[name];
    scheduleCleanup(api).catch(function (e) { api.log("warn", "Cache cleanup failed: " + (e && e.message ? e.message : e), "ytdlp"); });
  }
}

// ---- Sources whose streams the site refuses --------------------------------
// Some uploads have every stream URL refused (HTTP 403) however often it is
// minted — YouTube binding its PO token to the video id is one cause — while
// the browser plays them fine. A fresh URL can't help there, so the host's
// retries used to replay the same upload three times and give up. A refused
// source is remembered for a while: the metadata resolver moves on to the next
// search result, and nothing serves a cached URL of it.
var REFUSED_SOURCE_TTL_MS = 30 * 60 * 1000;
var REFUSED_SOURCE_MAX = 100;
var refusedSources = {};

// Pure over the table; exported for tests.
function isRefusedSource(table, url, now) {
  var at = table[url];
  return at != null && now - at < REFUSED_SOURCE_TTL_MS;
}

function markRefusedSource(table, url, now) {
  table[url] = now;
  var keys = Object.keys(table);
  if (keys.length <= REFUSED_SOURCE_MAX) return;
  keys.sort(function (a, b) { return table[a] - table[b]; });
  for (var i = 0; i < keys.length - REFUSED_SOURCE_MAX; i++) delete table[keys[i]];
}

// What a probe's status says about the stream: "refused" only for an answer
// that a new URL of the same source won't change. Anything else (a timeout, a
// 5xx, a network error) proves nothing, and the stream is handed over as it
// always was. Pure; exported for tests.
function probeVerdict(status) {
  if (status === 200 || status === 206) return "ok";
  if (status === 401 || status === 403 || status === 410) return "refused";
  return "unknown";
}

var STREAM_PROBE_TIMEOUT_MS = 8000;

// Ask for the stream's first byte, with the headers the engine will send.
// Every newly minted URL is checked, a first play included. Handing over an
// unchecked one cost more than the request: the host stops the track that is
// playing to load it, so a refused URL meant the music cut out at once and
// stayed silent through the retry's whole re-resolve (30s+ when the next
// uploads were refused too). Checked here, the playing track carries on while
// we move to the next upload. A URL served from the cache isn't checked again,
// because it was checked when it was minted.
async function probeStream(api, streamUrl, headers, trace) {
  if (!api.network || typeof api.network.fetch !== "function") return "unknown";
  var settle = traceStep(trace, "check the stream answers");
  var h = {};
  if (headers) for (var k in headers) if (Object.prototype.hasOwnProperty.call(headers, k)) h[k] = headers[k];
  h.Range = "bytes=0-0";
  try {
    var resp = await api.network.fetch(streamUrl, { method: "GET", headers: h, timeoutMs: STREAM_PROBE_TIMEOUT_MS });
    var verdict = probeVerdict(resp.status);
    settle("HTTP " + resp.status + (verdict === "refused" ? " — the site refuses this upload's streams" : ""),
      verdict === "refused" ? "warn" : "info");
    return verdict;
  } catch (e) {
    settle("no answer (" + errText(e) + ") — handing the stream over anyway", "warn");
    return "unknown";
  }
}

// Resolve a source URL to a PLAYABLE url. Returns { url, downloaded, headers }
// or null. It can also return { refused: true }: the newly minted URL was
// refused, so the source is marked refused and not cached, and the caller
// should try another source or give up. `headers` is set only for a direct stream (a downloaded file needs
// none) and only when the source asked for some.
//
// "stream" mode returns a direct URL only — it does NOT fall back to downloading
// on failure. A download of the same source doesn't fix a codec the engine can't
// play (that's the mpv engine's job), and downloading the whole file first is
// slow; so a direct-stream failure fails cleanly and the host surfaces an error.
// Users who want the reliability of a local copy pick "Download then play".
async function resolvePlayable(api, url, isVideo, fresh, trace) {
  if (playbackMode === "stream") {
    // Keyed per (source, kind) exactly like the download cache: the two format
    // selectors differ, so an audio resolve must never serve a video's URL.
    var key = cacheStem(url, isVideo);
    // `fresh` = the host is retrying because what we last handed it wouldn't
    // play. A signed URL that has been refused stays refused, so the remembered
    // one is worse than useless here: serving it would burn the retry and make
    // the failure look permanent. Drop it and mint a new one.
    // A refused source's remembered URL is refused too: the host gave up on it
    // without telling us, and serving it on the next play replayed the failure.
    var refused = isRefusedSource(refusedSources, url, Date.now());
    if (fresh || refused) delete streamUrlCache[key];
    var cacheSettle = traceStep(trace, "signed-URL cache" + (fresh ? " (dropped: host asked for a fresh URL)"
      : refused ? " (dropped: this source's streams were refused)" : ""));
    var hit = cacheGet(streamUrlCache, key, Date.now());
    if (hit) {
      cacheSettle("hit — streaming the remembered URL, no yt-dlp call");
      // A preload can cache a URL seconds before the play asks for it again —
      // still inside its release wait.
      await waitForStreamRelease(hit.availableAt, trace);
      return { url: hit.url, downloaded: false, headers: hit.headers, height: hit.height || null };
    }
    cacheSettle("miss");
    var direct = await getDirectUrl(api, url, isVideo, trace);
    if (direct && direct.url) {
      // Every newly minted URL is checked before it is handed over (see
      // probeStream). A known-refused source plays again as soon as the site
      // serves it. Probe after the release wait, because before it YouTube
      // refuses with the same 403 a refused source gets.
      await waitForStreamRelease(direct.availableAt, trace);
      var verdict = await probeStream(api, direct.url, direct.headers, trace);
      if (verdict === "refused") {
        markRefusedSource(refusedSources, url, Date.now());
        logLine(api, trace, "warn", "URL refused — not caching it; " + url + " is skipped for "
          + Math.round(REFUSED_SOURCE_TTL_MS / 60000) + " min");
        return { refused: true };
      }
      if (verdict === "ok") delete refusedSources[url];
      var expiresAt = streamUrlExpiry(direct.url, Date.now());
      // null = the URL is already near its own deadline, so caching it would
      // only guarantee a dead hit later. Play it now, resolve again next time.
      if (expiresAt) {
        cachePut(streamUrlCache, key, { url: direct.url, headers: direct.headers || null, availableAt: direct.availableAt || null, height: direct.height || null }, expiresAt, CACHE_MAX_ENTRIES);
      }
      await waitForStreamRelease(direct.availableAt, trace);
      logLine(api, trace, "info", "signed URL " + (expiresAt
        ? "cached until it expires in " + Math.round((expiresAt - Date.now()) / 60000) + " min"
        : "not cached — already near its own expiry"));
      return { url: direct.url, downloaded: false, headers: direct.headers || null, height: direct.height || null };
    }
    logLine(api, trace, "warn", "direct stream unavailable: " + url);
    return null;
  }
  // "download" mode: fetch a local copy (browser-friendly m4a / merged mp4).
  var filePath = await downloadToCache(api, url, isVideo, trace);
  if (!filePath) return null;
  return { url: "file://" + filePath, downloaded: true, filePath: filePath };
}

// Turn a resolvePlayable result into what onResolveStreamByUri should return.
//
// A bare URL string is the simpler half of that contract and stays the answer
// whenever the stream needs no headers. When it DOES, a candidate list is the
// only shape that can carry them (`StreamCandidate.headers`) — so wrap the one
// stream yt-dlp already picked in a single-element list rather than enumerating
// every format and handing selection to the host. Enumerating would change
// WHICH stream plays; this is a headers fix, not a quality change.
//
// `kind` follows what was asked for: `muxed` for video (splitting video from
// audio is the externalAudio path's job, not this one), `audio` otherwise.
// Container and codecs are deliberately absent — we never measured them here,
// and with a single candidate they'd only feed a browser-safe preference that
// has nothing to choose between.
//
// Downloads ("download then play") and the HLS-master fallback both come back
// headerless, so both keep returning a plain URL exactly as before.
// Pure; exported for tests.
// `sourceUrl` is the source WEBPAGE (the watch URL), not the stream — it is what
// the host's source panel shows and what its "Open on yt-dlp" button opens. A
// ytdlp:// track would otherwise be attributed by its own URI, which is the
// percent-encoded webpage URL behind a scheme: unreadable, and not something the
// host can hand to a browser. Reporting it needs the object form, so this no
// longer returns a bare URL string even when there are no headers — the host
// treats a one-candidate list identically (see its selectStream), and older
// hosts, which have always accepted `{ candidates }`, simply ignore the extra
// field.
function streamUriResult(playable, isVideo, sourceUrl) {
  if (!playable || !playable.url) return null;
  var candidate = { url: playable.url, kind: isVideo ? "muxed" : "audio" };
  if (playable.headers) candidate.headers = playable.headers;
  var result = { candidates: [candidate] };
  if (sourceUrl) result.sourceUrl = sourceUrl;
  return result;
}

// Produce the host download-resolve result for a source URL + chosen format.
// Always downloads locally so yt-dlp can embed tags (using its rich metadata)
// into a correctly-named file. `caller` carries any AUTHORITATIVE
// metadata the host already has (e.g. a library track's real title/artist/album),
// which overrides yt-dlp's guesses; when absent, yt-dlp's own metadata is used.
// Throws (via downloadForDownload) with a user-facing reason on failure.
// ---- What the download window is shown before it downloads ----------------
// The fallback stream resolver's recent picks, per song: the download window
// offers the upload the user just heard or watched instead of searching again,
// which could rank a different one first. Session memory, bounded.
var RECENT_PICK_TTL_MS = 6 * 60 * 60 * 1000;
var RECENT_PICK_MAX = 60;
var recentPicks = {};

// Same song, whatever the case or accents. Pure; exported for tests.
function pickKey(title, artistName, video) {
  function norm(v) {
    var t = String(v || "").toLowerCase();
    if (t.normalize) t = t.normalize("NFKD").replace(/[̀-ͯ]/g, "");
    return t.replace(/\s+/g, " ").trim();
  }
  return norm(title) + "\u0001" + norm(artistName) + "\u0001" + (video ? "v" : "a");
}

function rememberPick(title, artistName, cand, video, now) {
  if (!cand || !cand.url) return;
  recentPicks[pickKey(title, artistName, video)] = { cand: cand, video: !!video, at: now };
  var keys = Object.keys(recentPicks);
  if (keys.length <= RECENT_PICK_MAX) return;
  keys.sort(function (a, b) { return recentPicks[a].at - recentPicks[b].at; });
  for (var i = 0; i < keys.length - RECENT_PICK_MAX; i++) delete recentPicks[keys[i]];
}

// The pick of the kind asked for first, else the other kind. Pure over the
// table; exported for tests.
function recallPick(table, title, artistName, video, now) {
  var kinds = video ? [true, false] : [false, true];
  for (var i = 0; i < kinds.length; i++) {
    var hit = table[pickKey(title, artistName, kinds[i])];
    if (hit && now - hit.at < RECENT_PICK_TTL_MS) return hit;
  }
  return null;
}

// One video's yt-dlp info (`-j`), cached briefly: the preview reads it and a
// video play has usually just fetched it (enumerateFormats). Only what the
// preview reads is kept — a YouTube `-j` runs to a megabyte, most of it signed
// URLs and per-format detail — and the cache is bounded like the others.
var INFO_CACHE_TTL_MS = 10 * 60 * 1000;
var INFO_CACHE_MAX = 20;
var infoCache = {};

// Pure: the slice of a `-j` info dict the preview uses. Exported for tests.
function slimInfo(info) {
  var formats = [];
  var src = (info && info.formats) || [];
  for (var i = 0; i < src.length; i++) {
    var f = src[i] || {};
    formats.push({ vcodec: f.vcodec, acodec: f.acodec, height: f.height, abr: f.abr, tbr: f.tbr });
  }
  return {
    title: info.title, uploader: info.uploader, channel: info.channel,
    duration: info.duration, thumbnail: info.thumbnail, formats: formats
  };
}

function rememberInfo(url, info, now) {
  var slim = slimInfo(info);
  cachePut(infoCache, url, slim, now + INFO_CACHE_TTL_MS, INFO_CACHE_MAX);
  return slim;
}

async function fetchVideoInfo(api, url, trace) {
  var hit = cacheGet(infoCache, url, Date.now());
  if (hit) return hit;
  var res = await execGateRetry(api, trace, "info-json", ["-j", "--no-warnings", "--no-playlist", url]);
  if (res.exitCode !== 0 || !res.stdout) {
    noteBotGate(api, res.stderr);
    throw new Error(await withOutdatedHint(api, classifyYtdlpError(res.stderr)));
  }
  var info = JSON.parse(res.stdout.split("\n")[0]);
  return rememberInfo(url, info, Date.now());
}

// Answer the host's download preview: which upload a download would fetch,
// and the qualities that upload really has. Throws a user-facing reason.
async function previewDownload(api, req) {
  await ensureToolStatus(api);
  if (!ytDlpVersion) return null;
  var url = null, note = null, cand = null;
  var isVideo = !!req.isVideo;
  var trace = startTrace(api, "download preview",
    (req.uri || req.title || "") + (req.artistName ? " — " + req.artistName : ""),
    currentContext({ preferVideo: isVideo }));
  try {
    if (req.uri && req.uri.indexOf("ytdlp://") === 0) {
      var ref = decodeRef(req.uri.substring("ytdlp://".length));
      if (ref) url = ref.url;
    } else if (req.uri && req.uri.indexOf("youtube://") === 0) {
      var yid = req.uri.substring("youtube://".length);
      if (YT_ID_RE.test(yid)) url = youtubeWatchUrl(yid);
    } else if (!req.uri && req.title) {
      var title = stripRemasterSuffix(req.title);
      var played = recallPick(recentPicks, title, req.artistName, isVideo, Date.now());
      if (played) {
        cand = played.cand;
        note = played.video ? "The same video you just watched" : "The same upload you just listened to";
      } else {
        cand = await searchByMetadata(api, title, req.artistName, req.durationSecs, isVideo ? "video" : "audio", trace);
      }
      if (cand) url = cand.url;
    }
    if (!url) { traceDone(trace, "nothing to preview", "warn"); return null; }
    var info = await fetchVideoInfo(api, url, trace);
    var match = {
      id: encodeRef(url),
      title: info.title || (cand && cand.title) || url,
      artistName: info.uploader || info.channel || (cand && cand.uploader) || null,
      durationSecs: info.duration != null ? info.duration : (cand && cand.durationSecs != null ? cand.durationSecs : null),
      coverUrl: thumbFor(url, info.thumbnail || (cand && cand.thumbnail))
    };
    var qualities = qualityOptionsForFormats(info.formats || [], !!ffmpegVersion);
    traceDone(trace, "would download " + url);
    return { match: match, note: note, qualities: qualities };
  } catch (e) {
    traceDone(trace, "failed — " + errText(e), "warn");
    throw e;
  }
}

async function resolveDownload(api, url, format, caller, trace) {
  var fmt = format || "original";
  var vf = parseVideoFormat(fmt);
  var isVideo = vf.isVideo;
  var audioFormat = null;
  if (!isVideo && TRANSCODE_FORMATS[fmt]) {
    if (ffmpegVersion) audioFormat = fmt;
    else logLine(api, trace, "warn", "ffmpeg missing — downloading original audio instead of " + fmt);
  }
  if (!trace) {
    trace = startTrace(api, "download resolve", url + " as " + fmt,
      currentContext({ preferVideo: isVideo, maxHeight: isVideo ? vf.maxHeight : 0 }));
  }

  var dl;
  try {
    dl = await downloadForDownload(api, url, { video: isVideo, audioFormat: audioFormat, maxHeight: vf.maxHeight }, trace);
  } catch (e) {
    // The reason itself is already logged by the step that produced it; this
    // only closes the trace, so a reader can see the resolve ended here rather
    // than trailing off mid-way.
    var msg = errText(e);
    if (msg.trim() === "Cancelled") trace.cancelled = true;
    traceDone(trace, msg.trim() === "Cancelled" ? "cancelled by the user" : "failed — " + msg,
      msg.trim() === "Cancelled" ? "info" : "warn");
    throw e;
  }
  // Rich metadata from yt-dlp (printed by the download run itself);
  // caller-supplied fields win.
  var meta = dl.meta || {};
  var md = {};
  md.title = (caller && caller.title) || meta.title || url;
  var artist = (caller && caller.artist) || meta.artist;
  if (artist) md.artist = artist;
  var album = (caller && caller.album) || meta.album;
  if (album) md.album = album;
  if (meta.year) md.year = meta.year;

  traceDone(trace, "downloaded " + dl.filePath + " (" + fmt + ")");
  // `quality` is shown by the host's download modal (hosts that predate it
  // ignore the field).
  var quality = describeDownloadQuality(dl.chosen,
    { video: isVideo, maxHeight: isVideo ? vf.maxHeight : 0, audioFormat: audioFormat });
  return await withCacheProtection(api, dl.filePath, function () {
    return { url: "file://" + dl.filePath, headers: null, ext: extOf(dl.filePath) || undefined, metadata: md, quality: quality };
  });
}

// How many further uploads one fallback resolve tries after a refused one. Each
// costs a stream extraction (~6–12s) and the host gives a resolver 60s.
var MAX_REFUSED_ALTERNATES = 2;

// One pass of the metadata fallback resolver over one search result: the
// host's answer, null (no stream — don't try another upload), or
// { refused: true } (the site refuses this upload's streams — try another).
async function resolveFallbackCandidate(api, cand, title, artistName, preferVideo, opts, fresh, trace) {
  if (preferVideo) {
    // The host can merge a separate audio track (native mpv engine): hand it
    // the whole menu so it can pair a hi-res video-only stream with an
    // audio-only one. Without this the answer is whatever `getDirectUrl`
    // finds with `best[ext=mp4]/best` — a MUXED stream — and YouTube's only
    // muxed format is itag 18 at 360p, so "Watch YouTube video" was capped
    // there on every engine no matter how good the source was.
    if (opts && opts.externalAudio && playbackMode === "stream") {
      var menu = await enumerateFormats(api, cand.url, maxVideoHeight, trace);
      var selfContained = selfContainedUrl(menu);
      if (menu.length && selfContained) {
        // The menu isn't cached, so it is new on every resolve. Check one of its
        // streams before handing over the whole menu (see probeStream).
        if (await probeStream(api, selfContained, menuHeadersFor(menu, selfContained), trace) === "refused") {
          markRefusedSource(refusedSources, cand.url, Date.now());
          return { refused: true };
        }
        rememberPick(title, artistName, cand, true, Date.now());
        traceDone(trace, "candidate menu of " + menu.length + " (host picks per its engine)");
        return { url: selfContained, candidates: menu, label: "yt-dlp (video)", sourceUrl: cand.url, video: true };
      }
      traceLog(trace, "warn", "no usable candidates — falling back to a single muxed stream");
    }
    var vid = await resolvePlayable(api, cand.url, true, fresh, trace);
    if (vid && vid.refused) return vid;
    // `headers` rides along so the host can hand them to mpv: a signed CDN
    // URL is often bound to the User-Agent that minted it, and this path
    // (unlike the by-URI candidate list) has no other way to carry them.
    if (vid) {
      rememberPick(title, artistName, cand, true, Date.now());
      noteReducedQuality(api, trace, vid);
      traceDone(trace, "single video stream" + (vid.downloaded ? " (downloaded)" : ""));
      return { url: vid.url, label: "yt-dlp (video)", sourceUrl: cand.url, video: true, headers: vid.headers || undefined };
    }
    traceLog(trace, "warn", "no video stream — falling back to audio");
  }
  var playable = await resolvePlayable(api, cand.url, false, fresh, trace);
  if (playable && playable.refused) return playable;
  if (!playable) { traceDone(trace, "no playable stream", "warn"); return null; }
  // So a download of this song offers this upload rather than re-searching
  // — only once it gave a stream, and as the kind it really played.
  rememberPick(title, artistName, cand, false, Date.now());
  traceDone(trace, "audio stream" + (playable.downloaded ? " (downloaded)" : ""));
  return { url: playable.url, label: "yt-dlp", sourceUrl: cand.url, headers: playable.headers || undefined };
}

// The headers of the menu entry whose URL is `url`. Pure; exported for tests.
function menuHeadersFor(menu, url) {
  for (var i = 0; i < menu.length; i++) if (menu[i].url === url) return menu[i].headers || null;
  return null;
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------
async function activate(api) {
  lastViewHeader = null; // the host drops runtime header state on reload
  var stored = await Promise.all([
    api.storage.get("cacheMaxMb"),
    api.storage.get("playbackMode"),
    api.storage.get("searchSource"),
    api.storage.get("resolverSource"),
    api.storage.get("maxVideoHeight"),
    api.storage.get("debugScoring"),
    api.storage.get("scoringAudio"),
    api.storage.get("scoringVideo"),
    api.storage.get("webIndexersDisabled"),
    api.storage.get("customWebIndexers")
  ]);
  if (stored[0] != null && typeof stored[0] === "number") cacheMaxMb = stored[0];
  if (stored[1] === "download" || stored[1] === "stream") playbackMode = stored[1];
  if (stored[2] && SOURCES[stored[2]]) searchSource = stored[2];
  if (stored[3] && SOURCES[stored[3]]) resolverSource = stored[3];
  if (stored[4] != null && typeof stored[4] === "number") maxVideoHeight = stored[4];
  if (stored[5] === true) debugScoring = true;
  // Scoring profiles: stored values merged over the defaults (missing/new keys
  // keep their default), so tuning survives restarts and future param additions.
  scoringAudio = normalizeProfile("audio", stored[6]);
  scoringVideo = normalizeProfile("video", stored[7]);
  // Web indexers: the user's disables and pasted definitions. Customs were
  // validated at paste time; trusted as stored (same contract as qBittorrent's).
  if (stored[8] && typeof stored[8] === "object") webIndexersDisabled = stored[8];
  if (Object.prototype.toString.call(stored[9]) === "[object Array]") customWebIndexers = stored[9];

  await loadSignInStatus(api);

  // Startup cleanup: wipe transcoded temp files; keep cached source downloads.
  scheduleCleanup(api, true).catch(function (e) { api.log("warn", "Startup cache cleanup failed: " + (e && e.message ? e.message : e), "ytdlp"); });

  // ---- Playback: metadata fallback resolver (the "youtube-fallback" role) ----
  // Honors the host's advisory `preferVideo` hint: when set, resolve a video
  // stream and flag the result `video: true` so the host plays it in the theater;
  // fall back to audio when no video is available. Without the hint (or on
  // fallback) it returns audio exactly as before.
  api.playback.onStreamResolve("ytdlp-fallback", async function (title, artistName, albumName, durationSecs, opts) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) { api.log("warn", "Stream resolve skipped — yt-dlp not available", "ytdlp"); return null; }
    title = stripRemasterSuffix(title);
    var preferVideo = !!(opts && opts.preferVideo);
    var fresh = !!(opts && opts.fresh);
    var trace = startTrace(api, "stream resolve by metadata",
      title + (artistName ? " — " + artistName : "") + (durationSecs != null ? " (" + Math.round(durationSecs) + "s)" : ""),
      currentContext({ preferVideo: preferVideo, externalAudio: !!(opts && opts.externalAudio), fresh: fresh }),
      opts && opts.signal);
    try {
      // Each pass takes the best upload not known to be refused. A pass ends in
      // a stream, in nothing (no match / no stream — final), or in a refusal:
      // the source is then marked and the next pass takes the next search
      // result, which the search cache answers without another yt-dlp run. Every
      // newly minted URL is checked, whichever pass minted it.
      for (var pass = 0; pass <= MAX_REFUSED_ALTERNATES; pass++) {
        // preferVideo → rank with the VIDEO profile (official MV / VEVO); plain
        // audio playback → the AUDIO profile (clean official-audio / Topic).
        var cand = await searchByMetadata(api, title, artistName, durationSecs, preferVideo ? "video" : "audio",
          trace, { skipRefused: true });
        if (!cand) {
          traceDone(trace, pass ? "every upload found was refused" : "no match for “" + title + "”", "warn");
          return null;
        }
        var answer = await resolveFallbackCandidate(api, cand, title, artistName, preferVideo, opts, fresh, trace);
        if (!answer || !answer.refused) return answer;
        traceLog(trace, "warn", "trying the next search result");
      }
      traceDone(trace, "gave up after " + (MAX_REFUSED_ALTERNATES + 1) + " refused uploads", "warn");
      return null;
    } catch (e) {
      if (!traceCancelledOrThrew(trace, "stream resolve", e)) {
        console.error("[ytdlp] stream resolve failed:", e, (e && e.stack) || "");
      }
      return null;
    }
  });

  // ---- Playback: ytdlp:// scheme resolver (exact source, audio or video) ----
  api.playback.onResolveStreamByUri("ytdlp", async function (id, quality, opts) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) { api.log("warn", "URI resolve skipped — yt-dlp not available", "ytdlp"); return null; }
    var ref = decodeRef(id);
    if (!ref) { api.log("warn", "URI resolve: bad ref " + id, "ytdlp"); return null; }
    // Which kind was asked for: the host's opts.video (the track's declared
    // kind / persisted format), or the legacy ".mp4" suffix still carried by
    // refs from pre-1.23.0 persisted queues. No `preferVideo` here — this is
    // the request itself, not a hint.
    var wantVideo = ref.isVideo || !!(opts && opts.video);
    var trace = startTrace(api, "stream resolve by uri", ref.url + (wantVideo ? " (video)" : " (audio)"),
      currentContext({ externalAudio: !!(opts && opts.externalAudio), fresh: !!(opts && opts.fresh) }),
      opts && opts.signal);
    try {
      // The host can attach a separate audio track (native mpv engine + video):
      // return the full candidate menu so it can pick a hi-res video-only +
      // audio-only pair. Only in "stream" mode — "download then play" already
      // fetches a full-res merged file below. On enumeration failure fall
      // through to the single muxed stream.
      if (wantVideo && opts && opts.externalAudio && playbackMode === "stream") {
        var candidates = await enumerateFormats(api, ref.url, maxVideoHeight, trace);
        if (candidates.length) {
          traceDone(trace, "candidate menu of " + candidates.length + " (host picks per its engine)");
          return { candidates: candidates, sourceUrl: ref.url };
        }
        traceLog(trace, "warn", "no usable candidates — falling back to a single muxed stream");
      }
      var playable = await resolvePlayable(api, ref.url, wantVideo, opts && opts.fresh, trace);
      var result = streamUriResult(playable, wantVideo, ref.url);
      if (wantVideo) noteReducedQuality(api, trace, playable);
      // A ytdlp:// track names one upload, so a refused one has no other to try.
      traceDone(trace, result ? "single stream" + (playable.downloaded ? " (downloaded)" : "")
        : playable && playable.refused ? "the site refuses this upload's streams" : "no playable stream",
        result ? "info" : "warn");
      return result;
    } catch (e) {
      if (!traceCancelledOrThrew(trace, "uri resolve", e)) {
        console.error("[ytdlp] uri resolve failed:", e, (e && e.stack) || "");
      }
      return null;
    }
  });

  // ---- Playback: seek-preview storyboards ----
  // Uses YouTube's OWN published sprite sheets instead of extracting frames: no
  // decoding, no second stream of the video, ~58 KB for a couple of hundred tiles.
  // Guarded: an older host has no such method, and an unguarded call would throw
  // inside activate() and take every other feature down with it.
  if (typeof api.playback.onResolveStoryboard === "function") {
  api.playback.onResolveStoryboard("ytdlp", async function (id) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) return null;
    var ref = decodeRef(id);
    if (!ref) return null;
    try {
      return await resolveStoryboard(api, ref.url, id);
    } catch (e) {
      api.log("warn", "Storyboard resolve failed: " + (e && e.message ? e.message : e), "ytdlp");
      return null;
    }
  });
  }

  // ---- Playback: legacy youtube:// compatibility ----
  api.playback.onResolveStreamByUri("youtube", async function (id, quality, opts) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) return null;
    if (!YT_ID_RE.test(id)) { api.log("warn", "Legacy youtube:// resolve: bad id " + id, "ytdlp"); return null; }
    var trace = startTrace(api, "stream resolve by legacy uri", youtubeWatchUrl(id) + " (audio)",
      currentContext({ externalAudio: !!(opts && opts.externalAudio), fresh: !!(opts && opts.fresh) }),
      opts && opts.signal);
    try {
      var playable = await resolvePlayable(api, youtubeWatchUrl(id), false, opts && opts.fresh, trace);
      var result = streamUriResult(playable, false, youtubeWatchUrl(id));
      traceDone(trace, result ? "single stream"
        : playable && playable.refused ? "the site refuses this upload's streams" : "no playable stream",
        result ? "info" : "warn");
      return result;
    } catch (e) {
      if (!traceCancelledOrThrew(trace, "legacy uri resolve", e)) {
        console.error("[ytdlp] legacy youtube:// resolve failed:", e, (e && e.stack) || "");
      }
      return null;
    }
  });

  // ---- Context menu: "Watch YouTube video" (universal track action) ----
  // Appears on every track surface (library, queue, playlists, search results,
  // similar tracks). The target carries title/artistName — no DB id needed.
  api.contextMenu.onAction("ytdlp-watch-video", function (target) {
    if (!target || !target.title) return;
    watchVideoFor(api, target);
  });

  // ---- Context menu: "Download with yt-dlp" (universal track action) ----
  // Same universal-target shape as the watch item; opens the host's download
  // modal (quality + destination) on the top search hit. See downloadTrackFor.
  api.contextMenu.onAction("ytdlp-download-track", function (target) {
    if (!target || !target.title) return;
    downloadTrackFor(api, target);
  });

  // ---- Assistant tools (api.assistant) ----
  // The AI-facing surface (host control API / MCP). Deliberately NOT a global
  // search provider — that was removed (v1.21) because per-keystroke offers
  // spent yt-dlp searches against YouTube's bot gate; an assistant makes one
  // deliberate call per request, which is exactly the budget a search here
  // costs. Guarded: older hosts have no api.assistant namespace.
  if (api.assistant) {
    api.assistant.onTool("search", async function (args) {
      var query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) throw new Error('"query" (string) is required');
      var source = args.source || "youtube";
      if (!SOURCES[source] || (!SOURCES[source].prefix && !isHttpUrl(query))) {
        throw new Error('"source" must be "youtube" or "soundcloud" (or pass a URL as the query)');
      }
      var limit = Math.min(25, Math.max(1, parseInt(args.limit, 10) || 10));
      await ensureToolStatus(api);
      if (!ytDlpVersion) throw new Error("yt-dlp is not installed — the user can install it in Extensions → Tools");
      var cands = await runSearch(api, isHttpUrl(query) ? "link" : source, query, limit);
      return {
        results: cands.slice(0, limit).map(function (c) {
          var parsed = parseTrackTitle(c.title, c.uploader);
          return {
            title: parsed.title || c.title,
            artist: parsed.artist || c.uploader || null,
            uploader: c.uploader || null,
            durationSecs: c.durationSecs != null ? c.durationSecs : null,
            url: c.url,
          };
        }),
      };
    });

    api.assistant.onTool("play_url", async function (args) {
      var url = typeof args.url === "string" ? args.url.trim() : "";
      if (!isHttpUrl(url)) throw new Error('"url" (http/https) is required — get one from the search tool or the user');
      await ensureToolStatus(api);
      if (!ytDlpVersion) throw new Error("yt-dlp is not installed — the user can install it in Extensions → Tools");
      // A single video becomes one row; a playlist/album/set URL fans out into
      // its entries (capped at LINK_MAX) — same path as the sidebar Link tab.
      var full = await runSearchFull(api, "link", url, LINK_MAX);
      var cands = full.candidates;
      if (cands.length === 0) throw new Error("yt-dlp found nothing playable at that URL");
      var isVideo = args.video === true;
      var tracks = cands.map(function (c) { return buildTrack(c, isVideo); });
      if (args.enqueue === true) {
        // A tool call skips what's already queued instead of raising the
        // host's duplicate banner (see splitAlreadyQueued). Older hosts have
        // no getQueue and no banner, so everything is inserted as before.
        var q = typeof api.playback.getQueue === "function" ? api.playback.getQueue() : null;
        var split = splitAlreadyQueued(tracks, (q && q.tracks) || []);
        if (split.fresh.length > 0) api.playback.insertTracks(split.fresh, -1);
        return {
          queued: split.fresh.length,
          skippedDuplicates: split.skipped.length,
          mode: "enqueued",
          first: split.fresh.length > 0
            ? { title: split.fresh[0].title, artist: split.fresh[0].artist_name }
            : null,
        };
      }
      var ctx = cands.length > 1
        ? { name: (full.meta && full.meta.title) || "Fetched link", source: "playlist", coverUrl: tracks[0].image_url || undefined }
        : undefined;
      api.playback.playTracks(tracks, 0, ctx);
      return {
        queued: tracks.length,
        mode: "playing",
        first: { title: tracks[0].title, artist: tracks[0].artist_name },
      };
    });
  }

  // ---- Download provider: qualities ----
  registerQualities(api);

  // ---- Download provider: by URI (ytdlp:// or legacy youtube://) ----
  api.downloads.onResolveByUri("ytdlp-download", async function (uri, format) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) return null;
    var url = null;
    if (uri && uri.indexOf("ytdlp://") === 0) {
      var ref = decodeRef(uri.substring("ytdlp://".length));
      // ref.isVideo only fires for legacy suffixed refs; a new ref's video
      // intent reaches this as the `format` the host's modal picked (it
      // defaults to a video quality when the track is classified video).
      if (ref) { url = ref.url; if (ref.isVideo && !format) format = "video"; }
    } else if (uri && uri.indexOf("youtube://") === 0) {
      var yid = uri.substring("youtube://".length);
      if (YT_ID_RE.test(yid)) url = youtubeWatchUrl(yid);
    }
    if (!url) { api.log("warn", "Download URI resolve: unrecognized uri " + uri, "ytdlp"); return null; }
    // No authoritative caller metadata for a bare URI — use yt-dlp's own (best).
    // Failures PROPAGATE with a user-facing reason (bot check, region lock, …)
    // so the host download modal shows the real cause; nothing else can serve
    // a ytdlp:// URI anyway.
    try { return await resolveDownload(api, url, format, null); }
    catch (e) { console.error("[ytdlp] download URI resolve failed:", e, e.stack || ""); throw e; }
  });

  // ---- Download provider: by metadata (stream-resolver-win fallback path) ----
  api.downloads.onResolveByMetadata("ytdlp-download", async function (title, artistName, albumName, durationSecs, format) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) return null;
    title = stripRemasterSuffix(title);
    var mdTrace = null;
    try {
      // Downloads are audio unless a video format was requested — match the
      // scoring profile so a video download ranks toward the actual MV.
      var dlProfile = parseVideoFormat(format).isVideo ? "video" : "audio";
      mdTrace = startTrace(api, "download resolve by metadata",
        title + (artistName ? " — " + artistName : "") + " as " + (format || "original"),
        // A download's cap comes from the requested format, not the streaming
        // setting — reporting the latter here would name a limit that isn't
        // in force.
        currentContext({ preferVideo: dlProfile === "video", maxHeight: parseVideoFormat(format).maxHeight }));
      // The upload the user just heard or watched, if any — the one the
      // download preview offered — rather than a fresh search that could rank
      // a different one first.
      var played = recallPick(recentPicks, title, artistName, dlProfile === "video", Date.now());
      var cand;
      if (played) {
        cand = played.cand;
        logLine(api, mdTrace, "info", "using the " + (played.video ? "video" : "upload") + " just played — " + cand.url);
      } else {
        cand = await searchByMetadata(api, title, artistName, durationSecs, dlProfile, mdTrace);
      }
      if (!cand) { traceDone(mdTrace, "no match", "warn"); return null; }
      // The host's metadata is authoritative here (a real library track).
      return await resolveDownload(api, cand.url, format, { title: title, artist: artistName, album: albumName }, mdTrace);
    } catch (e) {
      // resolveDownload closes the trace itself; anything before it (the
      // search) would otherwise leave it "Running" in the Recent tab.
      if (mdTrace && !mdTrace.result) traceDone(mdTrace, "failed — " + errText(e), "warn");
      // Propagates like the by-URI path: the host shows the reason (bot
      // check, region lock) instead of a generic "couldn't find".
      console.error("[ytdlp] download resolve failed:", e, e.stack || "");
      throw e;
    }
  });

  // ---- Download provider: preview (what would be fetched, before fetching) ----
  if (typeof api.downloads.onPreview === "function") {
    api.downloads.onPreview("ytdlp-download", function (req) {
      return previewDownload(api, req || {});
    });
  }

  // ---- Download provider: interactive (download modal manual search) ----
  api.downloads.onInteractiveSearch("ytdlp-download", async function (query, limit) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) return [];
    // The modal's manual search is free text; the prefix-less "Link" and "Web"
    // tabs can't serve that (no yt-dlp search extractor), so fall back to the
    // (always real) fallback search source.
    var isearchSource = (searchSource === "link" || searchSource === "web") ? resolverSource : searchSource;
    var candidates = await runSearch(api, isearchSource, query, limit || 10);
    var out = [];
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i], parsed = parseTrackTitle(c.title, c.uploader);
      out.push({
        id: encodeRef(c.url), // kind-less identity; the caller declares video via kind/format
        title: parsed.title || c.title || c.url,
        artistName: parsed.artist || c.uploader || undefined,
        durationSecs: c.durationSecs != null ? c.durationSecs : undefined,
        coverUrl: thumbFor(c.url, c.thumbnail)
      });
    }
    return out;
  });

  api.downloads.onInteractiveResolve("ytdlp-download", async function (matchId, format) {
    await ensureToolStatus(api);
    if (!ytDlpVersion) throw new Error("yt-dlp not available");
    var url = null;
    if (matchId && matchId.indexOf("ytdlp://") === 0) {
      var ref = decodeRef(matchId.substring("ytdlp://".length));
      if (ref) { url = ref.url; if (ref.isVideo && !format) format = "video"; }
    } else if (matchId && matchId.indexOf("youtube://") === 0) {
      var yid = matchId.substring("youtube://".length);
      if (YT_ID_RE.test(yid)) url = youtubeWatchUrl(yid);
    } else if (isHttpUrl(matchId)) {
      url = matchId;
    }
    if (!url) throw new Error("Invalid yt-dlp match id: " + matchId);
    var result = await resolveDownload(api, url, format, null);
    if (!result) throw new Error("Failed to download " + url);
    return result;
  });

  // ---- Sidebar search view ----
  api.ui.onAction("ytdlp-source", function (data) {
    // The `tabs` control dispatches { tabId }, not { value } (that's `select`).
    var s = data && (data.tabId || data.value);
    if (s === "__recent") { recentOpen = true; tuneOpen = false; resolveOpen = false; renderSearchView(api); return; }
    if (s === "__tune") { tuneOpen = true; resolveOpen = false; recentOpen = false; renderSearchView(api); return; }
    if (s === "__resolve") { resolveOpen = true; tuneOpen = false; recentOpen = false; renderSearchView(api); return; }
    if (s && SOURCES[s]) {
      tuneOpen = false; resolveOpen = false; recentOpen = false;
      searchSource = s; api.storage.set("searchSource", s); renderSearchView(api);
    }
  });

  // ---- Tuning tab (visible only while debug scoring is on) ----
  function activeTuneProfile() { return tuneProfile === "video" ? scoringVideo : scoringAudio; }
  function persistTuneProfile(api) {
    api.storage.set(tuneProfile === "video" ? "scoringVideo" : "scoringAudio", activeTuneProfile())
      .catch(function (e) { console.error("[ytdlp] persist scoring profile failed:", e); });
  }
  api.ui.onAction("ytdlp-tune-profile", function (data) {
    var p = data && (data.tabId || data.value);
    if (p !== "audio" && p !== "video") return;
    tuneProfile = p; tuneParamText = {}; // inputs re-derive from the new profile
    renderSearchView(api);
  });
  // Param edit: store the raw text so the input keeps exactly what was typed, and
  // apply the parsed number to the LIVE profile (so real resolves change too).
  // Registered once per param key.
  for (var pi = 0; pi < SCORING_PARAMS.length; pi++) {
    (function (key) {
      api.ui.onAction("ytdlp-tune-p-" + key, function (data) {
        var raw = data && data.value != null ? String(data.value) : "";
        tuneParamText[key] = raw;
        var v = parseFloat(raw);
        if (isFinite(v)) { activeTuneProfile()[key] = v; persistTuneProfile(api); }
        renderSearchView(api);
      });
    })(SCORING_PARAMS[pi].key);
  }
  api.ui.onAction("ytdlp-tune-target", function (data) {
    tuneTargetRaw = data && data.value != null ? String(data.value) : "";
    tuneTarget = parseDurationInput(tuneTargetRaw);
    renderSearchView(api);
  });
  api.ui.onAction("ytdlp-tune-reset", function () {
    if (tuneProfile === "video") scoringVideo = defaultProfile("video");
    else scoringAudio = defaultProfile("audio");
    tuneParamText = {};
    persistTuneProfile(api);
    renderSearchView(api);
  });
  api.ui.onAction("ytdlp-tune-run", async function (data) {
    if (tuneBusy) return;
    tuneQuery = data && typeof data.query === "string" ? data.query : "";
    if (!tuneQuery.trim()) { tuneResults = null; renderSearchView(api); return; }
    await ensureToolStatus(api);
    if (!ytDlpVersion) { renderSearchView(api); return; }
    // Match the real resolve source per profile: video → YouTube, audio → the
    // configured fallback source. 12 candidates so the ranking has something to
    // reorder.
    var src = tuneProfile === "video" ? "youtube" : resolverSource;
    tuneBusy = true; renderSearchView(api);
    try {
      tuneResults = await runSearchRaw(api, src, tuneQuery, 12);
    } catch (e) {
      api.log("error", "Tuning search failed: " + (e && e.message ? e.message : e), "ytdlp");
      tuneResults = [];
    }
    tuneBusy = false; renderSearchView(api);
  });

  api.ui.onAction("ytdlp-install-ffmpeg", function () { requestTool(api, "ffmpeg"); });
  api.ui.onAction("ytdlp-install-ytdlp", function () { requestTool(api, "yt-dlp", "The yt-dlp plugin"); });

  api.ui.onAction("ytdlp-search-submit", async function (data) {
    // Click while THIS tab's search is running = cancel. A search started from
    // another tab is just superseded by the new one (generation bump below).
    if (searching && searchingSource === searchSource) {
      searchGen++; searching = false; searchingSource = null; renderSearchView(api); return;
    }
    var source = searchSource;
    var st = stateFor(source);
    st.query = data && typeof data.query === "string" ? data.query : "";
    if (!st.query.trim()) { st.results = null; st.meta = null; st.webEngines = null; renderSearchView(api); return; }
    await ensureToolStatus(api);
    // The Web tab's sweep is plain HTTP — it can search without yt-dlp (only
    // PLAYING a result needs it, and the banner already explains that). A
    // pasted URL is a yt-dlp fetch on every tab, so it keeps the gate.
    var webSweep = source === "web" && !isHttpUrl(st.query.trim());
    if (!ytDlpVersion && !webSweep) { renderSearchView(api); return; }
    var gen = ++searchGen;
    searching = true; searchingSource = source; renderSearchView(api);
    try {
      if (webSweep) {
        var sweep = await runWebSearch(api, st.query);
        if (gen !== searchGen) return; // cancelled/superseded
        st.results = sweep.candidates;
        st.meta = null;
        st.webEngines = sweep.engines;
      } else {
        var full = await runSearchFull(api, source, st.query, 25);
        if (gen !== searchGen) return; // cancelled/superseded
        st.results = full.candidates;
        st.meta = full.meta;
        st.webEngines = null;
      }
    } catch (e) {
      if (gen !== searchGen) return;
      api.log("error", "Search failed: " + (e && e.message ? e.message : e), "ytdlp");
      st.results = []; st.meta = null; st.webEngines = null;
    }
    searching = false; searchingSource = null; renderSearchView(api);
  });

  function findResult(refId) {
    var results = stateFor(searchSource).results;
    if (results) {
      for (var i = 0; i < results.length; i++) {
        if (encodeRef(results[i].url) === refId || results[i].url === refId) return results[i];
      }
    }
    // Fall back to the "Last resolve" debug panel candidates so its Play / Watch
    // / Download row actions work even though they're not in the search list.
    if (lastResolve && lastResolve.candidates) {
      for (var k = 0; k < lastResolve.candidates.length; k++) {
        var rc = lastResolve.candidates[k];
        if (encodeRef(rc.url) === refId || rc.url === refId) return rc;
      }
    }
    // ...and the Tuning tab's ranked candidates, so Play / Watch / Download work
    // straight from the tuning result list.
    if (tuneResults) {
      for (var t = 0; t < tuneResults.length; t++) {
        var tc = tuneResults[t];
        if (encodeRef(tc.url) === refId || tc.url === refId) return tc;
      }
    }
    return null;
  }
  function selectedResults(data) {
    var ids = data && data.selectedIds ? data.selectedIds : [], out = [];
    for (var i = 0; i < ids.length; i++) { var c = findResult(ids[i]); if (c) out.push(c); }
    return out;
  }

  // Play / Queue / row-click all default to AUDIO (this is a music app). "Watch"
  // is the explicit per-selection video action (theater view). Downloads are
  // audio by default too — the download modal's quality picker offers Video (MP4)
  // for anyone who wants the video file, so no separate video-download action.
  api.ui.onAction("ytdlp-play", function (data) {
    var chosen = selectedResults(data);
    if (chosen.length === 0 || !ytDlpVersion) return;
    var tracks = [];
    for (var i = 0; i < chosen.length; i++) tracks.push(buildTrack(chosen[i], false));
    api.playback.playTracks(tracks, 0);
  });
  api.ui.onAction("ytdlp-queue", function (data) {
    var chosen = selectedResults(data);
    if (chosen.length === 0 || !ytDlpVersion) return;
    var tracks = [];
    for (var i = 0; i < chosen.length; i++) tracks.push(buildTrack(chosen[i], false));
    api.playback.insertTracks(tracks, -1);
  });
  api.ui.onAction("ytdlp-watch", function (data) {
    var chosen = selectedResults(data);
    if (chosen.length === 0 || !ytDlpVersion) return;
    var tracks = [];
    for (var i = 0; i < chosen.length; i++) tracks.push(buildTrack(chosen[i], true));
    api.playback.playTracks(tracks, 0);
  });
  api.ui.onAction("ytdlp-queue-video", function (data) {
    var chosen = selectedResults(data);
    if (chosen.length === 0 || !ytDlpVersion) return;
    var tracks = [];
    for (var i = 0; i < chosen.length; i++) tracks.push(buildTrack(chosen[i], true));
    api.playback.insertTracks(tracks, -1);
  });
  api.ui.onAction("ytdlp-play-one", function (data) {
    var id = data && data.itemId;
    if (!id || !ytDlpVersion) return;
    var c = findResult(id);
    if (c) api.playback.playTracks([buildTrack(c, false)], 0);
  });
  api.ui.onAction("ytdlp-download", function (data) {
    var chosen = selectedResults(data);
    if (chosen.length === 0) return;
    if (!ytDlpVersion) { api.ui.showNotification("yt-dlp isn't installed — see Extensions → Tools."); return; }
    var tracks = [];
    for (var i = 0; i < chosen.length; i++) {
      var t = buildTrack(chosen[i], false); // audio ref; modal offers Video (MP4)
      tracks.push({ title: t.title, artist_name: t.artist_name, album_title: null, uri: t.path, durationSecs: t.duration_secs });
    }
    api.ui.requestAction("download-tracks", { providerId: "ytdlp:ytdlp-download", providerName: "yt-dlp", tracks: tracks });
  });

  // ---- Link tab: whole-playlist actions (the header toolbar) ----
  function linkAllTracks() {
    var st = tabState.link;
    if (!st || !st.results) return [];
    var tracks = [];
    for (var i = 0; i < st.results.length; i++) tracks.push(buildTrack(st.results[i], false));
    return tracks;
  }
  api.ui.onAction("ytdlp-link-play-all", function () {
    var tracks = linkAllTracks();
    if (tracks.length === 0 || !ytDlpVersion) return;
    var st = tabState.link;
    // Playlist context gives the queue panel its banner (name + cover).
    var ctx = { name: (st.meta && st.meta.title) || "Fetched link", source: "playlist" };
    if (tracks[0].image_url) ctx.coverUrl = tracks[0].image_url;
    api.playback.playTracks(tracks, 0, ctx);
  });
  api.ui.onAction("ytdlp-link-queue-all", function () {
    var tracks = linkAllTracks();
    if (tracks.length === 0 || !ytDlpVersion) return;
    api.playback.insertTracks(tracks, -1);
  });

  // ---- Settings ----
  api.ui.onAction("ytdlp-sign-in", async function () {
    if (!hostCanSignIn(api) || signingIn) return;
    signingIn = true; renderSettings(api);
    try {
      if (await api.system.siteSignIn.open(SIGN_IN_SITE)) { signInRefused = false; botGateNotified = false; }
    } catch (e) {
      api.log("error", "YouTube sign-in failed: " + errText(e), "ytdlp");
      // Saying no to the host's permission prompt is an answer, not a fault.
      if (!/didn't allow it/.test(errText(e))) api.ui.showNotification("Couldn't sign in to YouTube: " + errText(e));
    }
    await loadSignInStatus(api);
    signingIn = false; renderSettings(api);
  });
  api.ui.onAction("ytdlp-sign-out", async function () {
    if (!hostCanSignIn(api)) return;
    try { await api.system.siteSignIn.signOut(SIGN_IN_SITE); }
    catch (e) {
      api.log("error", "YouTube sign-out failed: " + errText(e), "ytdlp");
      api.ui.showNotification("Couldn't sign out of YouTube: " + errText(e));
    }
    signInRefused = false; signedInFirstUntil = 0;
    await loadSignInStatus(api);
    renderSettings(api);
  });
  api.ui.onAction("ytdlp-cache-size", async function (data) {
    var v = parseInt(typeof data === "string" ? data : data && data.value, 10);
    if (isNaN(v) || v < 0) return;
    cacheMaxMb = v; await api.storage.set("cacheMaxMb", v); renderSettings(api);
    scheduleCleanup(api).catch(console.error);
  });
  api.ui.onAction("ytdlp-playback-mode", async function (data) {
    var v = data && data.value;
    if (v !== "stream" && v !== "download") return;
    playbackMode = v; await api.storage.set("playbackMode", v); renderSettings(api);
  });
  api.ui.onAction("ytdlp-max-res", async function (data) {
    var v = parseInt(typeof data === "string" ? data : data && data.value, 10);
    if (isNaN(v) || v < 0) return;
    maxVideoHeight = v; await api.storage.set("maxVideoHeight", v); renderSettings(api);
  });
  api.ui.onAction("ytdlp-resolver-source", async function (data) {
    var v = data && data.value;
    if (!v || !SOURCES[v]) return;
    resolverSource = v; await api.storage.set("resolverSource", v); renderSettings(api);
  });
  api.ui.onAction("ytdlp-debug-scoring", async function (data) {
    debugScoring = !!(data && data.value);
    await api.storage.set("debugScoring", debugScoring);
    if (!debugScoring) { lastResolve = null; tuneOpen = false; resolveOpen = false; } // drop debug capture + close debug tabs
    renderSettings(api); renderSearchView(api);
  });
  api.ui.onAction("ytdlp-clear-resolve", function () {
    lastResolve = null; renderSearchView(api);
  });
  api.ui.onAction("ytdlp-recent-clear", function () {
    recentTraces = []; renderSearchView(api);
  });
  api.ui.onAction("ytdlp-recent-commands", function (data) {
    recentShowCommands = !!(data && data.value);
    renderSearchView(api);
  });

  // ---- Settings: web indexers ----
  function persistWebIndexers() {
    api.storage.set("webIndexersDisabled", webIndexersDisabled)
      .catch(function (e) { console.error("[ytdlp] persist webIndexersDisabled failed:", e); });
    api.storage.set("customWebIndexers", customWebIndexers)
      .catch(function (e) { console.error("[ytdlp] persist customWebIndexers failed:", e); });
  }
  var registerWebIndexerActions = function (def) {
    api.ui.onAction("ytdlp-webidx-" + def.id, function (data) {
      var on = !!(data && (data.checked === undefined ? data.value : data.checked));
      if (on) delete webIndexersDisabled[def.id];
      else webIndexersDisabled[def.id] = true;
      persistWebIndexers();
      renderSettings(api);
      renderSearchView(api);
    });
    api.ui.onAction("ytdlp-webdel-" + def.id, function () {
      for (var i = 0; i < customWebIndexers.length; i++) {
        if (customWebIndexers[i].id === def.id) {
          customWebIndexers.splice(i, 1);
          break;
        }
      }
      delete webIndexersDisabled[def.id];
      persistWebIndexers();
      renderSettings(api);
      renderSearchView(api);
    });
    api.ui.onAction("ytdlp-webview-" + def.id, function () {
      // The live definition (bundled or custom) into the box, to read, copy,
      // or tweak-and-re-Add under a new id.
      webIndexerDraft = JSON.stringify(webDefById(def.id) || def, null, 2);
      renderSettings(api);
    });
  };
  for (var wd = 0; wd < WEB_DEFS.length; wd++) registerWebIndexerActions(WEB_DEFS[wd]);
  for (var cwd = 0; cwd < customWebIndexers.length; cwd++) registerWebIndexerActions(customWebIndexers[cwd]);

  api.ui.onAction("ytdlp-web-draft", function (data) {
    webIndexerDraft = (data && data.value) || "";
  });
  api.ui.onAction("ytdlp-web-add", async function () {
    var text = webIndexerDraft.trim();
    if (!text) {
      api.ui.showNotification("Paste an indexer definition first");
      return;
    }
    // A pasted LINK is fetched and its body takes the pasted JSON's place —
    // sharing a definition becomes sharing a URL.
    if (isHttpUrl(text)) {
      try {
        var resp = await api.network.fetch(text, withClientUserAgent({ method: "GET", timeoutMs: WEB_TIMEOUT_MS }));
        var status = Number(resp && resp.status) || 0;
        if (status < 200 || status >= 300) throw new Error("HTTP " + status);
        text = (await resp.text()).trim();
      } catch (fe) {
        console.error("[ytdlp] indexer import fetch failed:", fe);
        api.ui.showNotification("Couldn't fetch that link: " + errText(fe));
        return;
      }
    }
    var parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      api.ui.showNotification("That isn't valid JSON: " + errText(e));
      return;
    }
    // A fetched catalog-shaped file ({ indexers: [...] }) imports as its
    // definition list — pointing the box at someone's whole catalog works.
    if (parsed && !parsed.id && Object.prototype.toString.call(parsed.indexers) === "[object Array]") {
      parsed = parsed.indexers;
    }
    // One definition or an array of them — importing several at once is the
    // same path, so a box filled by "Export all" round-trips straight back in.
    var incoming = Object.prototype.toString.call(parsed) === "[object Array]" ? parsed : [parsed];
    if (!incoming.length) {
      api.ui.showNotification("Nothing to add");
      return;
    }
    var taken = {};
    var all = WEB_DEFS.concat(customWebIndexers);
    for (var i = 0; i < all.length; i++) taken[all[i].id] = true;
    // Re-importing an EXISTING custom id replaces that definition rather than
    // being rejected as a duplicate — that is how you edit one via View JSON.
    var accepted = [];
    for (var d = 0; d < incoming.length; d++) {
      var def = incoming[d];
      var replacing = def && customWebIndexers.some(function (c) { return c.id === def.id; });
      var checkAgainst = {};
      for (var k in taken) if (!(replacing && k === def.id)) checkAgainst[k] = true;
      var problems = validateWebIndexerDef(def, checkAgainst);
      if (problems.length) {
        api.ui.showNotification("“" + ((def && def.name) || (def && def.id) || "definition " + (d + 1)) + "”: " + problems.slice(0, 2).join(" · "));
        return; // all-or-nothing: a bad one in the batch aborts, box kept
      }
      accepted.push({ def: def, replacing: replacing });
      taken[def.id] = true;
    }
    for (var a = 0; a < accepted.length; a++) {
      var it = accepted[a];
      if (it.replacing) {
        for (var r = 0; r < customWebIndexers.length; r++) {
          if (customWebIndexers[r].id === it.def.id) {
            customWebIndexers[r] = it.def;
            break;
          }
        }
      } else {
        customWebIndexers.push(it.def);
        registerWebIndexerActions(it.def);
      }
    }
    webIndexerDraft = "";
    persistWebIndexers();
    api.ui.showNotification(
      accepted.length === 1
        ? (accepted[0].replacing ? "Updated “" : "Added “") + accepted[0].def.name + "” — it joins every Web search from now on"
        : "Imported " + accepted.length + " indexers"
    );
    renderSettings(api);
    renderSearchView(api);
  });
  api.ui.onAction("ytdlp-web-export", function () {
    // Every indexer — bundled and custom — as an array, ready to copy out or
    // paste back in. The full set is what makes it a backup.
    webIndexerDraft = JSON.stringify(WEB_DEFS.concat(customWebIndexers), null, 2);
    renderSettings(api);
  });
  api.ui.onAction("ytdlp-web-clear", function () {
    webIndexerDraft = "";
    renderSettings(api);
  });

  // ---- Settings: the indexer catalog ----
  api.ui.onAction("ytdlp-web-catalog", async function () {
    if (webCatalogBusy) return;
    webCatalogBusy = true;
    webCatalogError = null;
    renderSettings(api);
    try {
      var resp = await api.network.fetch(WEB_CATALOG_URL, withClientUserAgent({ method: "GET", timeoutMs: WEB_TIMEOUT_MS }));
      var status = Number(resp && resp.status) || 0;
      if (status < 200 || status >= 300) throw new Error("HTTP " + status);
      var parsed = parseWebCatalog(await resp.text());
      // A bad entry is the catalog author's bug, not the user's — name it in
      // the console and show the rest.
      for (var p = 0; p < parsed.problems.length; p++) console.error("[ytdlp] catalog entry skipped:", parsed.problems[p]);
      webCatalog = { entries: parsed.entries };
    } catch (e) {
      console.error("[ytdlp] catalog fetch failed:", e);
      webCatalogError = errText(e);
    }
    webCatalogBusy = false;
    renderSettings(api);
  });
  api.ui.onAction("ytdlp-webcat-add", function (data) {
    var id = data && data.id;
    if (!id || !webCatalog) return;
    var entry = null;
    for (var i = 0; i < webCatalog.entries.length; i++) {
      if (webCatalog.entries[i].id === id) entry = webCatalog.entries[i];
    }
    if (!entry) return;
    var taken = {};
    var all = WEB_DEFS.concat(customWebIndexers);
    for (var t = 0; t < all.length; t++) taken[all[t].id] = true;
    // Entries validated at parse time; this re-check is for the id clash —
    // "already added" (the button should be disabled, but a stale render
    // could still deliver the click).
    var problems = validateWebIndexerDef(entry, taken);
    if (problems.length) {
      api.ui.showNotification("“" + entry.name + "”: " + problems.slice(0, 2).join(" · "));
      return;
    }
    customWebIndexers.push(entry);
    registerWebIndexerActions(entry);
    persistWebIndexers();
    api.ui.showNotification("Added “" + entry.name + "” — it joins every Web search from now on");
    renderSettings(api);
    renderSearchView(api);
  });

  renderSettings(api);
  renderSearchView(api);

  // Populate dependency status AFTER activation (next tick), never during it.
  setTimeout(function () {
    ensureToolStatus(api).then(function () {
      renderSettings(api);
      renderSearchView(api);
    });
  }, 0);
}

// The download qualities handler. The host reads it synchronously from a
// cache it fills when the handler is registered (a worker plugin can only
// answer asynchronously, so each read returns the PREVIOUS answer). Registered
// at activation the cache holds the audio-only list (ffmpeg isn't known yet),
// so the first Download modal / MCP listQualities saw no video options at all.
// loadToolStatus registers again whenever ffmpeg's presence changes (the first
// load, an install from the view), which re-primes the cache with the real
// list; re-registering replaces the old handler (same key).
// The ffmpeg presence the host's cached list was primed with (null = never).
var qualitiesHaveFfmpeg = null;
function registerQualities(api) {
  qualitiesHaveFfmpeg = !!ffmpegVersion;
  api.downloads.onGetQualities("ytdlp-download", function () {
    return staticQualityOptions(!!ffmpegVersion);
  });
}

// Deliberately NOT a host global-search (Cmd+K) provider. It was one from
// v1.15.0 to v1.20.0 and it is not coming back: the sidebar view already
// searches, and does it better (source tabs, view counts, pick-your-own-result), while the
// dropdown could only queue a blind top hit. Removing it also stops Cmd+K being
// a second, cheap way to spend yt-dlp searches against YouTube's bot gate —
// every one of those is a real extractor call.

// ---------------------------------------------------------------------------
// Web indexers — search WEBSITES directly, play the results through yt-dlp
// ---------------------------------------------------------------------------
//
// The idea (borrowed from the qBittorrent plugin, which borrowed it from
// Jackett) is indexers as DATA, not code: a JSON definition per site says how
// to build the search URL and how to read rows out of the response (JSON
// path, RSS tags, or CSS selectors over HTML). Each row is a page URL — and
// yt-dlp plays page URLs from 1000+ sites, so a definition is all it takes to
// make a site searchable from the sidebar. Adding a site is pasting a
// definition in settings, never a plugin release.
//
// The sandbox has no DOM — `document` is shadowed and DOMParser is off the
// sandbox contract — so HTML is parsed by the small tolerant parser below.
// It is NOT a browser parser and says so: no adoption agency (misnested
// <b><i></b></i>), no table foster-parenting, no <template>, no SVG/MathML
// foreign-content rules, no encodings beyond what the host already decoded.
// Search-result markup doesn't need any of that; the auto-close rules cover
// the tag soup real sites actually serve.

// Which definitions are switched off (bundled ones stay in the list, just
// disabled), and the user's own pasted definitions. Both persisted.
var webIndexersDisabled = {};
var customWebIndexers = [];
// The settings paste box for a new indexer definition. Session-only draft.
var webIndexerDraft = "";
// In-memory health per def id — { ok, fail, lastError } — for the settings
// note. Session-only.
var webIndexerStats = {};

// --- Markup parser ------------------------------------------------------------

var VOID_ELEMENTS = {
  area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1,
  link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1
};
// Content is text until the matching close tag — a script containing the
// string "</table>" must not close the table.
var RAW_TEXT_ELEMENTS = { script: 1, style: 1, textarea: 1, title: 1 };
// Opening the KEY implicitly closes an open VALUE at the top of the stack,
// repeatedly. This is the whole tag-soup story for result lists: sites
// routinely omit </td>, </tr> and </li>.
var AUTO_CLOSE = {
  li: { li: 1, p: 1 },
  p: { p: 1 },
  div: { p: 1 },
  table: { p: 1 },
  ul: { p: 1 },
  ol: { p: 1 },
  tr: { td: 1, th: 1, tr: 1 },
  td: { td: 1, th: 1 },
  th: { td: 1, th: 1 },
  thead: { td: 1, th: 1, tr: 1, tbody: 1, tfoot: 1, thead: 1 },
  tbody: { td: 1, th: 1, tr: 1, thead: 1, tfoot: 1, tbody: 1 },
  tfoot: { td: 1, th: 1, tr: 1, thead: 1, tbody: 1, tfoot: 1 },
  option: { option: 1 }
};

var NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

// Full entity decode for markup attribute/text nodes. Distinct from
// decodeHtmlEntities above, which handles the fixed few yt-dlp --print emits;
// this one also takes hex/decimal references in one pass over parser output.
function decodeMarkupEntities(s) {
  var str = String(s == null ? "" : s);
  if (str.indexOf("&") === -1) return str;
  return str.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, function (whole, body) {
    if (body.charAt(0) === "#") {
      var hex = body.charAt(1) === "x" || body.charAt(1) === "X";
      var code = parseInt(body.substring(hex ? 2 : 1), hex ? 16 : 10);
      // No surrogate pairs — an astral emoji entity in a title degrades to
      // the raw entity text, which is fine.
      return isFinite(code) && code > 0 && code < 0xffff ? String.fromCharCode(code) : whole;
    }
    var lower = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : whole;
  });
}

// Parse HTML (htmlMode) or XML/RSS (!htmlMode) into a tree of
// { tag, attrs, children, parent } elements and { text, parent } text nodes.
// `parent` pointers exist for the selector combinators — a node is NOT
// JSON-serializable.
function parseMarkup(text, htmlMode) {
  var src = String(text == null ? "" : text);
  var root = { tag: "#root", attrs: {}, children: [], parent: null };
  var stack = [root];
  var i = 0;
  var n = src.length;

  var top = function () {
    return stack[stack.length - 1];
  };
  var addText = function (raw, skipDecode) {
    if (!raw) return;
    top().children.push({ text: skipDecode ? raw : decodeMarkupEntities(raw), parent: top() });
  };

  while (i < n) {
    var lt = src.indexOf("<", i);
    if (lt === -1) {
      addText(src.substring(i));
      break;
    }
    if (lt > i) addText(src.substring(i, lt));

    if (src.substr(lt, 4) === "<!--") {
      var endComment = src.indexOf("-->", lt + 4);
      i = endComment === -1 ? n : endComment + 3;
      continue;
    }
    if (src.substr(lt, 9) === "<![CDATA[") {
      var endCdata = src.indexOf("]]>", lt + 9);
      addText(src.substring(lt + 9, endCdata === -1 ? n : endCdata), true);
      i = endCdata === -1 ? n : endCdata + 3;
      continue;
    }
    var next = src.charAt(lt + 1);
    if (next === "!" || next === "?") {
      var endDecl = src.indexOf(">", lt + 1);
      i = endDecl === -1 ? n : endDecl + 1;
      continue;
    }
    if (next === "/") {
      var endClose = src.indexOf(">", lt + 2);
      var closeName = src
        .substring(lt + 2, endClose === -1 ? n : endClose)
        .replace(/[\s/].*$/, "")
        .toLowerCase();
      if (closeName) {
        // Pop to the nearest matching open tag anywhere in the stack (closing
        // everything in between); a close nothing opened is ignored.
        for (var s = stack.length - 1; s >= 1; s--) {
          if (stack[s].tag === closeName) {
            stack.length = s;
            break;
          }
        }
      }
      i = endClose === -1 ? n : endClose + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(next)) {
      // A bare "<" in text ("<3 plays") is text, not markup.
      addText("<");
      i = lt + 1;
      continue;
    }

    // Opening tag: name, then attributes in their quoting variants.
    var j = lt + 1;
    while (j < n && /[^\s/>]/.test(src.charAt(j))) j++;
    var tag = src.substring(lt + 1, j).toLowerCase();
    var attrs = {};
    var selfClosed = false;
    while (j < n) {
      while (j < n && /\s/.test(src.charAt(j))) j++;
      var ch = src.charAt(j);
      if (ch === ">") {
        j++;
        break;
      }
      if (ch === "/") {
        if (src.charAt(j + 1) === ">") {
          selfClosed = true;
          j += 2;
          break;
        }
        j++;
        continue;
      }
      if (j >= n) break;
      var nameStart = j;
      while (j < n && /[^\s=/>]/.test(src.charAt(j))) j++;
      var attrName = src.substring(nameStart, j).toLowerCase();
      while (j < n && /\s/.test(src.charAt(j))) j++;
      var attrValue = "";
      if (src.charAt(j) === "=") {
        j++;
        while (j < n && /\s/.test(src.charAt(j))) j++;
        var quote = src.charAt(j);
        if (quote === "\"" || quote === "'") {
          var endQuote = src.indexOf(quote, j + 1);
          attrValue = src.substring(j + 1, endQuote === -1 ? n : endQuote);
          j = endQuote === -1 ? n : endQuote + 1;
        } else {
          var valueStart = j;
          while (j < n && /[^\s>]/.test(src.charAt(j))) j++;
          attrValue = src.substring(valueStart, j);
        }
      }
      if (attrName) attrs[attrName] = decodeMarkupEntities(attrValue);
    }
    i = j;

    if (htmlMode) {
      var closes = AUTO_CLOSE[tag];
      while (closes && stack.length > 1 && closes[top().tag]) stack.pop();
    }
    var el = { tag: tag, attrs: attrs, children: [], parent: top() };
    top().children.push(el);
    var isVoid = htmlMode && VOID_ELEMENTS[tag];
    if (!selfClosed && !isVoid) stack.push(el);

    if (htmlMode && RAW_TEXT_ELEMENTS[tag] && !selfClosed) {
      var closeRe = new RegExp("</" + tag + "[\\s>]", "i");
      var match = closeRe.exec(src.substring(i));
      var rawEnd = match ? i + match.index : n;
      if (rawEnd > i) el.children.push({ text: src.substring(i, rawEnd), parent: el });
      if (match) {
        var gt = src.indexOf(">", rawEnd);
        i = gt === -1 ? n : gt + 1;
      } else {
        i = n;
      }
      stack.pop();
    }
  }
  return root;
}

// Concatenated descendant text, whitespace collapsed. What "the cell says".
function nodeText(node) {
  if (!node) return "";
  if (node.text !== undefined) return String(node.text).replace(/\s+/g, " ").trim();
  var out = [];
  var walk = function (nd) {
    var kids = nd.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].text !== undefined) out.push(kids[i].text);
      else walk(kids[i]);
    }
  };
  walk(node);
  return out.join("").replace(/\s+/g, " ").trim();
}

// --- Selector engine ------------------------------------------------------------
//
// The supported subset: tag, .class, #id, [attr], [attr=v], [attr^=v],
// [attr*=v], compounds, descendant (space), child (>), :nth-child(n).
// Anything else is an ERROR, not a silent mismatch — the parser doubles as
// the definition validator, so a user pasting ":not(...)" is told exactly
// what isn't supported.

function parseSelector(sel) {
  var s = String(sel == null ? "" : sel).trim();
  if (!s) return { error: "empty selector" };
  var steps = [];
  var i = 0;
  var n = s.length;
  var pendingComb = " ";
  while (i < n) {
    var step = { combinator: pendingComb, tag: "", id: "", classes: [], attrs: [], nth: 0 };
    var compoundStart = i;
    var tagStart = i;
    // No ":" in tag names — a namespaced RSS tag (media:title) is reached via
    // childByTag(), never a selector, and letting ":" into the name here would
    // silently swallow ":nth-child" and every unsupported pseudo.
    while (i < n && /[a-zA-Z0-9_*-]/.test(s.charAt(i))) i++;
    if (i > tagStart) {
      var tagName = s.substring(tagStart, i);
      if (tagName !== "*") step.tag = tagName.toLowerCase();
    }
    var simpleLoop = true;
    while (simpleLoop && i < n) {
      var ch = s.charAt(i);
      if (ch === ".") {
        i++;
        var classStart = i;
        while (i < n && /[a-zA-Z0-9_-]/.test(s.charAt(i))) i++;
        if (i === classStart) return { error: "empty class name in “" + sel + "”" };
        step.classes.push(s.substring(classStart, i));
      } else if (ch === "#") {
        i++;
        var idStart = i;
        while (i < n && /[a-zA-Z0-9_-]/.test(s.charAt(i))) i++;
        if (i === idStart) return { error: "empty id in “" + sel + "”" };
        step.id = s.substring(idStart, i);
      } else if (ch === "[") {
        var closeBracket = s.indexOf("]", i);
        if (closeBracket === -1) return { error: "unclosed [ in “" + sel + "”" };
        var body = s.substring(i + 1, closeBracket);
        i = closeBracket + 1;
        var attrMatch = /^([a-zA-Z0-9_:-]+)\s*(?:([\^*]?=)\s*(.*))?$/.exec(body);
        if (!attrMatch) return { error: "unsupported attribute selector “[" + body + "]” in “" + sel + "”" };
        var rawValue = attrMatch[3] === undefined ? null : attrMatch[3].replace(/^["']/, "").replace(/["']$/, "");
        step.attrs.push({ name: attrMatch[1].toLowerCase(), op: attrMatch[2] || "", value: rawValue });
      } else if (ch === ":") {
        var nthMatch = /^:nth-child\((\d+)\)/.exec(s.substring(i));
        if (!nthMatch) return { error: "unsupported selector feature “" + s.substring(i, i + 12) + "…” in “" + sel + "”" };
        step.nth = parseInt(nthMatch[1], 10);
        i += nthMatch[0].length;
      } else if (ch === "," || ch === "+" || ch === "~") {
        return { error: "unsupported selector feature “" + ch + "” in “" + sel + "”" };
      } else {
        simpleLoop = false;
      }
    }
    if (i === compoundStart) return { error: "could not parse “" + sel + "”" };
    steps.push(step);
    // Between compounds: whitespace = descendant, ">" = child.
    var sawWs = false;
    while (i < n && /\s/.test(s.charAt(i))) {
      i++;
      sawWs = true;
    }
    if (i < n && s.charAt(i) === ">") {
      pendingComb = ">";
      i++;
      while (i < n && /\s/.test(s.charAt(i))) i++;
    } else if (sawWs) {
      pendingComb = " ";
    } else if (i < n) {
      return { error: "could not parse “" + sel + "” near “" + s.substring(i, i + 8) + "”" };
    }
  }
  if (!steps.length) return { error: "empty selector" };
  return { steps: steps };
}

function matchesStep(el, step) {
  if (!el || el.text !== undefined || el.tag === "#root") return false;
  if (step.tag && el.tag !== step.tag) return false;
  if (step.id && el.attrs.id !== step.id) return false;
  for (var c = 0; c < step.classes.length; c++) {
    var classes = " " + (el.attrs["class"] || "") + " ";
    if (classes.indexOf(" " + step.classes[c] + " ") === -1) return false;
  }
  for (var a = 0; a < step.attrs.length; a++) {
    var spec = step.attrs[a];
    var val = el.attrs[spec.name];
    if (val === undefined) return false;
    if (spec.value !== null) {
      if (spec.op === "=" && val !== spec.value) return false;
      if (spec.op === "^=" && val.indexOf(spec.value) !== 0) return false;
      if (spec.op === "*=" && val.indexOf(spec.value) === -1) return false;
    }
  }
  if (step.nth) {
    var parent = el.parent;
    if (!parent) return false;
    var position = 0;
    var kids = parent.children;
    for (var k = 0; k < kids.length; k++) {
      if (kids[k].text !== undefined) continue;
      position++;
      if (kids[k] === el) break;
    }
    if (position !== step.nth) return false;
  }
  return true;
}

// Verify the left part of the chain for an element that matched the rightmost
// compound. Descendant combinators backtrack up the ancestor list.
function matchesChain(el, steps, stepIdx) {
  if (stepIdx === 0) return true;
  var prev = steps[stepIdx - 1];
  if (steps[stepIdx].combinator === ">") {
    var parent = el.parent;
    return !!(parent && matchesStep(parent, prev) && matchesChain(parent, steps, stepIdx - 1));
  }
  var anc = el.parent;
  while (anc) {
    if (matchesStep(anc, prev) && matchesChain(anc, steps, stepIdx - 1)) return true;
    anc = anc.parent;
  }
  return false;
}

function selectAll(root, selector) {
  var parsed = typeof selector === "string" ? parseSelector(selector) : selector;
  if (!parsed || parsed.error || !root) return [];
  var steps = parsed.steps;
  var last = steps.length - 1;
  var out = [];
  var walk = function (node) {
    var kids = node.children || [];
    for (var i = 0; i < kids.length; i++) {
      var el = kids[i];
      if (el.text !== undefined) continue;
      if (matchesStep(el, steps[last]) && matchesChain(el, steps, last)) out.push(el);
      walk(el);
    }
  };
  walk(root);
  return out;
}

function selectFirst(root, selector) {
  var all = selectAll(root, selector);
  return all.length ? all[0] : null;
}

// First DIRECT child element with this tag name — the RSS field accessor
// (handles namespaced names like "media:title", which selectors refuse).
function childByTag(el, tagName) {
  var name = String(tagName || "").toLowerCase();
  var kids = (el && el.children) || [];
  for (var i = 0; i < kids.length; i++) {
    if (kids[i].text === undefined && kids[i].tag === name) return kids[i];
  }
  return null;
}

// --- Value filters ------------------------------------------------------------

var KNOWN_WEB_FILTERS = { trim: 1, regex: 2, parseInt: 1, parseDuration: 1, prepend: 2, append: 2, querystring: 2, replace: 3 };

function applyWebFilters(value, filters) {
  var v = value == null ? "" : value;
  var list = filters || [];
  for (var i = 0; i < list.length; i++) {
    var f = list[i];
    var name = f && f[0];
    if (name === "trim") v = String(v).trim();
    else if (name === "regex") {
      var rm = new RegExp(f[1]).exec(String(v));
      v = rm ? (rm[1] !== undefined ? rm[1] : rm[0]) : "";
    } else if (name === "parseDuration") {
      // "3:58" / "1:02:03" / plain seconds → seconds. Same parser the Tuning
      // tab's target-duration input uses.
      v = parseDurationInput(String(v));
    } else if (name === "parseInt") {
      var cleaned = String(v)
        .replace(/[\s ]/g, "")
        .replace(/[.,](?=\d{3}(\D|$))/g, "");
      var parsed = parseInt(cleaned, 10);
      v = isNaN(parsed) ? null : parsed;
    } else if (name === "prepend") v = String(f[1]) + String(v);
    else if (name === "append") v = String(v) + String(f[1]);
    else if (name === "querystring") {
      var escaped = String(f[1]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      var qm = new RegExp("[?&]" + escaped + "=([^&#]*)").exec(String(v));
      v = qm ? decodeURIComponent(qm[1].replace(/\+/g, " ")) : "";
    } else if (name === "replace") v = String(v).split(String(f[1])).join(String(f[2]));
    // Unknown names are rejected by validateWebIndexerDef; at runtime they are
    // skipped so one bad custom def degrades instead of throwing mid-sweep.
  }
  return v;
}

// --- Indexer definitions & engine ----------------------------------------------

// The host's default User-Agent is browser-style, which some filtering proxies
// block from a non-browser client, so our own requests name us. A User-Agent
// an indexer definition sets for itself wins.
var CLIENT_USER_AGENT = "Vibo";
function withClientUserAgent(init) {
  var out = Object.assign({}, init || {});
  var headers = Object.assign({}, out.headers || {});
  var hasUa = Object.keys(headers).some(function (k) { return k.toLowerCase() === "user-agent"; });
  if (!hasUa) headers["User-Agent"] = CLIENT_USER_AGENT;
  out.headers = headers;
  return out;
}

var WEB_TIMEOUT_MS = 10000;
var WEB_MIN_GAP_MS = 2500;
var WEB_GAP_JITTER_MS = 500;
var WEB_DEF_ROW_CAP = 25;
var WEB_TOTAL_ROW_CAP = 75;

// Dot-path into a JSON value; "" is the value itself. Deliberately tiny — no
// wildcards, no arrays-in-the-middle; nothing the bundled defs need. One
// twist the qBittorrent original doesn't have: some APIs use LITERAL dotted
// keys — Dailymotion's rows carry "owner.screenname" as one flat key — so
// when a segment doesn't exist, the whole remaining path is tried as a
// single key before giving up.
function jsonPath(value, path) {
  var p = String(path == null ? "" : path);
  if (!p) return value;
  var parts = p.split(".");
  var v = value;
  for (var i = 0; i < parts.length; i++) {
    if (v == null || typeof v !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(v, parts[i])) {
      var rest = parts.slice(i).join(".");
      return Object.prototype.hasOwnProperty.call(v, rest) ? v[rest] : undefined;
    }
    v = v[parts[i]];
  }
  return v;
}

function buildWebSearchUrl(def, query) {
  return String(def.search.url).replace("{q}", encodeURIComponent(String(query == null ? "" : query)));
}

// Extract one field from one row per the def type. Returns the raw string
// (before filters); "" when the source finds nothing.
function extractWebField(spec, row, defType) {
  if (defType === "json") {
    var v = jsonPath(row, spec.path);
    return v == null ? "" : String(v);
  }
  if (defType === "rss") {
    var child = childByTag(row, spec.tag);
    return child ? nodeText(child) : "";
  }
  var el = spec.selector ? selectFirst(row, spec.selector) : row;
  if (!el) return "";
  if (spec.attribute) {
    var attr = el.attrs && el.attrs[String(spec.attribute).toLowerCase()];
    return attr == null ? "" : attr;
  }
  return nodeText(el);
}

// Run one definition against a RESPONSE BODY — pure, no network, which is what
// makes every bundled def testable against a saved fixture. Returns rows in
// the plugin's standard CANDIDATE shape (what runSearch returns), each
// stamped with `site` so the list can say where a row came from.
function runWebDefOnBody(def, bodyText) {
  var rows;
  if (def.type === "json") {
    var parsed = JSON.parse(bodyText);
    var arr = jsonPath(parsed, (def.rows && def.rows.path) || "");
    rows = Object.prototype.toString.call(arr) === "[object Array]" ? arr : [];
  } else if (def.type === "rss") {
    rows = selectAll(parseMarkup(bodyText, false), (def.rows && def.rows.tag) || "item");
  } else {
    rows = selectAll(parseMarkup(bodyText, true), def.rows.selector);
  }
  var cap = Math.min(rows.length, def.limit || WEB_DEF_ROW_CAP);
  var out = [];
  for (var i = 0; i < cap; i++) {
    var mapped = mapWebDefRow(def, rows[i]);
    if (mapped) out.push(mapped);
  }
  return out;
}

function mapWebDefRow(def, row) {
  var fields = def.fields || {};
  var raw = {};
  var names = ["title", "url", "uploader", "durationSecs", "thumbnail", "views"];
  for (var i = 0; i < names.length; i++) {
    var spec = fields[names[i]];
    if (!spec) continue;
    raw[names[i]] = applyWebFilters(extractWebField(spec, row, def.type), spec.filters);
  }
  // A row without a title or a playable page URL is junk, not a result.
  var url = typeof raw.url === "string" ? raw.url.trim() : "";
  var title = raw.title == null ? "" : String(raw.title).replace(/\s+/g, " ").trim();
  if (!title || !isHttpUrl(url)) return null;
  // Unknown numbers stay null (the candidate shape's "not reported"), never
  // 0 or -1 — formatDuration/formatViews render null as nothing.
  var dur = raw.durationSecs;
  if (typeof dur === "string" && dur !== "") dur = parseDurationInput(dur);
  dur = typeof dur === "number" && isFinite(dur) && dur >= 0 ? dur : null;
  var views = raw.views;
  if (typeof views === "string" && views !== "") views = parseInt(views.replace(/[\s, ]/g, ""), 10);
  views = typeof views === "number" && isFinite(views) && views >= 0 ? views : null;
  return {
    url: url,
    title: title,
    uploader: raw.uploader ? String(raw.uploader).replace(/\s+/g, " ").trim() : "",
    durationSecs: dur,
    thumbnail: isHttpUrl(raw.thumbnail) ? raw.thumbnail : null,
    views: views,
    site: def.name
  };
}

// --- Bundled definitions --------------------------------------------------------
//
// Data, not code. Every one is pinned by a fixture test against a REAL
// captured response; when a site redesigns, the fix is a new definition, not
// a new parser. All three answer plain HTTP (no JS challenge — Bandcamp, for
// one, is behind a client challenge and can't be a definition).

var WEB_DEFS = [
  {
    schemaVersion: 1,
    id: "dailymotion",
    name: "Dailymotion",
    siteUrl: "https://www.dailymotion.com",
    type: "json",
    // NOTE: "owner.screenname" is a literal flat key in the response — see
    // jsonPath.
    search: { url: "https://api.dailymotion.com/videos?search={q}&fields=title,url,duration,owner.screenname,thumbnail_240_url,views_total&limit=25" },
    rows: { path: "list" },
    fields: {
      title: { path: "title" },
      url: { path: "url" },
      uploader: { path: "owner.screenname" },
      durationSecs: { path: "duration" },
      thumbnail: { path: "thumbnail_240_url" },
      views: { path: "views_total" }
    }
  },
  {
    schemaVersion: 1,
    id: "archive",
    name: "Internet Archive",
    siteUrl: "https://archive.org",
    type: "json",
    // Title-scoped on purpose: full-text matching ranks podcast transcripts
    // that merely MENTION the artist above the recordings themselves.
    // Download count stands in for views; there is no duration in the search
    // API (only the item page knows), and the services/img endpoint serves
    // every item's thumbnail by identifier.
    search: { url: "https://archive.org/advancedsearch.php?q=title%3A({q})%20AND%20mediatype%3A(audio)&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=creator&fl%5B%5D=downloads&rows=25&output=json" },
    rows: { path: "response.docs" },
    fields: {
      title: { path: "title" },
      url: { path: "identifier", filters: [["prepend", "https://archive.org/details/"]] },
      uploader: { path: "creator" },
      thumbnail: { path: "identifier", filters: [["prepend", "https://archive.org/services/img/"]] },
      views: { path: "downloads" }
    }
  },
  {
    schemaVersion: 1,
    id: "peertube",
    name: "PeerTube",
    siteUrl: "https://sepiasearch.org",
    type: "json",
    // SepiaSearch indexes the PeerTube federation, so one definition searches
    // hundreds of instances; each row's `url` points at the video's own
    // instance, which yt-dlp's PeerTube extractor handles.
    search: { url: "https://sepiasearch.org/api/v1/search/videos?search={q}&count=25" },
    rows: { path: "data" },
    fields: {
      title: { path: "name" },
      url: { path: "url" },
      uploader: { path: "account.displayName" },
      durationSecs: { path: "duration" },
      thumbnail: { path: "thumbnailUrl" },
      views: { path: "views" }
    }
  }
];

// --- Validation -----------------------------------------------------------------

// Human-readable problems for a definition — what the settings paste box
// shows, and the tripwire proving every bundled def stays valid.
function validateWebIndexerDef(def, existingIds) {
  var problems = [];
  var d = def || {};
  var push = function (msg) {
    problems.push(msg);
  };
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(String(d.id || ""))) push("“id” must be 1–32 chars of a-z, 0-9, - or _");
  else if (existingIds && existingIds[d.id]) push("“id” “" + d.id + "” is already taken");
  if (!String(d.name || "").trim()) push("“name” is required");
  if (!/^https?:\/\//.test(String(d.siteUrl || ""))) push("“siteUrl” must be an http(s) URL");
  var type = String(d.type || "");
  if (type !== "json" && type !== "rss" && type !== "html") push("“type” must be json, rss or html");
  var searchUrl = d.search && d.search.url;
  if (!/^https?:\/\//.test(String(searchUrl || ""))) push("“search.url” must be an http(s) URL");
  else if (String(searchUrl).indexOf("{q}") === -1) push("“search.url” must contain {q}");
  if (type === "html") {
    var rowsSel = d.rows && d.rows.selector;
    if (!rowsSel) push("an html definition needs “rows.selector”");
    else {
      var parsedRows = parseSelector(rowsSel);
      if (parsedRows.error) push("“rows.selector”: " + parsedRows.error);
    }
  } else if (type === "json") {
    if (!d.rows || typeof d.rows.path !== "string") push("a json definition needs “rows.path” (\"\" for the response root)");
  }
  var fields = d.fields || {};
  var allowedFields = { title: 1, url: 1, uploader: 1, durationSecs: 1, thumbnail: 1, views: 1 };
  for (var key in fields) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    if (!allowedFields[key]) {
      push("unknown field “" + key + "”");
      continue;
    }
    var spec = fields[key] || {};
    var sources = 0;
    if (typeof spec.path === "string") sources++;
    if (spec.tag) sources++;
    if (spec.selector) sources++;
    if (sources !== 1 && !(type === "html" && spec.attribute && sources === 0)) push("field “" + key + "” needs exactly one source (path / tag / selector)");
    else if (type === "json" && typeof spec.path !== "string") push("field “" + key + "” must use “path” in a json definition");
    else if (type === "rss" && !spec.tag) push("field “" + key + "” must use “tag” in an rss definition");
    else if (type === "html" && spec.selector) {
      var parsedField = parseSelector(spec.selector);
      if (parsedField.error) push("field “" + key + "”: " + parsedField.error);
    }
    var filters = spec.filters || [];
    for (var f = 0; f < filters.length; f++) {
      var fname = filters[f] && filters[f][0];
      if (!KNOWN_WEB_FILTERS[fname]) push("field “" + key + "”: unknown filter “" + fname + "”");
      else if (filters[f].length !== KNOWN_WEB_FILTERS[fname]) push("field “" + key + "”: filter “" + fname + "” takes " + (KNOWN_WEB_FILTERS[fname] - 1) + " argument(s)");
      else if (fname === "regex") {
        try {
          new RegExp(filters[f][1]);
        } catch (e) {
          push("field “" + key + "”: regex “" + filters[f][1] + "” doesn't compile");
        }
      }
    }
  }
  if (!fields.title) push("“fields.title” is required");
  if (!fields.url) push("“fields.url” is required (the page URL yt-dlp will play)");
  if (d.limit !== undefined && !(d.limit >= 1 && d.limit <= 50)) push("“limit” must be 1–50");
  if (d.search && d.search.timeoutMs !== undefined && !(d.search.timeoutMs >= 2000 && d.search.timeoutMs <= 20000)) push("“search.timeoutMs” must be 2000–20000");
  if (d.search && d.search.minGapMs !== undefined && !(d.search.minGapMs >= 0 && d.search.minGapMs <= 60000)) push("“search.minGapMs” must be 0–60000");
  return problems;
}

// --- The sweep --------------------------------------------------------------------

function delay(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

// Per-HOST politeness: consecutive hits on one host are spaced by minGap +
// jitter, while different indexers run in parallel — a second same-host hit
// inside a second is the bot-wall signature; hits on different sites are
// unrelated.
var webHostChains = {};

function hostOf(url) {
  var m = /^https?:\/\/([^/]+)/i.exec(String(url || ""));
  return m ? m[1].toLowerCase() : "";
}

function throttledWebFetch(url, def, fetchFn, opts) {
  var host = hostOf(url);
  var minGap = (opts && opts.minGapMs !== undefined) ? opts.minGapMs : (def.search && def.search.minGapMs) || WEB_MIN_GAP_MS;
  var chain = webHostChains[host] || { tail: Promise.resolve(), lastAt: 0 };
  webHostChains[host] = chain;
  var run = chain.tail.then(function () {
    var wait = Math.max(0, chain.lastAt + minGap + Math.random() * WEB_GAP_JITTER_MS - Date.now());
    return delay(wait).then(function () {
      chain.lastAt = Date.now();
      return fetchFn(url, {
        method: "GET",
        headers: (def.search && def.search.headers) || undefined,
        timeoutMs: (def.search && def.search.timeoutMs) || WEB_TIMEOUT_MS
      });
    });
  });
  // The chain survives a failed request; the caller still sees the rejection.
  chain.tail = run.then(
    function () {
      return null;
    },
    function () {
      return null;
    }
  );
  // Resolves `{ status, body, url }` rather than the body alone, and a non-2xx
  // error carries `.status` too — the code is the most useful thing an indexer
  // ever tells us (403 is a bot wall, 404 a moved search path, 503 the site
  // being down). `url` is the final URL after redirects (absent on hosts older
  // than the field) — see redirectHijack for why it matters.
  return run.then(function (resp) {
    var status = Number(resp && resp.status) || 0;
    if (status < 200 || status >= 300) {
      var err = new Error("HTTP " + status);
      err.status = status;
      throw err;
    }
    return resp.text().then(function (body) {
      return { status: status, body: body, url: resp.url };
    });
  });
}

// The host a response REALLY came from, when it isn't the one asked — or null
// when the answer is honest (or the host is too old to say, `resp.url` absent).
// This is how national ISP blocking looks from inside a fetch: the request is
// 302'd to the regulator's notice page, which answers HTTP 200 with a page
// that naturally contains no result rows. Without this check that reads as
// "HTTP 200 · no results" — the stale-selectors diagnosis — sending whoever
// debugs it to exactly the wrong place. `www.` is stripped before comparing so
// a site canonicalising to/from its www form doesn't read as a hijack.
function redirectHijack(requestUrl, finalUrl) {
  var asked = hostOf(requestUrl);
  var got = hostOf(finalUrl);
  if (!asked || !got) return null;
  var strip = function (h) { return h.replace(/^www\./, ""); };
  return strip(asked) === strip(got) ? null : got;
}

function recordWebStat(id, ok, err) {
  var s = webIndexerStats[id] || { ok: 0, fail: 0, lastError: null };
  webIndexerStats[id] = s;
  if (ok) s.ok++;
  else {
    s.fail++;
    s.lastError = err || null;
  }
}

// Round-robin the per-site lists together so every site's best results reach
// the top of the merged list — plain concatenation would bury the second and
// third site under the first's 25 rows. Capped in total. Pure; exported for
// tests.
function interleaveBySite(lists, cap) {
  var out = [];
  var max = 0;
  for (var i = 0; i < lists.length; i++) max = Math.max(max, lists[i].length);
  for (var r = 0; r < max; r++) {
    for (var l = 0; l < lists.length; l++) {
      if (r < lists[l].length && out.length < cap) out.push(lists[l][r]);
    }
  }
  return out;
}

// Search every enabled definition, in parallel across hosts, failures
// isolated: a dead site records a stat and reports its error in `engines`
// while the others' rows go on unbothered — the sweep itself never rejects.
// Resolves { candidates, engines } where engines is one entry per def:
// { id, name, status, count, error } (error null when it answered).
function webSearchAll(defs, query, fetchFn, opts) {
  var list = defs || [];
  var q = String(query == null ? "" : query).trim();
  if (!q || !list.length) return Promise.resolve({ candidates: [], engines: [] });
  var jobs = [];
  for (var i = 0; i < list.length; i++) {
    (function (def) {
      var url = buildWebSearchUrl(def, q);
      jobs.push(
        throttledWebFetch(url, def, fetchFn, opts)
          .then(function (res) {
            var rows = runWebDefOnBody(def, res.body);
            // Zero rows from a host we never asked is a block page wearing a
            // 200, not an empty answer — say so, as a failure. Only when zero:
            // a mirror redirect that still parses fine is results, not a fault.
            var hijack = rows.length ? null : redirectHijack(url, res.url);
            if (hijack) {
              var msg = "redirected to " + hijack + " — the site looks blocked on your network";
              recordWebStat(def.id, false, msg);
              return { id: def.id, name: def.name, status: res.status, count: 0, error: msg, rows: [] };
            }
            recordWebStat(def.id, true);
            return { id: def.id, name: def.name, status: res.status, count: rows.length, error: null, rows: rows };
          })
          .catch(function (e) {
            recordWebStat(def.id, false, errText(e));
            console.error("[ytdlp] web indexer " + def.id + " failed:", e);
            // status 0 = "never got a response at all" — a timeout or a DNS
            // failure, a different diagnosis from a site that answered 403.
            return { id: def.id, name: def.name, status: (e && e.status) || 0, count: 0, error: errText(e), rows: [] };
          })
      );
    })(list[i]);
  }
  return Promise.all(jobs).then(function (results) {
    var lists = [];
    var engines = [];
    for (var r = 0; r < results.length; r++) {
      lists.push(results[r].rows);
      engines.push({
        id: results[r].id, name: results[r].name, status: results[r].status,
        count: results[r].count, error: results[r].error
      });
    }
    return { candidates: interleaveBySite(lists, WEB_TOTAL_ROW_CAP), engines: engines };
  });
}

// The definitions currently in force: bundled ones minus the user's disables,
// plus their custom ones (validated at paste time).
function enabledWebDefs() {
  var out = [];
  for (var i = 0; i < WEB_DEFS.length; i++) {
    if (!webIndexersDisabled[WEB_DEFS[i].id]) out.push(WEB_DEFS[i]);
  }
  for (var c = 0; c < customWebIndexers.length; c++) {
    if (!webIndexersDisabled[customWebIndexers[c].id]) out.push(customWebIndexers[c]);
  }
  return out;
}

function webDefById(id) {
  var all = WEB_DEFS.concat(customWebIndexers);
  for (var i = 0; i < all.length; i++) {
    if (all[i].id === id) return all[i];
  }
  return null;
}

// Cached sweep for the sidebar (same TTL and non-empty-only rule as the
// yt-dlp searches — see runSearchFull). The enabled def ids are part of the
// key so toggling a site in settings never serves the old mix.
async function runWebSearch(api, query) {
  var q = String(query == null ? "" : query).trim();
  var defs = enabledWebDefs();
  if (!q || !defs.length) return { candidates: [], engines: [] };
  var ids = [];
  for (var i = 0; i < defs.length; i++) ids.push(defs[i].id);
  var cacheKey = JSON.stringify(["web", q, ids]);
  var cached = cacheGet(searchCache, cacheKey, Date.now());
  if (!cached) {
    cached = await webSearchAll(defs, q, function (url, init) { return api.network.fetch(url, withClientUserAgent(init)); });
    if (cached.candidates.length) cachePut(searchCache, cacheKey, cached, Date.now() + SEARCH_CACHE_TTL_MS, CACHE_MAX_ENTRIES);
  }
  // Hand every caller its own candidate objects — same reason as
  // cloneSearchResult: the view keeps results in state and must not share
  // objects with the cache.
  return {
    candidates: cached.candidates.map(function (c) { return Object.assign({}, c); }),
    engines: cached.engines.map(function (e) { return Object.assign({}, e); })
  };
}

// One line saying how the sweep went, for under the Web tab's results:
// "Dailymotion 25 · Internet Archive 3 · PeerTube: HTTP 403". The error TEXT
// is shown, not the status code — a redirect hijack fails with a healthy
// status 200 and the whole diagnosis lives in the message. Pure; exported
// for tests.
function webEngineSummary(engines) {
  var bits = [];
  var list = engines || [];
  for (var i = 0; i < list.length; i++) {
    var e = list[i];
    if (e.error) bits.push(e.name + ": " + e.error);
    else bits.push(e.name + " " + e.count);
  }
  return bits.join("  ·  ");
}

// --- Catalog ----------------------------------------------------------------------
//
// The easy path for adding a site: a curated list of ready-made definitions,
// hosted in the plugin's own repository and fetched at runtime — so a new
// site reaches every user the moment it lands on main, never waiting for a
// plugin release. One click installs an entry as a custom indexer: same
// storage, same toggle / View JSON / Remove as a pasted one.
var WEB_CATALOG_URL = "https://raw.githubusercontent.com/outcast1000/viboplr-ytdlp/main/webindexers/catalog.json";
var webCatalog = null;      // null until fetched; then { entries: [...] }
var webCatalogError = null; // errText of the last failed fetch
var webCatalogBusy = false;

// Parse a catalog body into { entries, problems }. Every entry must be a
// VALID definition on its own (empty existingIds — installed-ness is the
// UI's question, not the catalog's); invalid ones are dropped and named in
// `problems` rather than sinking the rest. Pure; exported for tests.
function parseWebCatalog(bodyText) {
  var entries = [];
  var problems = [];
  var parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch (e) {
    return { entries: entries, problems: ["catalog isn't valid JSON: " + errText(e)] };
  }
  var list = parsed && Object.prototype.toString.call(parsed.indexers) === "[object Array]" ? parsed.indexers : null;
  if (!list) return { entries: entries, problems: ["catalog has no “indexers” array"] };
  for (var i = 0; i < list.length; i++) {
    var def = list[i];
    var defProblems = validateWebIndexerDef(def, {});
    if (defProblems.length) {
      problems.push("“" + ((def && def.name) || (def && def.id) || "entry " + (i + 1)) + "”: " + defProblems.join(" · "));
    } else {
      entries.push(def);
    }
  }
  return { entries: entries, problems: problems };
}

// --- Settings surface -----------------------------------------------------------

function webSiteLabel(u) {
  var m = /^https?:\/\/(?:www\.)?([^/]+)/i.exec(String(u || ""));
  return m ? m[1] : String(u || "");
}

// The Web indexers block: one toggle per definition (bundled + pasted), with a
// session health note, and the paste box for adding definitions. Rendered as
// data because the def list is data — a pasted def gets its row on the next
// render with no code involved.
function webIndexerSettingsRows() {
  var rows = [];
  rows.push({
    type: "text", className: "ds-empty",
    content: "The sidebar's Web tab searches these sites directly (plain HTTP — yt-dlp is only used to play what you pick). Each site is a JSON definition; paste your own below to search any site yt-dlp supports."
  });
  var all = WEB_DEFS.concat(customWebIndexers);
  for (var i = 0; i < all.length; i++) {
    var def = all[i];
    var stat = webIndexerStats[def.id];
    var health = stat
      ? stat.ok + " ok · " + stat.fail + " failed" + (stat.lastError ? " (" + stat.lastError + ")" : "")
      : "not asked yet this session";
    var custom = i >= WEB_DEFS.length;
    rows.push({
      type: "settings-row",
      label: "Search " + def.name,
      description: webSiteLabel(def.siteUrl) + " · " + health + (custom ? " · added by you" : ""),
      control: { type: "toggle", label: "", action: "ytdlp-webidx-" + def.id, checked: !webIndexersDisabled[def.id] }
    });
    rows.push({
      type: "settings-row",
      label: "",
      description: custom ? "Show this definition's JSON below, or remove it." : "Show this definition's JSON below (copy it as a starting point for your own).",
      control: {
        type: "layout",
        direction: "horizontal",
        children: [{ type: "button", label: "View JSON", action: "ytdlp-webview-" + def.id, variant: "secondary" }].concat(
          custom ? [{ type: "button", label: "Remove", action: "ytdlp-webdel-" + def.id, variant: "secondary" }] : []
        )
      }
    });
  }
  // The catalog: the one-click way in. Listed before the paste box because
  // it's the path most users should take.
  rows.push({
    type: "settings-row",
    label: "More sites — the indexer catalog",
    description:
      "A curated list of ready-made definitions, fetched from the plugin's repository — new sites arrive there without waiting for a plugin update. " +
      "One click adds a site; it joins the list above where you can toggle, inspect or remove it like any other.",
    control: {
      type: "button",
      label: webCatalogBusy ? "Fetching…" : (webCatalog ? "Refresh catalog" : "Browse catalog"),
      action: "ytdlp-web-catalog",
      variant: webCatalog ? "secondary" : "accent",
      disabled: webCatalogBusy
    }
  });
  if (webCatalogError) {
    rows.push({ type: "text", className: "ds-banner ds-banner--error", content: "Couldn't fetch the catalog: " + webCatalogError });
  }
  if (webCatalog) {
    if (!webCatalog.entries.length) {
      rows.push({ type: "text", className: "ds-empty", content: "The catalog has nothing new right now." });
    }
    for (var ce = 0; ce < webCatalog.entries.length; ce++) {
      var entry = webCatalog.entries[ce];
      var installed = !!webDefById(entry.id);
      rows.push({
        type: "settings-row",
        label: entry.name,
        description: webSiteLabel(entry.siteUrl) + (entry.description ? " · " + entry.description : ""),
        control: installed
          ? { type: "button", label: "Added ✓", action: "ytdlp-webcat-add", data: { id: entry.id }, variant: "secondary", disabled: true }
          : { type: "button", label: "Add", action: "ytdlp-webcat-add", data: { id: entry.id }, variant: "accent" }
      });
    }
  }
  rows.push({
    type: "settings-row",
    label: "Add or import web indexers",
    description:
      "Paste one indexer definition, a JSON array of them, or a LINK to a definition file (a gist, a repo raw URL) and press Add — importing several at once works. " +
      "“View JSON” above fills this box with an existing definition to copy or tweak, and “Export all” fills it with every " +
      "indexer as an array. A definition says how to search one site; see the plugin's README for the format.",
    control: { type: "text-input", placeholder: "{ \"id\": \"mysite\", … }  ·  [ {…}, {…} ]  ·  https://…/mysite.json", action: "ytdlp-web-draft", value: webIndexerDraft, multiline: true, rows: 6 }
  });
  rows.push({
    type: "settings-row",
    label: "",
    description: "",
    control: {
      type: "layout",
      direction: "horizontal",
      children: [
        { type: "button", label: "Add / import", action: "ytdlp-web-add", variant: "accent" },
        { type: "button", label: "Export all", action: "ytdlp-web-export", variant: "secondary" },
        { type: "button", label: "Clear box", action: "ytdlp-web-clear", variant: "secondary" }
      ]
    }
  });
  return rows;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
// Pure: the host-drawn header over the sidebar view (api.ui.setViewHeader).
// It says whether yt-dlp works, in one word, plus which tools it found; the fix
// for a missing yt-dlp stays in makeMissingDepNote's banner. A missing ffmpeg
// is no problem worth a banner (everything still works, minus merging and
// conversion), so its install button sits in the header. `null` = nothing
// known yet (the manifest's subtitle stands).
var VIEW_HEADER_SUBTITLE = "YouTube, SoundCloud, Bandcamp and 1000+ other sites";
function viewHeaderFor(t) {
  if (!t || !t.loaded) return null;
  if (!t.ytdlp) {
    return { subtitle: VIEW_HEADER_SUBTITLE, status: { variant: "error", label: "yt-dlp missing" }, actions: [] };
  }
  var sub = (t.ytdlp === "unknown" ? "yt-dlp installed" : "yt-dlp " + t.ytdlp) +
    " · " + (t.ffmpeg ? "ffmpeg found" : "no ffmpeg (no merging or conversion)");
  var outdated = t.ytdlp !== "unknown" && t.latest && isOlderVersion(t.ytdlp, t.latest);
  return {
    subtitle: sub,
    status: outdated ? { variant: "warning", label: "Update available" } : { variant: "success", label: "Ready" },
    actions: t.ffmpeg ? [] : [{ label: "Install ffmpeg", action: "ytdlp-install-ffmpeg", variant: "secondary" }]
  };
}

// Sends the header only when it changed: renderSearchView runs on every
// keystroke-level state change, and each setViewHeader re-renders the host.
var lastViewHeader = null;
function pushViewHeader(api) {
  if (!api || !api.ui || typeof api.ui.setViewHeader !== "function") return; // hosts < 1.0.77
  var header = viewHeaderFor({ loaded: statusLoaded, ytdlp: ytDlpVersion, ffmpeg: ffmpegVersion, latest: ytDlpLatest });
  if (!header) return;
  var key = JSON.stringify(header);
  if (key === lastViewHeader) return;
  lastViewHeader = key;
  api.ui.setViewHeader("ytdlp-search", header);
}

function makeMissingDepNote() {
  if (!statusLoaded || ytDlpVersion) return null;
  return {
    type: "layout", direction: "horizontal", className: "ds-banner ds-banner--error",
    children: [
      { type: "text", content: "yt-dlp isn't installed, so this plugin can't search, play or download." },
      { type: "button", label: "Install yt-dlp", action: "ytdlp-install-ytdlp", variant: "accent" }
    ]
  };
}

// Install a missing tool: the host's own install dialog for it (it refuses a
// tool this manifest doesn't list), then a few minutes of re-reading the host's
// status, since the host tells a plugin nothing when an install finishes and
// the status is otherwise read once per activation. Cache-only reads, so the
// polling costs nothing; it stops as soon as the tool is there.
var toolRecheckIntervalMs = 3000;
var TOOL_RECHECK_LIMIT = 100; // × 3s ≈ 5 minutes
var toolRecheckTimer = null;

function toolInstalled(name) {
  return name === "ffmpeg" ? !!ffmpegVersion : !!ytDlpVersion;
}

function requestTool(api, name, feature) {
  var payload = { name: name };
  if (feature) payload.feature = feature;
  api.ui.requestAction("require-dependency", payload);
  watchToolStatus(api, name);
}

function watchToolStatus(api, name) {
  if (toolRecheckTimer) clearTimeout(toolRecheckTimer);
  var left = TOOL_RECHECK_LIMIT;
  function tick() {
    toolRecheckTimer = null;
    loadToolStatus(api).then(function () {
      if (toolInstalled(name)) {
        renderSettings(api);
        renderSearchView(api);
        return;
      }
      left -= 1;
      if (left > 0) toolRecheckTimer = setTimeout(tick, toolRecheckIntervalMs);
    }).catch(function (e) {
      api.log("warn", "Couldn't re-read " + name + " status: " + (e && e.message ? e.message : e), "ytdlp");
    });
  }
  toolRecheckTimer = setTimeout(tick, toolRecheckIntervalMs);
}

// Build one track-row-list item from a search/resolve candidate at display
// position `pos`. Folds the view count — and, when debug scoring is on, the
// score breakdown — into the subtitle. `opts.chosen` marks the row the resolver
// actually picked (leading ✓). `opts.profile` folds the PROFILE score breakdown
// (Tuning tab) instead of the view-rerank one. Shared by the search list, the
// "Last resolve" debug panel and the Tuning tab so all render identically.
function buildResultRow(c, pos, opts) {
  opts = opts || {};
  var parsed = parseTrackTitle(c.title, c.uploader);
  var artist = parsed.artist || c.uploader || "";
  // Fold the view count into the subtitle line ("Artist · 1.5B views").
  // track-row-list has no dedicated views field, and views is the signal the
  // user wants to see to spot the real music video.
  var viewsLabel = formatViews(c.views);
  var subtitle = artist && viewsLabel ? artist + " · " + viewsLabel : (artist || viewsLabel);
  // Web-indexer rows carry the site that found them — a merged sweep is
  // unreadable without knowing which row came from where.
  if (c.site) subtitle = subtitle ? subtitle + " · " + c.site : c.site;
  // Fold the ranking score breakdown into the subtitle so you can see why this
  // result placed where it did — the profile breakdown in the Tuning tab, else
  // (when debug scoring is on) the view-rerank one.
  var dbg = opts.profile ? formatProfileScore(c) : (debugScoring ? formatScoreDebug(c, pos) : "");
  if (dbg) subtitle = subtitle ? subtitle + "  ·  " + dbg : dbg;
  return {
    id: encodeRef(c.url),
    title: (opts.chosen ? "✓ " : "") + (parsed.title || c.title || c.url),
    subtitle: subtitle,
    duration: formatDuration(c.durationSecs),
    imageUrl: thumbFor(c.url, c.thumbnail),
    action: "ytdlp-play-one",
    // Carry the audio ref + metadata so the host builds a native right-click
    // menu (Play / Enqueue / Play Next), resolves artwork by name, and allows
    // drag-to-queue — all without a DB id.
    path: encodeRef(c.url),
    artistName: artist || null,
    durationSecs: c.durationSecs != null ? c.durationSecs : null
  };
}

// ---------------------------------------------------------------------------
// The "Recent" tab — what yt-dlp did for each recent request, newest first.
// ---------------------------------------------------------------------------

var RECENT_KIND_LABELS = {
  "stream resolve by metadata": "Playback fallback — found by name",
  "stream resolve by uri": "Play a yt-dlp track",
  "stream resolve by legacy uri": "Play an old YouTube link",
  "watch video": "Watch YouTube video",
  "download track": "Download",
  "download preview": "Download — check what will be fetched",
  "download resolve": "Download",
  "download resolve by metadata": "Download — found by name"
};

// How each kind of request reads when it ended well ("ok") or came up empty
// ("warn"). Kinds not listed are playback resolves.
var RECENT_KIND_STATUS = {
  "watch video": { ok: "Queued", warn: "No video found" },
  "download track": { ok: "Opened the download window", warn: "No match found" },
  "download preview": { ok: "Previewed", warn: "Couldn't preview" },
  "download resolve": { ok: "Downloaded", warn: "Not downloaded" },
  "download resolve by metadata": { ok: "Downloaded", warn: "Not downloaded" }
};

// Pure: what a trace reads as at a glance. Exported for tests.
function recentStatus(trace) {
  if (!trace.result) return { icon: "⏳", label: "Running" };
  if (trace.cancelled) return { icon: "⊘", label: "Cancelled" };
  if (trace.result.level === "error") return { icon: "✕", label: "Failed" };
  var labels = RECENT_KIND_STATUS[trace.kind] || { ok: "Handed to the app", warn: "Nothing playable" };
  if (trace.result.level === "warn") return { icon: "⚠", label: labels.warn };
  return { icon: "✓", label: labels.ok };
}

function pad2(n) { return n < 10 ? "0" + n : String(n); }
function clockTime(ms) {
  var d = new Date(ms);
  return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Pure: one trace's step lines as "+2.6s  text", oldest first. The header
// (request + context) is the section's own title/meta, so the first two lines
// are skipped; the exec plumbing is kept only on request. Exported for tests.
function recentTraceLines(trace, showCommands) {
  var out = [];
  var lines = trace.lines || [];
  for (var i = 2; i < lines.length; i++) {
    var l = lines[i];
    if (l.command && !showCommands) continue;
    var mark = l.level === "error" ? "✕ " : l.level === "warn" ? "⚠ " : "  ";
    out.push("+" + ((l.at - trace.startedAt) / 1000).toFixed(1) + "s " + mark + l.msg);
  }
  return out;
}

// Pure: the one-line summary under a trace's title. Exported for tests.
function recentTraceMeta(trace, now) {
  var parts = [RECENT_KIND_LABELS[trace.kind] || trace.kind, clockTime(trace.startedAt)];
  var end = trace.result ? trace.result.at : now;
  parts.push((trace.result ? "took " : "running for ") + fmtMs(end - trace.startedAt));
  var st = recentStatus(trace);
  parts.push(st.label + (trace.result ? " — " + trace.result.outcome : ""));
  return parts.join(" · ");
}

function appendRecentView(children) {
  children.push({
    type: "toolbar", title: "Recent requests",
    buttons: recentTraces.length ? [{ label: "Clear", action: "ytdlp-recent-clear", icon: "✕" }] : []
  });
  children.push({
    type: "toggle", label: "Show yt-dlp commands", action: "ytdlp-recent-commands", checked: recentShowCommands,
    description: "Include each yt-dlp command line and its exit status — what to paste into a bug report."
  });
  if (!recentTraces.length) {
    children.push({
      type: "text", className: "ds-empty",
      content: "Nothing yet. Every time the app asks yt-dlp for a track — to play a YouTube result, to stand in for a song it can't find elsewhere, to watch a video or to download — the steps it took show up here."
    });
    return;
  }
  children.push({
    type: "text", className: "ds-empty",
    content: "What yt-dlp did for the last " + recentTraces.length + " request(s), newest first. “Handed to the app” means yt-dlp found a stream; whether it then played shows on the track's row in the queue — click a “Couldn't play” note there for the player's side."
  });
  var now = Date.now();
  for (var i = recentTraces.length - 1; i >= 0; i--) {
    var t = recentTraces[i];
    var st = recentStatus(t);
    var lines = recentTraceLines(t, recentShowCommands);
    var body = [{ type: "text", className: "ds-empty", content: recentTraceMeta(t, now) }];
    if (lines.length) {
      body.push({
        type: "text",
        content: "<pre style=\"white-space:pre-wrap;word-break:break-word;margin:4px 0 0;font-size:11px;line-height:1.45\">" +
          escapeHtml(lines.join("\n")) + "</pre>"
      });
    }
    children.push({ type: "section", title: st.icon + " " + t.subject, children: body });
  }
}

// The "Last resolve" tab: the candidates the most recent AUTOMATED resolve
// (playback/download fallback or "Watch YouTube video") considered, ranked by
// the profile it used, with the winning pick ✓ and the same per-signal
// breakdown as the Tuning tab. Shows an empty state until something resolves.
function appendResolveView(children) {
  var lr = lastResolve;
  children.push({
    type: "toolbar", title: "Last resolve",
    buttons: lr ? [{ label: "Clear", action: "ytdlp-clear-resolve", icon: "✕" }] : []
  });
  if (!lr) {
    children.push({
      type: "text", className: "ds-empty",
      content: "No automated resolve captured yet. Play a track that resolves through yt-dlp — a Spotify track, a library miss, or the “Watch YouTube video” action — and the candidates it scored (and the one it picked) appear here."
    });
    return;
  }
  var srcLabel = (SOURCES[lr.source] && SOURCES[lr.source].label) || lr.source;
  var profileLabel = lr.profile ? (lr.profile.charAt(0).toUpperCase() + lr.profile.slice(1)) : "—";
  var meta = ["Profile: " + profileLabel, "source: " + srcLabel];
  if (lr.target != null) meta.push("target " + formatDuration(lr.target));
  meta.push((lr.candidates ? lr.candidates.length : 0) + " candidate" + ((lr.candidates && lr.candidates.length === 1) ? "" : "s"));
  children.push({ type: "text", content: lr.kind + " · “" + lr.query + "”" });
  children.push({ type: "text", content: meta.join("  ·  "), className: "ds-empty" });
  if (lr.candidates && lr.candidates.length) {
    var rows = [];
    for (var r = 0; r < lr.candidates.length; r++) {
      var rc = lr.candidates[r];
      rows.push(buildResultRow(rc, r, { profile: true, chosen: !!(lr.chosen && rc.url === lr.chosen.url) }));
    }
    children.push({
      type: "track-row-list", selectable: true, items: rows,
      actions: [
        { id: "ytdlp-play", label: "Play", icon: "▶" },
        { id: "ytdlp-watch", label: "Watch", icon: "🎬" },
        { id: "ytdlp-download", label: "Download", icon: "⬇" }
      ]
    });
  } else {
    children.push({ type: "text", content: "No candidates were returned for this resolve.", className: "ds-empty" });
  }
}

// The Tuning tab: pick a profile, run a real search, and see it ranked by that
// profile with a full per-signal breakdown — editing any weight re-ranks live.
// The edited profile IS the live one, so tuning changes real resolves too.
// Build the ranked-results column node(s) for the current tuning state.
function buildTuningResults(profile) {
  if (tuneBusy) return [{ type: "loading", message: "Searching…" }];
  if (tuneResults == null) {
    return [{ type: "text", className: "ds-empty", content: "Enter a query and press Run to rank candidates with this profile." }];
  }
  if (tuneResults.length === 0) {
    return [{ type: "text", className: "ds-empty", content: "No results for that query." }];
  }
  var ranked = rankByProfile(tuneResults, profile, tuneTarget);
  var items = [];
  for (var r = 0; r < ranked.length; r++) items.push(buildResultRow(ranked[r], r, { profile: true, chosen: r === 0 }));
  return [{
    type: "track-row-list", selectable: true, items: items,
    actions: [
      { id: "ytdlp-play", label: "Play", icon: "▶" },
      { id: "ytdlp-watch", label: "Watch", icon: "🎬" },
      { id: "ytdlp-download", label: "Download", icon: "⬇" }
    ]
  }];
}

function appendTuningView(children) {
  var profile = tuneProfile === "video" ? scoringVideo : scoringAudio;
  var realPath = tuneProfile === "video"
    ? "the “Watch YouTube video” action and preferVideo streaming"
    : "playback / download fallback (Spotify tracks, library misses)";

  // Full-width header.
  children.push({
    type: "toolbar", title: "Scoring tuning",
    buttons: [{ label: "Reset " + tuneProfile + " to defaults", action: "ytdlp-tune-reset", icon: "↺" }]
  });
  children.push({
    type: "text", className: "ds-empty",
    content: "Rank a real search with the " + tuneProfile + " profile to see why each pick wins. " +
      "Edit any weight and the results re-rank instantly. This is exactly how " + realPath + " chooses its result."
  });

  // Left column: all the controls (profile, query, target, weights, signals).
  var controls = [];
  controls.push({
    type: "tabs", action: "ytdlp-tune-profile", activeTab: tuneProfile,
    tabs: [{ id: "audio", label: "Audio profile" }, { id: "video", label: "Video profile" }]
  });
  controls.push({
    type: "search-input", action: "ytdlp-tune-run", value: tuneQuery,
    placeholder: "Search query, e.g. creep radiohead",
    buttonLabel: tuneBusy ? "…" : "Run"
  });
  controls.push({
    type: "settings-row", label: "Target duration",
    description: "Optional — the known track length the duration-match weight scores against (e.g. 3:58 or 238). Blank ignores duration.",
    control: {
      type: "text-input", action: "ytdlp-tune-target",
      placeholder: "m:ss or seconds",
      value: tuneTargetRaw != null ? tuneTargetRaw : (tuneTarget != null ? String(tuneTarget) : "")
    }
  });
  // Param editors, grouped by kind. Each input shows the raw typed text if the
  // user has touched it this session, else the live profile value.
  var weightRows = [], flagRows = [];
  for (var i = 0; i < SCORING_PARAMS.length; i++) {
    var sp = SCORING_PARAMS[i];
    var val = tuneParamText[sp.key] != null ? tuneParamText[sp.key] : String(profile[sp.key]);
    var row = {
      type: "settings-row", label: sp.label,
      control: { type: "text-input", action: "ytdlp-tune-p-" + sp.key, value: val, placeholder: "0" }
    };
    (sp.type === "weight" ? weightRows : flagRows).push(row);
  }
  controls.push({ type: "section", title: "Weights (multipliers)", children: weightRows });
  controls.push({ type: "section", title: "Keyword & channel signals (+ favor / − penalize)", children: flagRows });

  // Right column: the live ranked results.
  var results = [{ type: "section", title: "Ranked results", children: buildTuningResults(profile) }];

  // Two columns side by side (stacks on a narrow view — see plugin-layout-columns).
  children.push({
    type: "layout", direction: "horizontal", className: "plugin-layout-columns",
    children: [
      { type: "layout", direction: "vertical", children: controls },
      { type: "layout", direction: "vertical", children: results }
    ]
  });
}

function renderSearchView(api) {
  pushViewHeader(api);
  var children = [];
  var note = makeMissingDepNote();
  if (note) children.push(note);

  // Source tabs (which extractor the search box queries) + the debug-only Tuning
  // and Last-resolve tabs that only exist while debug scoring is on.
  var sourceTabs = [];
  for (var i = 0; i < SOURCE_ORDER.length; i++) {
    var k = SOURCE_ORDER[i];
    sourceTabs.push({ id: k, label: SOURCES[k].label });
  }
  sourceTabs.push({ id: "__recent", label: "🕘 Recent" });
  if (debugScoring) {
    sourceTabs.push({ id: "__tune", label: "🔧 Tuning" });
    sourceTabs.push({ id: "__resolve", label: "🧭 Last resolve" });
  }
  var activeTab = recentOpen ? "__recent"
    : (resolveOpen && debugScoring) ? "__resolve"
    : (tuneOpen && debugScoring) ? "__tune" : searchSource;
  children.push({ type: "tabs", tabs: sourceTabs, activeTab: activeTab, action: "ytdlp-source" });

  if (recentOpen) {
    appendRecentView(children);
    api.ui.setViewData("ytdlp-search", { type: "layout", direction: "vertical", children: children }, { scrollKey: "__recent" });
    return;
  }

  // The debug tabs replace the search UI within the same sidebar item.
  if (tuneOpen && debugScoring) {
    appendTuningView(children);
    api.ui.setViewData("ytdlp-search", { type: "layout", direction: "vertical", children: children }, { scrollKey: "__tune" });
    return;
  }
  if (resolveOpen && debugScoring) {
    appendResolveView(children);
    api.ui.setViewData("ytdlp-search", { type: "layout", direction: "vertical", children: children }, { scrollKey: "__resolve" });
    return;
  }

  var st = stateFor(searchSource);
  var isLink = searchSource === "link";
  var isWeb = searchSource === "web";
  var busy = searching && searchingSource === searchSource;
  var webDefs = isWeb ? enabledWebDefs() : [];
  var webNames = webDefs.map(function (d) { return d.name; }).join(", ");
  children.push({
    type: "search-input",
    placeholder: isLink
      ? "Paste a link — a video, playlist, album or set…"
      : isWeb
        ? (webDefs.length ? "Search " + webNames + ", or paste a URL…" : "All web indexers are off — enable them in Settings → yt-dlp")
        : "Search " + (SOURCES[searchSource] ? SOURCES[searchSource].label : "") + ", or paste a URL…",
    action: "ytdlp-search-submit",
    value: st.query,
    // Newer hosts keep each tab's typed text separate (stateKey) and offer a
    // one-click paste-and-fetch button on the Link tab; older hosts ignore both.
    stateKey: searchSource,
    pasteButton: isLink,
    buttonLabel: busy ? "Cancel" : (isLink ? "Fetch" : "Search")
  });

  // How the last web sweep went, per site — successes with their row counts,
  // failures with the most diagnostic thing available (usually the HTTP code).
  // Rendered above the list so a half-failed sweep is visible next to the
  // rows the working sites still delivered.
  if (isWeb && !busy && st.webEngines && st.webEngines.length) {
    children.push({ type: "text", content: webEngineSummary(st.webEngines), className: "ds-empty" });
  }

  var results = st.results;
  var isPlaylist = !busy && isLink && results != null && results.length > 1;
  if (isPlaylist) {
    // Playlist header — a leading toolbar node, so the host hoists it into the
    // sticky area next to the tabs/search box. Title + TRUE count (playlist_count
    // when yt-dlp reports one), and whole-list actions that don't require a
    // selection. Play all passes playlist context so the queue shows its banner.
    var total = (st.meta && st.meta.count) || results.length;
    children.push({
      type: "toolbar",
      title: ((st.meta && st.meta.title) || "Fetched link") + " · " + total + " tracks",
      buttons: [
        { label: "Play all", action: "ytdlp-link-play-all", variant: "accent", icon: "▶" },
        { label: "Queue all", action: "ytdlp-link-queue-all", icon: "+" }
      ]
    });
  }

  if (busy) {
    children.push({ type: "loading", message: isLink ? "Fetching…" : "Searching…" });
  } else if (results && results.length > 0) {
    if (isLink && results.length >= LINK_MAX) {
      var of = st.meta && st.meta.count && st.meta.count > results.length ? " of " + st.meta.count : "";
      children.push({ type: "text",
        content: "Showing the first " + LINK_MAX + of + " tracks from this link.",
        className: "ds-empty" });
    }
    var items = [];
    for (var j = 0; j < results.length; j++) items.push(buildResultRow(results[j], j));
    children.push({
      type: "track-row-list",
      selectable: true,
      // Fetched playlists keep their source order — number the rows like an album.
      numbered: isPlaylist,
      items: items,
      actions: [
        { id: "ytdlp-play", label: "Play", icon: "▶" },
        { id: "ytdlp-queue", label: "Queue", icon: "+" },
        { id: "ytdlp-watch", label: "Watch", icon: "🎬" },
        { id: "ytdlp-queue-video", label: "Queue video", icon: "📼" },
        { id: "ytdlp-download", label: "Download", icon: "⬇" }
      ]
    });
  } else if (results && results.length === 0) {
    children.push({ type: "text",
      content: (isLink && st.query && !isHttpUrl(st.query))
        ? "That doesn't look like a link — paste a full URL starting with http(s)://."
        : (isWeb && !webDefs.length)
          ? "All web indexers are turned off. Enable them under Settings → yt-dlp → Web search."
          : "No results.",
      className: "ds-empty" });
  } else {
    children.push({ type: "text",
      content: isLink
        ? "Paste a link to a video, playlist, album or set. The tracks appear here to play, queue or download."
        : isWeb
          ? (webDefs.length
            ? "Search " + webNames + " directly — the results play through yt-dlp like any other tab. Add or edit sites under Settings → yt-dlp → Web search."
            : "All web indexers are turned off. Enable them under Settings → yt-dlp → Web search.")
          : "Search or paste a link. Play/Queue listen as audio; Watch opens the video; Download lets you pick the format (incl. MP4).",
      className: "ds-empty" });
  }

  api.ui.setViewData("ytdlp-search", { type: "layout", direction: "vertical", children: children }, { scrollKey: searchSource });
}

function signInSettingsSection() {
  var button = function (label, action, variant) {
    return { type: "button", label: label, action: action, variant: variant, disabled: signingIn };
  };
  return {
    type: "section", title: "YouTube sign-in", children: [{
      type: "settings-row",
      label: signingIn ? "Waiting for you to sign in…" : !signedIn ? "Not signed in"
        : signInRefused ? "YouTube refused this sign-in" : "Signed in",
      description: (signedIn && signInRefused ? "It may have expired. Sign in again to renew it. " : "")
        + "When YouTube answers with its \"confirm you're not a bot\" check, play or download the song as a signed-in account instead. Other requests stay anonymous, and searches never use it. "
        + "Use a spare Google account: YouTube can suspend an account used this way."
        + (signedIn ? " Signing out deletes the sign-in from this computer; the account's own device list may still show it." : ""),
      control: !signedIn ? button("Sign in…", "ytdlp-sign-in", "accent")
        : signInRefused ? { type: "layout", direction: "horizontal", children: [
            button("Sign in again…", "ytdlp-sign-in", "accent"), button("Sign out", "ytdlp-sign-out", "secondary")] }
        : button("Sign out", "ytdlp-sign-out", "secondary")
    }]
  };
}

function renderSettings(api) {
  api.ui.setViewData("ytdlp-settings", {
    type: "layout", direction: "vertical", children: [
      {
        type: "section", title: "Playback", children: [{
          type: "settings-row",
          label: "Playback mode",
          description: playbackMode === "stream"
            ? "Stream directly when possible, downloading only as a fallback (faster start)."
            : "Always download before playing (most reliable).",
          control: {
            type: "select", action: "ytdlp-playback-mode", value: playbackMode,
            options: [
              { value: "stream", label: "Stream (hybrid)" },
              { value: "download", label: "Download then play" }
            ]
          }
        }, {
          type: "settings-row",
          label: "Max video quality",
          description: "Highest video resolution to stream or download. Streaming above 720p needs the native (mpv) playback engine — it merges the separate video and audio streams; the browser engine tops out at the muxed 360–720p stream. Also the default for video downloads.",
          control: {
            type: "select", action: "ytdlp-max-res", value: String(maxVideoHeight),
            options: VIDEO_RESOLUTIONS.map(function (r) {
              return { value: String(r.height), label: r.height === 0 ? "Best available" : r.label };
            })
          }
        }]
      }
    ].concat(hostCanSignIn(api) ? [signInSettingsSection()] : []).concat([
      {
        type: "section", title: "Fallback resolver", children: [{
          type: "settings-row",
          label: "Search source",
          description: "Where to find a track that has no direct source of its own — e.g. a track played from Spotify, or a library track missing on disk. Used for both playback and download.",
          control: {
            type: "select", action: "ytdlp-resolver-source", value: resolverSource,
            options: [
              { value: "youtube", label: "YouTube (recommended)" },
              { value: "soundcloud", label: "SoundCloud" }
            ]
          }
        }]
      },
      {
        type: "section", title: "Web search", children: webIndexerSettingsRows()
      },
      {
        type: "section", title: "Cache", children: [{
          type: "settings-row",
          label: "Cache size limit",
          description: cacheMaxMb === 0 ? "Only the current track is kept on disk" : cacheMaxMb + " MB",
          control: {
            type: "select", action: "ytdlp-cache-size", value: String(cacheMaxMb),
            options: [
              { value: "0", label: "Off (no caching)" },
              { value: "50", label: "50 MB" },
              { value: "100", label: "100 MB" },
              { value: "200", label: "200 MB" },
              { value: "500", label: "500 MB" },
              { value: "1000", label: "1 GB" }
            ]
          }
        }]
      },
      {
        type: "section", title: "Debugging", children: [{
          type: "settings-row",
          label: "Show scoring in results",
          description: "Annotate each search result with its ranking score, show a \"Last resolve\" panel of what the automated picks considered, and add a \"🔧 Tuning\" tab to the yt-dlp sidebar. In Tuning you can rank a real search with the Audio or Video profile, see the full per-signal breakdown, and edit the weights live — the same weights that drive which video the automated audio (playback/download) and video (Watch / preferVideo) resolves pick.",
          control: {
            type: "toggle", action: "ytdlp-debug-scoring", checked: debugScoring
          }
        }]
      }
    ])
  });
}

function deactivate() {
  ytDlpVersion = null; ffmpegVersion = null; statusLoaded = false; statusLoadedAt = 0;
  qualitiesHaveFfmpeg = null;
  refusedSources = {};
  if (toolRecheckTimer) { clearTimeout(toolRecheckTimer); toolRecheckTimer = null; }
  inFlightFiles = {}; lastSourceFile = null;
  tabState = {}; searching = false; searchingSource = null; searchGen = 0;
  signedIn = false; signingIn = false; signInRefused = false; signedInFirstUntil = 0;
  botGateNotified = false; reducedQualityNotified = false; deepDiagnosticsRun = false; lastResolve = null;
  // Drop both caches: a disable/enable cycle is the user's way of saying "start
  // over", and a stale signed URL surviving it would be the first thing to fail.
  streamUrlCache = {}; searchCache = {}; infoCache = {}; recentPicks = {};
  scoringAudio = null; scoringVideo = null;
  resolveOpen = false;
  recentTraces = []; recentOpen = false; recentShowCommands = false;
  if (recentRenderTimer) { clearTimeout(recentRenderTimer); recentRenderTimer = null; }
  tuneOpen = false; tuneProfile = "audio"; tuneQuery = ""; tuneTarget = null;
  tuneResults = null; tuneBusy = false; tuneParamText = {}; tuneTargetRaw = null;
  // Web indexers: in-memory state only — disables and custom defs reload from
  // storage on the next activate.
  webIndexersDisabled = {}; customWebIndexers = [];
  webIndexerDraft = ""; webIndexerStats = {}; webHostChains = {};
  webCatalog = null; webCatalogError = null; webCatalogBusy = false;
}

return {
  activate: activate,
  deactivate: deactivate,
  // Exposed for the test harness.
  _parseTrackTitle: parseTrackTitle,
  _formatDuration: formatDuration,
  _formatViews: formatViews,
  _scoreCandidates: scoreCandidates,
  _rerankByViews: rerankByViews,
  _formatScoreDebug: formatScoreDebug,
  _SCORING_PARAMS: SCORING_PARAMS,
  _defaultProfile: defaultProfile,
  _normalizeProfile: normalizeProfile,
  _durationScore: durationScore,
  _parseDurationInput: parseDurationInput,
  _candidateSignals: candidateSignals,
  _scoreWithProfile: scoreWithProfile,
  _rankByProfile: rankByProfile,
  _formatProfileScore: formatProfileScore,
  _buildResultRow: buildResultRow,
  _buildTrack: buildTrack,
  _buildWatchTrack: buildWatchTrack,
  _playWatchTrackNext: playWatchTrackNext,
  _encodeRef: encodeRef,
  _decodeRef: decodeRef,
  _cacheStem: cacheStem,
  _buildDownloadArgs: buildDownloadArgs,
  _parseMetadataLine: parseMetadataLine,
  _parseProgressLine: parseProgressLine,
  _isProgressLine: isProgressLine,
  _thumbFor: thumbFor,
  _parseSearchOutput: parseSearchOutput,
  _splitAlreadyQueued: splitAlreadyQueued,
  _decodeHtmlEntities: decodeHtmlEntities,
  _classifyYtdlpError: classifyYtdlpError,
  _isSignInUrl: isSignInUrl,
  _warrantsDeepDiagnostics: warrantsDeepDiagnostics,
  _cacheGet: cacheGet,
  _cachePut: cachePut,
  _streamUrlExpiry: streamUrlExpiry,
  _cloneSearchResult: cloneSearchResult,
  _isOlderVersion: isOlderVersion,
  _pickHlsMaster: pickHlsMaster,
  _parseDirectOutput: parseDirectOutput,
  _streamUriResult: streamUriResult,
  _candidatesFromFormats: candidatesFromFormats,
  _selfContainedUrl: selfContainedUrl,
  _storyboardFromFormats: storyboardFromFormats,
  _putStoryboardCache: putStoryboardCache,
  _parseVideoFormat: parseVideoFormat,
  _videoFormatSelector: videoFormatSelector,
  _dropSoundcloudPreviews: dropSoundcloudPreviews,
  _loadToolStatus: loadToolStatus,
  _setToolRecheckInterval: function (ms) { toolRecheckIntervalMs = ms; },
  _toolStatusStale: toolStatusStale,
  _TOOL_STATUS_TTL_MS: TOOL_STATUS_TTL_MS,
  _isRefusedSource: isRefusedSource,
  _markRefusedSource: markRefusedSource,
  _REFUSED_SOURCE_TTL_MS: REFUSED_SOURCE_TTL_MS,
  _REFUSED_SOURCE_MAX: REFUSED_SOURCE_MAX,
  _probeVerdict: probeVerdict,
  _pickUnskipped: pickUnskipped,
  _menuHeadersFor: menuHeadersFor,
  _resolvePlayable: resolvePlayable,
  _resolveFallbackCandidate: resolveFallbackCandidate,
  _refusedSources: function () { return refusedSources; },
  _setPlaybackMode: function (m) { playbackMode = m; },
  _viewHeaderFor: viewHeaderFor,
  _engineLabel: engineLabel,
  _describeContext: describeContext,
  _fmtMs: fmtMs,
  _stderrGist: stderrGist,
  _startTrace: startTrace,
  _execLogged: execLogged,
  _summarizeFormats: summarizeFormats,
  _summarizeCandidates: summarizeCandidates,
  _describeCandidate: describeCandidate,
  _parseChosenFormat: parseChosenFormat,
  _streamReleaseWaitMs: streamReleaseWaitMs,
  _recentStatus: recentStatus,
  _recentTraceLines: recentTraceLines,
  _recentTraceMeta: recentTraceMeta,
  _recentTraces: function () { return recentTraces; },
  _traceDone: traceDone,
  _traceCancelledOrThrew: traceCancelledOrThrew,
  _appendRecentView: appendRecentView,
  _waitForStreamRelease: waitForStreamRelease,
  _latestAvailableAt: latestAvailableAt,
  _offeredAvailableAt: offeredAvailableAt,
  _describeChosenFormat: describeChosenFormat,
  _describeDownloadQuality: describeDownloadQuality,
  _staticQualityOptions: staticQualityOptions,
  _qualityOptionsForFormats: qualityOptionsForFormats,
  _pickKey: pickKey,
  _recallPick: recallPick,
  _slimInfo: slimInfo,
  _CHOSEN_FMT_PRINT: CHOSEN_FMT_PRINT,
  // Web indexers.
  _decodeMarkupEntities: decodeMarkupEntities,
  _parseMarkup: parseMarkup,
  _nodeText: nodeText,
  _parseSelector: parseSelector,
  _selectAll: selectAll,
  _selectFirst: selectFirst,
  _childByTag: childByTag,
  _applyWebFilters: applyWebFilters,
  _jsonPath: jsonPath,
  _buildWebSearchUrl: buildWebSearchUrl,
  _runWebDefOnBody: runWebDefOnBody,
  _mapWebDefRow: mapWebDefRow,
  _validateWebIndexerDef: validateWebIndexerDef,
  _WEB_DEFS: WEB_DEFS,
  _webSearchAll: webSearchAll,
  _redirectHijack: redirectHijack,
  _interleaveBySite: interleaveBySite,
  _webEngineSummary: webEngineSummary,
  _webSiteLabel: webSiteLabel,
  _parseWebCatalog: parseWebCatalog,
  _WEB_CATALOG_URL: WEB_CATALOG_URL
};
