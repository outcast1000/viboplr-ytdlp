// In-memory fake of the viboplr host `api` bridge. Only the surface index.js uses
// is implemented. makeApi(config) returns the api plus `calls` (recorded
// invocations) and `_handlers` (callbacks the plugin registered).

const ROOT = "/mock-plugin-data";

function joinSegs(segs) { return ROOT + "/" + segs.join("/"); }

function makeStorage(seed) {
  const dirs = { cache: {}, temp: {} };
  if (seed && seed.files) {
    for (const dir of Object.keys(seed.files)) {
      dirs[dir] = dirs[dir] || {};
      for (const f of seed.files[dir]) dirs[dir][f.name] = { size: f.size || 0, modifiedAt: f.modifiedAt || 0 };
    }
  }
  const kv = new Map(Object.entries((seed && seed.kv) || {}));
  const downloads = [];
  function dirOf(segs) { return dirs[segs[0]] || (dirs[segs[0]] = {}); }

  return {
    _dirs: dirs,
    get: async (k) => (kv.has(k) ? kv.get(k) : null),
    set: async (k, v) => { kv.set(k, v); },
    delete: async (k) => { kv.delete(k); },
    files: {
      list: async (segs) => {
        const d = dirs[segs[0]];
        if (!d) throw new Error("ENOENT");
        return Object.keys(d).map((name) => ({ name, isDir: false, size: d[name].size, modifiedAt: d[name].modifiedAt }));
      },
      remove: async (segs) => {
        if (segs.length === 1) { dirs[segs[0]] = {}; return; }
        const d = dirs[segs[0]];
        if (d) delete d[segs[1]];
      },
      writeText: async (segs, text) => {
        const d = dirOf(segs.slice(0, 1));
        const name = segs[segs.length - 1];
        d[name] = { size: (text || "").length, modifiedAt: 0 };
        return joinSegs(segs);
      },
      exists: async (segs) => {
        const d = dirs[segs[0]];
        if (!d) return false;
        return Object.prototype.hasOwnProperty.call(d, segs[segs.length - 1]);
      },
      download: async (segs, url) => {
        downloads.push({ segs, url });
        const d = dirOf(segs.slice(0, 1));
        d[segs[segs.length - 1]] = { size: 1024, modifiedAt: 0 };
        return joinSegs(segs);
      },
      getPath: async (segs) => joinSegs(segs),
    },
    _downloads: downloads,
  };
}

function execMatches(entry, cmd, args) {
  if (entry.match.cmd !== cmd) return false;
  const inc = entry.match.argsInclude || [];
  const joined = args.join(" ");
  return inc.every((s) => joined.includes(s));
}

function makeApi(config) {
  config = config || {};
  const calls = { exec: [], log: [], setViewData: [], playTracks: [], insertTracks: [], playNext: [], enqueue: [], requestAction: [], showNotification: [], qualitiesPrimes: [] };
  const handlers = {};
  const storage = makeStorage(config.storage);
  const execRules = config.exec || [];
  const fetchRules = config.fetch || {};

  const api = {
    calls,
    _handlers: handlers,
    _storage: storage,
    appVersion: config.appVersion || "0.9.169",
    log: (level, msg, section) => { calls.log.push({ level, msg, section }); },
    system: {
      exec: async (cmd, args, opts) => {
        args = args || [];
        calls.exec.push({ cmd, args, ...(opts && opts.signIn ? { signIn: opts.signIn } : {}) });
        if (opts && opts.signIn && !(config.signIn && config.signIn.in)) throw new Error("Not signed in to YouTube");
        for (const rule of execRules) {
          if (rule.signedIn != null && rule.signedIn !== !!(opts && opts.signIn)) continue;
          if (execMatches(rule, cmd, args)) {
            let r = typeof rule.result === "function" ? rule.result(cmd, args) : rule.result;
            if (r && typeof r.then === "function") r = await r;
            return Object.assign({ exitCode: 0, stdout: "", stderr: "" }, r);
          }
        }
        return { exitCode: 1, stdout: "", stderr: "" };
      },
      // Newer hosts only: `config.signIn` ({ in, open? }) is the stored session.
      ...(config.signIn ? { siteSignIn: {
        open: async () => { config.signIn.in = config.signIn.open ? await config.signIn.open() : true; return config.signIn.in; },
        status: async () => !!config.signIn.in,
        signOut: async () => { config.signIn.in = false; },
      } } : {}),
      getDependency: async (name) => {
        const verArg = name === "ffmpeg" ? "-version" : "--version";
        for (const rule of execRules) {
          if (rule.match.cmd === name) {
            const r = (typeof rule.result === "function" ? rule.result(name, [verArg]) : rule.result) || {};
            if ((r.exitCode == null || r.exitCode === 0) && r.stdout) {
              return { name, installed: true, version: (r.stdout.split("\n")[0] || "").trim(), origin: "system", latest: null };
            }
          }
        }
        return { name, installed: false, version: null, origin: null, latest: null };
      },
    },
    network: {
      fetch: async (url, init) => {
        for (const key of Object.keys(fetchRules)) {
          if (url.includes(key)) {
            const v = fetchRules[key];
            const resolved = typeof v === "function" ? v(url, init) : v;
            return Object.assign({ status: 200, json: async () => resolved, text: async () => (typeof resolved === "string" ? resolved : JSON.stringify(resolved)) }, typeof resolved === "object" && resolved && "status" in resolved ? { status: resolved.status } : {});
          }
        }
        return { status: 200, json: async () => ({}), text: async () => "" };
      },
      openUrl: () => {},
    },
    storage,
    playback: {
      onStreamResolve: (id, fn) => { handlers["stream:" + id] = fn; },
      onResolveStreamByUri: (scheme, fn) => { handlers["streamuri:" + scheme] = fn; },
      onResolveStoryboard: (scheme, fn) => { handlers["storyboard:" + scheme] = fn; },
      playTracks: (tracks, startIndex, context) => { calls.playTracks.push({ tracks, startIndex, context }); },
      insertTracks: (tracks, position) => { calls.insertTracks.push({ tracks, position }); },
      // Newer-host surface, offered only when a test asks for it, so the default
      // mock stays an older host: `config.playNext` adds api.playback.playNext,
      // `config.queue` ({ tracks, index }) adds api.playback.getQueue.
      ...(config.playNext ? { playNext: (track) => { calls.playNext.push(track); } } : {}),
      ...(config.queue ? { getQueue: () => config.queue } : {}),
    },
    downloads: {
      onResolveByUri: (id, fn) => { handlers["uri:" + id] = fn; },
      onResolveByMetadata: (id, fn) => { handlers["meta:" + id] = fn; },
      // Like the host: the answer at registration is what a worker plugin's
      // first read gets (usePlugins primes its qualities cache here).
      onGetQualities: (id, fn) => {
        handlers["qual:" + id] = fn;
        try { calls.qualitiesPrimes.push(fn()); } catch (e) { calls.qualitiesPrimes.push(e); }
      },
      onInteractiveSearch: (id, fn) => { handlers["isearch:" + id] = fn; },
      onInteractiveResolve: (id, fn) => { handlers["iresolve:" + id] = fn; },
      onPreview: (id, fn) => { handlers["preview:" + id] = fn; },
      enqueue: async (request) => { calls.enqueue.push(request); return calls.enqueue.length; },
    },
    ui: {
      onAction: (id, fn) => { handlers["action:" + id] = fn; },
      setViewData: (id, data, opts) => { calls.setViewData.push({ id, data, opts }); },
      requestAction: (action, payload) => { calls.requestAction.push({ action, payload }); },
      showNotification: (message) => { calls.showNotification.push(message); },
    },
    contextMenu: {
      onAction: (id, fn) => { handlers["ctx:" + id] = fn; },
      registerItem: (item) => { (calls.registerItem = calls.registerItem || []).push(item); return () => {}; },
      unregisterItem: () => {},
    },
    // Host global search (Cmd+K). Offered here even though the plugin no longer
    // uses it — that is the point: the integration test asserts nothing
    // registers even when the host would happily take it.
    search: {
      onQuery: (id, fn) => { handlers["search:" + id] = fn; },
      registerProvider: (p) => { (calls.registerProvider = calls.registerProvider || []).push(p); return () => {}; },
      unregisterProvider: () => {},
    },
  };

  return api;
}

module.exports = { makeApi };
