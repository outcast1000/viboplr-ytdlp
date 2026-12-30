# CLAUDE.md

The yt-dlp plugin for Vibo (`outcast1000/vibo`): `index.js` + `manifest.json`, a worker-runtime
plugin installed from the gallery through `updateUrl`. The host's plugin contract lives in the
app repo (`src/types/plugin.ts`, `.claude/rules/plugins.md`); this repo only consumes it.

## Commands

```bash
node --check index.js   # syntax check (CI)
node --test             # test harness under test/ (CI)
scripts/bump.sh patch   # start a release — see RELEASING.md
scripts/package.sh      # build ytdlp.zip + update.json locally
```

## Issue workflow (/issue)

- **Read first:** `README.md`, `RELEASING.md`, `CHANGELOG.md`, the parts of `index.js` the issue
  touches, and — for anything calling the host — the app repo's `src/types/plugin.ts` and
  `.claude/rules/plugins.md` (the API and its permission rows).
- **Setup:** none; the harness has no dependencies (`node --test`, Node 24 in CI).
- **Rules easy to miss:** host APIs newer than `minAppVersion` are feature-detected
  (`typeof api.x.y === "function"`) with a fallback for older hosts; a new host API needs its
  permission in `manifest.json` `permissions` (worker runtime: undeclared = denied) plus a
  `permissionReasons` line; labels never name the plugin (the host adds it); the plugin never
  checks yt-dlp's version or GitHub itself (the host's tool manager does); user-visible changes
  get a `CHANGELOG.md` line.
- **Gate:** `node --check index.js` and `node --test`. CI runs both on every push and pull
  request (ubuntu-latest), so a local run is earlier feedback only.
- **Manual checks:** behaviour in the real app with the plugin loaded (dev plugin folder or an
  installed release): playback through the host's stream chain, context-menu items, the sidebar
  view, and the older-host fallbacks against an app release that lacks the API.
- **Risks:** what gets queued or played (never replace the user's queue unasked), the `ytdlp://`
  resolver and stream selection, permissions in `manifest.json` (a new one prompts every user on
  update unless the release is signed), and anything that spawns `yt-dlp` / `ffmpeg`.
- **Releasing** is a separate step (`RELEASING.md`), not part of an issue.
