const { test } = require("node:test");
const assert = require("node:assert");
const { loadPlugin } = require("./harness/sandbox.js");
const { makeApi } = require("./harness/mock-api.js");

const GATE = { exitCode: 1, stderr: "ERROR: [youtube] x: Sign in to confirm you’re not a bot." };
const STREAM = { exitCode: 0, stdout: "https://direct.example/a.m4a\n" };

// `plain` / `signed`: what the direct-url run answers anonymously and signed in.
async function setup({ plain, signed, signIn }) {
  const direct = (signedIn, result) => ({ signedIn, match: { cmd: "yt-dlp", argsInclude: ["%(urls)s"] }, result });
  const api = makeApi({
    exec: [
      { match: { cmd: "yt-dlp", argsInclude: ["--version"] }, result: { exitCode: 0, stdout: "2026.12.22" } },
      direct(false, plain), direct(true, signed || STREAM),
    ],
    fetch: { "direct.example": { status: 200 } },
    signIn,
  });
  const plugin = loadPlugin();
  await plugin.activate(api);
  let n = 0;
  // A new video each time, so the link cache never answers.
  const play = (url) => api._handlers["streamuri:ytdlp"](
    plugin._encodeRef(url || "https://www.youtube.com/watch?v=aaaaaaaaaa" + n++, false).slice("ytdlp://".length));
  const runs = () => api.calls.exec.filter((c) => c.args.includes("%(urls)s")).map((c) => (c.signIn ? "signed" : "plain"));
  const row = () => {
    const data = api.calls.setViewData.filter((v) => v.id === "ytdlp-settings").pop().data;
    const section = data.children.find((c) => c.title === "YouTube sign-in");
    return section && section.children[0];
  };
  return { api, plugin, play, runs, row };
}

test("signed in: an anonymous request YouTube answers stays anonymous", async () => {
  const { play, runs } = await setup({ plain: STREAM, signIn: { in: true } });
  assert.ok(await play());
  assert.deepEqual(runs(), ["plain"]);
});

test("signed in: a refused request is made signed in, at once, and so are the next ones", async () => {
  const { api, play, runs } = await setup({ plain: GATE, signIn: { in: true } });
  const t0 = Date.now();
  assert.equal((await play()).candidates[0].url, "https://direct.example/a.m4a");
  assert.ok(Date.now() - t0 < 1000, "no pause before the signed-in request");
  assert.deepEqual(runs(), ["plain", "signed"]);
  assert.ok(await play());
  assert.deepEqual(runs(), ["plain", "signed", "signed"]);
  assert.deepEqual([...api.calls.showNotification], []);
});

test("signed out, or on an older host: the plain retry, never a signed-in run", async () => {
  for (const signIn of [{ in: false }, undefined]) {
    const { play, runs } = await setup({ plain: GATE, signIn });
    assert.equal(await play(), null);
    assert.deepEqual(runs(), ["plain", "plain"]);
  }
});

test("another site is never asked signed in", async () => {
  const { play, runs } = await setup({ plain: GATE, signIn: { in: true } });
  await play("https://vimeo.com/1");
  assert.ok(!runs().includes("signed"));
});

test("a refused sign-in says so, in the notice and in Settings", async () => {
  const { api, play, runs, row } = await setup({ plain: GATE, signed: GATE, signIn: { in: true } });
  assert.equal(await play(), null);
  assert.deepEqual(runs(), ["plain", "signed"]);
  assert.match(api.calls.showNotification[0], /refused your YouTube sign-in too/);
  assert.match(row().label, /refused/);
  await api._handlers["action:ytdlp-sign-in"]();
  assert.equal(row().label, "Signed in");
});

test("a session that went away meanwhile falls back to the plain retry", async () => {
  const signIn = { in: true };
  const { play, runs, row } = await setup({ plain: GATE, signIn });
  signIn.in = false; // e.g. permissions revoked
  assert.equal(await play(), null);
  assert.deepEqual(runs(), ["plain", "signed", "plain"]);
  assert.equal(row().label, "Not signed in");
});

test("Settings: sign in, sign out, and a window the user closed", async () => {
  const signIn = { in: false, open: async () => false };
  const { api, row } = await setup({ plain: STREAM, signIn });
  assert.equal(row().control.action, "ytdlp-sign-in");
  await api._handlers["action:ytdlp-sign-in"]();
  assert.equal(row().label, "Not signed in");
  assert.deepEqual([...api.calls.showNotification], [], "closing the window is not an error");
  signIn.open = async () => true;
  await api._handlers["action:ytdlp-sign-in"]();
  assert.equal(row().control.action, "ytdlp-sign-out");
  await api._handlers["action:ytdlp-sign-out"]();
  assert.equal(row().label, "Not signed in");
});

test("Settings: an older host shows no sign-in, and the notice doesn't offer one", async () => {
  const { api, play, row } = await setup({ plain: GATE });
  assert.equal(row(), undefined);
  await play();
  assert.ok(!/Settings/.test(api.calls.showNotification[0]));
});

test("isSignInUrl matches YouTube links only", () => {
  const p = loadPlugin();
  for (const u of ["https://www.youtube.com/watch?v=a", "https://music.youtube.com/watch?v=a", "https://youtu.be/a"]) assert.ok(p._isSignInUrl(u), u);
  for (const u of ["http://www.youtube.com/watch?v=a", "https://youtube.com.evil.example/", "https://notyoutube.com/", "ytsearch7:x", ""]) assert.ok(!p._isSignInUrl(u), u);
});

// ---- Downloads: the lookup is signed in, the run that writes files is not ----

const VIDEO = "https://www.youtube.com/watch?v=aaaaaaaaaaa";
const INFO = { exitCode: 0, stdout: '{"id":"aaaaaaaaaaa","formats":[]}' };
const FILE = { exitCode: 0, stdout: "T\tA\tB\t2020\tT\n/mock-plugin-data/temp/dl.1.opus\n" };

async function downloads({ plain = GATE, lookup = INFO, fromInfo = FILE, signIn = { in: true }, mode }) {
  const api = makeApi({
    exec: [
      { match: { cmd: "yt-dlp", argsInclude: ["--version"] }, result: { exitCode: 0, stdout: "2026.12.22" } },
      { signedIn: true, match: { cmd: "yt-dlp", argsInclude: ["-j "] }, result: lookup },
      { signedIn: false, match: { cmd: "yt-dlp", argsInclude: ["--load-info-json"] }, result: fromInfo },
      { signedIn: false, match: { cmd: "yt-dlp", argsInclude: ["after_move:filepath"] }, result: plain },
    ],
    storage: mode ? { kv: { playbackMode: mode } } : undefined,
    signIn,
  });
  const plugin = loadPlugin();
  await plugin.activate(api);
  const ref = plugin._encodeRef(VIDEO, false);
  const runs = () => api.calls.exec
    .filter((c) => c.args.includes("after_move:filepath") || c.signIn)
    .map((c) => (c.signIn ? "signed lookup" : c.args.includes("--load-info-json") ? "from lookup" : "plain"));
  return { api, ref, runs, download: () => api._handlers["uri:ytdlp-download"](ref, "original") };
}

test("a refused download is looked up signed in and fetched without the session", async () => {
  const { api, runs, download } = await downloads({});
  assert.ok((await download()).url.endsWith("/dl.1.opus"));
  assert.deepEqual(runs(), ["plain", "signed lookup", "from lookup"]);
  const fetchRun = api.calls.exec.find((c) => c.args.includes("--load-info-json"));
  assert.ok(!fetchRun.args.includes(VIDEO), "the URL would make yt-dlp look it up again, anonymously");
  assert.ok(!fetchRun.signIn);
  assert.deepEqual(Object.keys(api._storage._dirs.temp).filter((f) => f.startsWith("info.")), [], "the lookup is deleted");
  await download();
  assert.deepEqual(runs().slice(3), ["signed lookup", "from lookup"], "the next one doesn't ask anonymously first");
});

test("a download YouTube allows, or one refused while signed out, never signs in", async () => {
  const ok = await downloads({ plain: FILE });
  await ok.download();
  assert.deepEqual(ok.runs(), ["plain"]);
  const out = await downloads({ signIn: { in: false } });
  await assert.rejects(out.download(), /bot check/);
  assert.deepEqual(out.runs(), ["plain"]);
});

test("media refused after a signed-in lookup gets one fresh lookup", async () => {
  const { runs, download } = await downloads({ fromInfo: { exitCode: 1, stderr: "ERROR: unable to download video data: HTTP Error 403: Forbidden" } });
  await assert.rejects(download(), /403/);
  assert.deepEqual(runs(), ["plain", "signed lookup", "from lookup", "plain", "signed lookup", "from lookup"]);
});

test("a download whose sign-in is refused too fails with the reason", async () => {
  const { runs, download } = await downloads({ lookup: GATE });
  await assert.rejects(download(), /bot check/);
  assert.deepEqual(runs(), ["plain", "signed lookup"]);
});

test("Download then play uses the signed-in lookup too", async () => {
  const { api, ref, runs } = await downloads({ mode: "download", fromInfo: { exitCode: 0, stdout: "/mock-plugin-data/cache/abc.m4a" } });
  const res = await api._handlers["streamuri:ytdlp"](ref.slice("ytdlp://".length));
  assert.match(JSON.stringify(res), /abc\.m4a/);
  assert.deepEqual(runs(), ["plain", "signed lookup", "from lookup"]);
});
