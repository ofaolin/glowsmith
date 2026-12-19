// Regression tests: other web pages (CSRF), DNS rebinding, tokens and SSRF, upload limits, the listen port,
// and the races the reviews found (If-Match, uploads to a deleted show, orphan schedules).
import { test } from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { startApp, api, request, tmpDir, delay } from "./helpers.js";
import { hostAllowed, parseAllowedHosts, crossSiteProblem, clientOf } from "../lib/app.js";
import { MusicCatalog, isPrivateAddress } from "../lib/music.js";
import { StemJobs } from "../lib/stems-jobs.js";
import { AudioOut, audioCommand, validDevice } from "../lib/audio-out.js";
import { FAKE, fakeMusicFetch } from "./music-fakes.js";
import { makeFseq, pattern } from "./fseq-helpers.js";

const json = (base, p, method, body, headers = {}) => request(base, p, { method, body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
const until = async (fn, ms = 3000) => { const t = Date.now() + ms; while (!(await fn())) { if (Date.now() > t) throw new Error("timed out"); await delay(10); } };

test("hosts: addresses, one-word names, home suffixes and ALLOWED_HOSTS only", () => {
  const allowed = parseAllowedHosts("lights.example.com, *.example.org:8080");
  for (const h of ["192.168.1.5:8080", "[::1]:8080", "localhost:8080", "glowsmith", "pi.local", "pi.lan", "x.home.arpa", "box.internal", "pi.tail1234.ts.net",
    "lights.example.com", "a.example.org", "example.org", "PI.LOCAL.", undefined]) assert.ok(hostAllowed(h, allowed), String(h));
  for (const h of ["attacker-rebind.example", "evil.com:8080", "local.evil.com", "example.com", "x y", "[nope]"]) assert.ok(!hostAllowed(h, allowed), h);
});

test("other sites: a change needs the same origin; GETs and plain clients pass", () => {
  const r = (method, headers) => ({ method, headers });
  assert.equal(crossSiteProblem(r("POST", { host: "pi.local:8080" })), null, "Node / curl / tests send no Origin");
  assert.equal(crossSiteProblem(r("POST", { host: "pi.local:8080", origin: "http://pi.local:8080", "sec-fetch-site": "same-origin" })), null);
  assert.ok(crossSiteProblem(r("POST", { host: "pi.local:8080", origin: "http://evil.example" })));
  assert.ok(crossSiteProblem(r("POST", { host: "pi.local:8080", origin: "http://pi.local:9999" })), "another port is another origin");
  assert.ok(crossSiteProblem(r("POST", { host: "pi.local:8080", origin: "null" })));
  assert.ok(crossSiteProblem(r("PUT", { host: "pi.local:8080", "sec-fetch-site": "cross-site" })));
  assert.equal(crossSiteProblem(r("POST", { host: "127.0.0.1:8080", origin: "https://lights.example.com", "x-forwarded-host": "lights.example.com" })), null, "behind a proxy");
  assert.equal(crossSiteProblem(r("GET", { host: "pi.local", "sec-fetch-site": "cross-site" }), "/api/status"), null);
  assert.ok(crossSiteProblem(r("GET", { host: "pi.local", "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }), "/c/abc/win&T=0"), "WLED changes things with GETs");
  assert.equal(crossSiteProblem(r("GET", { host: "pi.local", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" }), "/c/abc/"), null, "a link to it");
});

test("CSRF and DNS rebinding through the server", async t => {
  const s = await startApp({ env: { ALLOWED_HOSTS: "lights.example.com" } });
  t.after(() => s.close());
  const show = { name: "pwned", kind: "timeline" };
  // another site's page: refused, nothing made
  let r = await json(s.base, "/api/shows", "POST", show, { origin: "http://evil.example" });
  assert.equal(r.status, 403);
  r = await json(s.base, "/api/shows", "POST", show, { "sec-fetch-site": "cross-site" });
  assert.equal(r.status, 403);
  // a "simple" request (text/plain, no Content-Type): what a page elsewhere can send without asking
  r = await request(s.base, "/api/shows", { method: "POST", body: JSON.stringify(show), headers: { "content-type": "text/plain" } });
  assert.equal(r.status, 415);
  r = await request(s.base, "/api/shows", { method: "POST", body: JSON.stringify(show) });
  assert.equal(r.status, 415);
  r = await request(s.base, "/api/player/stop", { method: "POST", body: "x=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(r.status, 415);
  assert.equal((await api(s.base, "/api/shows")).json().shows.length, 0);
  // our own pages
  r = await json(s.base, "/api/shows", "POST", { name: "Mine", kind: "timeline" }, { origin: s.base, "sec-fetch-site": "same-origin" });
  assert.equal(r.status, 201);
  // a rebound name: nothing at all, not even a GET
  for (const [m, p] of [["GET", "/api/settings"], ["PUT", "/api/settings"], ["GET", "/"]]) {
    r = await request(s.base, p, { method: m, headers: { host: "attacker-rebind.example", "content-type": "application/json" }, body: m === "PUT" ? "{}" : undefined });
    assert.equal(r.status, 421, `${m} ${p}`);
    assert.match(r.text(), /Add it to ALLOWED_HOSTS/);
  }
  assert.equal((await request(s.base, "/api/health", { headers: { host: "lights.example.com" } })).status, 200, "ALLOWED_HOSTS");
  assert.equal((await request(s.base, "/api/health", { headers: { host: "glowsmith.local:8080" } })).status, 200);
  // the controller WebSocket: the same rules
  const upgrade = headers => new Promise(resolve => {
    const sock = net.connect(s.port, "127.0.0.1", () => sock.write(`GET /c/nope/ws HTTP/1.1\r\n${Object.entries({ Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers }).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`));
    let b = ""; sock.on("data", d => { b += d; }); sock.on("close", () => resolve(Number(b.split(" ")[1]))); sock.on("error", () => resolve(0));
  });
  assert.equal(await upgrade({ Host: "attacker-rebind.example" }), 421);
  assert.equal(await upgrade({ Host: `127.0.0.1:${s.port}`, Origin: "http://evil.example" }), 403);
  assert.equal(await upgrade({ Host: `127.0.0.1:${s.port}`, Origin: s.base }), 404, "same origin: on to the controller (none here)");
});

test("saved tokens only go to the saved server (Plex, Home Assistant)", async t => {
  const seen = [];
  const s = await startApp({ musicFetch: async (url, init = {}) => { seen.push({ url, token: init.headers?.["X-Plex-Token"] }); return fakeMusicFetch()(url, init); } });
  t.after(() => s.close());
  let r = await api(s.base, "/api/settings", "PUT", { music: { plex: { url: FAKE.plex, token: FAKE.plexToken } } });
  assert.equal(r.status, 200);
  // a request naming another address: the saved token isn't sent there
  r = await api(s.base, "/api/music/plex/test", "POST", { url: "http://attacker.test:32400" });
  assert.equal(r.json().ok, false);
  assert.match(r.json().error, /token/);
  assert.ok(!seen.some(x => x.url.startsWith("http://attacker.test")), "nothing sent to the other address");
  r = await api(s.base, "/api/music/plex/test", "POST", { url: FAKE.plex + "/" });
  assert.equal(r.json().ok, true, "the saved address (written another way) uses the saved token");
  // settings: a new address needs its token
  r = await api(s.base, "/api/settings", "PUT", { music: { plex: { url: "http://attacker.test:32400" } } });
  assert.equal(r.status, 400);
  assert.equal((await api(s.base, "/api/settings")).json().music.plex.url, FAKE.plex);
  // Home Assistant: the same
  let haHits = 0;
  const ha = http.createServer((q, res) => { haHits++; res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ message: "API running.", version: "1" })); });
  await new Promise(res => ha.listen(0, "127.0.0.1", res));
  t.after(() => ha.close());
  await s.app.stores.settings.update(d => { d.ha = { url: "http://127.0.0.1:1", token: "secret-ha" }; });
  r = await api(s.base, "/api/ha/test", "POST", { url: `http://127.0.0.1:${ha.address().port}` });
  assert.equal(r.json().ok, false);
  assert.equal(haHits, 0, "the saved bearer token isn't sent to another address");
  r = await api(s.base, "/api/settings", "PUT", { ha: { url: `http://127.0.0.1:${ha.address().port}` } });
  assert.equal(r.status, 400);
});

test("Plex: no redirects, only its own parts, only sound; catalog files only from their sources", async () => {
  const calls = [];
  const base = fakeMusicFetch();
  const evil = { ratingKey: "900", type: "track", title: "x", Media: [{ container: "mp3", audioCodec: "mp3", Part: [{ key: ":1@127.0.0.1:18932/secret" }] }] };
  const f = async (url, init = {}) => {
    calls.push({ url, redirect: init.redirect });
    const u = new URL(url);
    if (u.hostname === "plex.test" && u.pathname === "/library/metadata/900") return new Response(JSON.stringify({ MediaContainer: { Metadata: [evil] } }), { headers: { "content-type": "application/json" } });
    if (u.hostname === "plex.test" && u.pathname === "/music/:/transcode/universal/start.mp3" && u.searchParams.get("path") === "/library/metadata/900") return new Response("<html>admin</html>", { headers: { "content-type": "text/html" } });
    if (u.hostname === "openverse.test" && u.pathname.startsWith("/v1/audio/0e0e")) {
      const r = await (await base(url, init)).json();
      return new Response(JSON.stringify({ ...r, url: u.pathname.includes("0001") ? "https://127.0.0.1/secret.mp3" : "https://files.elsewhere.example/a.mp3" }), { headers: { "content-type": "application/json" } });
    }
    return base(url, init);
  };
  const m = new MusicCatalog({ fetch: f, api: FAKE.openverse, commonsApi: FAKE.commons, archive: FAKE.archive, plex: () => ({ url: FAKE.plex, token: FAKE.plexToken }) });
  // a part key that isn't a part's path: not fetched as it is (Plex converts the song instead, on its own server)
  const t = await m.track("plex:900");
  assert.ok(t.file.startsWith(FAKE.plex + "/music/:/transcode/"), t.file);
  // ...and what comes back must be sound
  const res = { writeHead() { throw new Error("nothing should be sent"); } };
  await assert.rejects(m.plexPreview("900", { headers: {}, method: "GET" }, res), e => e.status === 502 && /didn't send a song/.test(e.message));
  assert.ok(calls.filter(c => c.url.startsWith(FAKE.plex)).every(c => c.redirect === "error"), "the token never follows a redirect");
  await m.open("plex:501").then(x => x.stream.destroy());
  assert.equal(calls.at(-1).redirect, "error");
  // free sources: their own file servers only, HTTPS, not an address here
  await assert.rejects(m.open("openverse:0e0e0e0e-0000-4000-8000-000000000001"), e => e.status === 502 && /file servers/.test(e.message));
  await assert.rejects(m.open("openverse:0e0e0e0e-0000-4000-8000-000000000002"), e => e.status === 502 && /file servers/.test(e.message));
  // a file server whose name points here
  const lan = new MusicCatalog({ fetch: fakeMusicFetch(), api: FAKE.openverse, commonsApi: FAKE.commons, archive: FAKE.archive, lookup: async () => ["192.168.1.1"] });
  await assert.rejects(lan.open("openverse:0e0e0e0e-0000-4000-8000-000000000001"), e => e.status === 502 && /private network/.test(e.message));
  const ok = new MusicCatalog({ fetch: fakeMusicFetch(), api: FAKE.openverse, commonsApi: FAKE.commons, archive: FAKE.archive, lookup: async () => ["93.184.216.34"] });
  (await ok.open("openverse:0e0e0e0e-0000-4000-8000-000000000001")).stream.destroy();
  for (const a of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:192.168.0.1"]) assert.ok(isPrivateAddress(a), a);
  assert.ok(!isPrivateAddress("93.184.216.34"));
});

test("separation uploads: refused before they're read, one at a time, no copy; memory and threads", async t => {
  const calls = [];
  const runner = async (input) => { calls.push(input); await delay(50); return { ok: true }; };
  const s = await startApp({ stemsFetch: async () => new Response("x"), stemsAssets: [], stemsRunner: runner, stemsTotalMem: 16 * 1024 ** 3 });
  t.after(() => s.close());
  const post = (headers, body) => new Promise(resolve => {
    const u = new URL("/api/stems/jobs", s.base);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", agent: false,
      headers: { "content-type": "application/octet-stream", "x-sample-rate": "44100", "x-channels": "2", ...headers } }, res => { let b = ""; res.on("data", d => b += d); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
    req.on("error", () => resolve({ status: 0 }));
    if (body) req.end(body); else req.end();
    return req;
  });
  // 400 MB declared: refused at once (nothing is sent or read)
  const t0 = Date.now();
  let r = await post({ "content-length": String(400 * 1024 * 1024) });
  assert.equal(r.status, 413);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal((await post({ "x-sample-rate": "8000", "content-length": "4" })).status, 400);
  // one upload at a time: a second while the first is still coming in
  const u = new URL("/api/stems/jobs", s.base);
  const slow = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", agent: false,
    headers: { "content-type": "application/octet-stream", "x-sample-rate": "44100", "x-channels": "2", "content-length": String(44100 * 4) } });
  const slowRes = new Promise(resolve => slow.on("response", res => { let b = ""; res.on("data", d => b += d); res.on("end", () => resolve({ status: res.statusCode, body: b })); }));
  slow.write(Buffer.alloc(1000));
  await delay(100);
  r = await post({ "content-length": String(44100 * 4) }, Buffer.alloc(44100 * 4));
  assert.equal(r.status, 503, r.body);
  slow.end(Buffer.alloc(44100 * 4 - 1000));
  assert.equal((await slowRes).status, 200);
  await until(() => calls.length === 1);
  assert.equal(calls[0].pcm.byteOffset, 0);
  assert.equal(calls[0].pcm.buffer.byteLength, 44100 * 4, "the whole buffer is the song (no pool, nothing copied around it)");
  // a small server: only with the memory free; fewer threads while a show plays
  const jobs = new StemJobs({ assets: { prepare() {}, assets: [], status: () => ({ ready: true }) }, runner, totalMem: 4 * 1024 ** 3, freeMem: () => 1024 ** 3, threads: 6 });
  assert.throws(() => jobs.admit({ rate: 44100, channels: 2, bytes: 400 }), e => e.status === 503 && /short of memory/.test(e.message));
  assert.throws(() => jobs.admit({ rate: 44100, channels: 2, bytes: NaN }), e => e.status === 411);
  let busy = true;
  const roomy = new StemJobs({ assets: { prepare() {}, assets: [], status: () => ({ ready: true }) }, runner, totalMem: 16 * 1024 ** 3, freeMem: () => 0, busy: () => busy, threads: 6 });
  roomy.start(new Uint8Array(400), { rate: 44100, channels: 2 });
  await until(() => calls.length === 2);
  assert.equal(calls[1].threads, 2);
  busy = false;
  roomy.start(new Uint8Array(400), { rate: 44100, channels: 2 });
  await until(() => calls.length === 3);
  assert.equal(calls[2].threads, 6);
});

test("listen port: a visitor that stops reading is closed; each visitor has a few streams", async t => {
  const s = await startApp({ listenPort: 0, listenIdleMs: 400 });
  t.after(() => s.close());
  const lbase = `http://127.0.0.1:${s.app.listenServer.address().port}`;
  const sh = (await api(s.base, "/api/shows", "POST", { name: "S", kind: "timeline", timeline: { durationMs: 60000, cues: [] } })).json();
  await request(s.base, `/api/shows/${sh.id}/audio`, { method: "PUT", body: Buffer.alloc(8 * 1024 * 1024, 1), headers: { "content-type": "audio/mpeg" } });
  s.app.player.status = () => ({ state: "playing", mode: "show", showId: sh.id, positionMs: 0, durationMs: 60000 });   // "playing"
  const stall = (who) => new Promise(resolve => {
    const sock = net.connect(Number(new URL(lbase).port), "127.0.0.1", () => sock.write(`GET /api/listen/audio/${sh.id} HTTP/1.1\r\nHost: x\r\nX-Forwarded-For: ${who}\r\n\r\n`));
    sock.once("data", () => { sock.pause(); resolve(sock); });
    sock.on("error", () => {});
  });
  const socks = [];
  for (let i = 0; i < 4; i++) socks.push(await stall("203.0.113.7"));
  const fifth = await request(lbase, `/api/listen/audio/${sh.id}`, { headers: { "x-forwarded-for": "203.0.113.7", range: "bytes=0-9" } });
  assert.equal(fifth.status, 503, "one visitor: 4 streams");
  const other = await request(lbase, `/api/listen/audio/${sh.id}`, { headers: { "x-forwarded-for": "198.51.100.1", range: "bytes=0-9" } });
  assert.equal(other.status, 206, "another visitor still gets the song");
  // the stalled ones are closed once nothing has moved for listenIdleMs (the socket buffers fill first)
  await until(async () => (await request(lbase, `/api/listen/audio/${sh.id}`, { headers: { "x-forwarded-for": "203.0.113.7", range: "bytes=0-9" } })).status === 206, 8000);
  socks.forEach(x => x.destroy());
  // who a visitor is: a proxy here may say (cf-connecting-ip only with LISTEN_PROXY=cloudflare: a visitor can send
  // that header through any other proxy); anyone else is their address
  assert.equal(clientOf({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-connecting-ip": "203.0.113.9" } }, "cloudflare"), "203.0.113.9");
  assert.equal(clientOf({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9, 198.51.100.7" } }), "198.51.100.7", "a forged cf-connecting-ip through Tailscale Funnel counts for nothing");
  assert.equal(clientOf({ socket: { remoteAddress: "::ffff:10.0.0.2" }, headers: { "cf-connecting-ip": "203.0.113.9" } }), "::ffff:10.0.0.2");
  assert.equal(clientOf({ socket: { remoteAddress: "198.51.100.2" }, headers: { "x-forwarded-for": "1.2.3.4" } }), "198.51.100.2");
  assert.equal(s.app.listenServer.maxConnections, 256, "the listen port takes so many connections at once");
});

test("/api/listen: the next show is kept, and forgotten when schedules or shows change", async t => {
  const s = await startApp();
  t.after(() => s.close());
  const sh = (await api(s.base, "/api/shows", "POST", { name: "Nightly", kind: "timeline" })).json();
  const sc = (await api(s.base, "/api/schedules", "POST", { name: "N", trigger: { type: "time", time: "18:00" }, action: { type: "show", shows: [sh.id] } })).json();
  assert.equal((await api(s.base, "/api/listen")).json().upcoming.name, "Nightly");
  await api(s.base, `/api/shows/${sh.id}`, "PATCH", { name: "Renamed" });
  assert.equal((await api(s.base, "/api/listen")).json().upcoming.name, "Renamed");
  await api(s.base, `/api/schedules/${sc.id}`, "DELETE");
  assert.equal((await api(s.base, "/api/listen")).json().upcoming, null);
});

test("sound test: only known players; its timer stops its own song, not a show's", async () => {
  assert.ok(!validDevice("-o/tmp/x"));
  assert.ok(validDevice("hw:1,0"));
  for (const player of ["__proto__", "constructor", "toString"]) assert.throws(() => audioCommand({ file: "f", type: "audio/mpeg" }, { player }, { ffplay: "/x" }));
  const procs = [];
  const fake = () => { const p = new EventEmitter(); p.exitCode = null; p.kill = () => { p.exitCode = 0; p.emit("exit", 0, "SIGTERM"); }; procs.push(p); return p; };
  const out = new AudioOut({ spawnImpl: fake });
  const test1 = out.start({ bin: "x", args: [], name: "x" });
  out.start({ bin: "y", args: [], name: "y" });          // a show's song starts meanwhile
  test1.stop();
  assert.equal(procs[1].exitCode, null, "the show's song plays on");
  assert.ok(out.playing);
  // a player that ignores SIGTERM (wedged in the sound system) is killed a moment later; one that leaves isn't
  const kills = [];
  const stuck = (leaves) => { const p = new EventEmitter(); p.exitCode = null; p.signalCode = null;
    p.kill = sig => { kills.push(sig); if (sig === "SIGKILL" || leaves) { p.signalCode = sig; p.emit("exit", null, sig); } }; return p; };
  let leaves = false;
  const out2 = new AudioOut({ spawnImpl: () => stuck(leaves), killMs: 40 });
  out2.start({ bin: "x", args: [], name: "x" });
  out2.stop();
  assert.deepEqual(kills, ["SIGTERM"]);
  await delay(80);
  assert.deepEqual(kills, ["SIGTERM", "SIGKILL"]);
  leaves = true; kills.length = 0;
  out2.start({ bin: "x", args: [], name: "x" });
  out2.stop();
  await delay(80);
  assert.deepEqual(kills, ["SIGTERM"], "gone on SIGTERM: no SIGKILL");
});

test("sound test via the API: a bad player is a 400, not a 500", async t => {
  const s = await startApp({ audioPlayers: { ffplay: "/nonexistent" } });
  t.after(() => s.close());
  const sh = (await api(s.base, "/api/shows", "POST", { name: "S", kind: "timeline" })).json();
  await request(s.base, `/api/shows/${sh.id}/audio`, { method: "PUT", body: Buffer.alloc(100, 1), headers: { "content-type": "audio/mpeg" } });
  for (const player of ["__proto__", "constructor", "rm"]) assert.equal((await api(s.base, "/api/player/sound-test", "POST", { showId: sh.id, player })).status, 400, player);
});

test("timeline saves: two based on the same version can't both win", async t => {
  const s = await startApp();
  t.after(() => s.close());
  const sh = (await api(s.base, "/api/shows", "POST", { name: "S", kind: "timeline" })).json();
  const tl = n => ({ durationMs: 60000, cues: [{ id: "q_" + n, controllerId: "all", at: 0, dur: 1000, state: { seg: [{ fx: 0 }] } }] });
  const rs = await Promise.all(["a", "b", "c"].map(n => json(s.base, `/api/shows/${sh.id}/timeline`, "PUT", tl(n), { "if-match": `"${sh.updatedAt}"` })));
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409, 409]);
});

test("uploads: a bad X-Filename, two at once, a show deleted meanwhile", async t => {
  const s = await startApp();
  t.after(() => s.close());
  const sh = (await api(s.base, "/api/shows", "POST", { name: "S", outputs: [] })).json();
  const up = (body, name) => request(s.base, `/api/shows/${sh.id}/sequence`, { method: "PUT", body, headers: { "content-type": "application/octet-stream", ...(name ? { "x-filename": name } : {}) } });
  const f1 = makeFseq(pattern(10, 30), { channels: 30 }), f2 = makeFseq(pattern(400, 30), { channels: 30 });
  let r = await up(f2, "%E0%A4%A");
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().sequence.name, null);
  // two at once: the file on disk and what's saved about it come from the same one
  await Promise.all([up(f1, "one.fseq"), up(f2, "two.fseq")]);
  const meta = (await api(s.base, `/api/shows/${sh.id}`)).json().sequence;
  assert.equal(fs.statSync(path.join(s.dataDir, "shows", `${sh.id}.fseq`)).size, meta.size);
  assert.equal(meta.frames, meta.name === "one.fseq" ? 10 : 400);
  // deleted while its song comes in: no file left behind
  const t2 = (await api(s.base, "/api/shows", "POST", { name: "T", kind: "timeline" })).json();
  const u = new URL(`/api/shows/${t2.id}/audio`, s.base);
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "PUT", agent: false, headers: { "content-type": "audio/mpeg" } });
  const res = new Promise(resolve => req.on("response", x => { x.resume(); x.on("end", () => resolve(x.statusCode)); }));
  req.on("error", () => {});
  req.write(Buffer.alloc(100000, 1));
  await delay(150);
  assert.equal((await api(s.base, `/api/shows/${t2.id}`, "DELETE")).status, 200);
  req.end(Buffer.alloc(100000, 1));
  assert.equal(await res, 404);
  assert.ok(!fs.readdirSync(path.join(s.dataDir, "shows")).some(x => x.startsWith(t2.id)));
});

test("a schedule whose shows were all deleted is turned off, and can still be changed", async t => {
  const s = await startApp();
  t.after(() => s.close());
  const sh = (await api(s.base, "/api/shows", "POST", { name: "S", kind: "timeline" })).json();
  const id = (await api(s.base, "/api/schedules", "POST", { name: "Nightly", trigger: { type: "time", time: "18:00" }, action: { type: "show", shows: [sh.id] } })).json().id;
  await api(s.base, `/api/shows/${sh.id}`, "DELETE");
  let sc = (await api(s.base, `/api/schedules/${id}`)).json();
  assert.equal(sc.enabled, false);
  assert.match(sc.lastRun.detail, /shows were deleted/);
  let r = await api(s.base, `/api/schedules/${id}`, "PATCH", { name: "Renamed", enabled: false });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().action.type, "show");
  assert.equal((await api(s.base, `/api/schedules/${id}`, "PATCH", { enabled: true })).status, 400, "not on again without a show");
  r = await api(s.base, `/api/schedules/${id}/run`, "POST", {});
  assert.equal(r.json().ok, false);
  const sh2 = (await api(s.base, "/api/shows", "POST", { name: "T", kind: "timeline" })).json();
  r = await api(s.base, `/api/schedules/${id}`, "PATCH", { enabled: true, action: { type: "show", shows: [sh2.id] } });
  assert.equal(r.status, 200, r.text());
});

test("malformed percent-encoding is a 404, not a 500", async t => {
  const s = await startApp();
  t.after(() => s.close());
  for (const p of ["/api/stems/assets/%E0%A4%A", "/api/stems/jobs/%E0%A4%A", "/api/music/preview/%E0%A4%A"]) assert.equal((await api(s.base, p)).status, 404, p);
});

test("the shows list: summaries (no timelines), gzipped with an ETag; one show by version; events carry updatedAt", async t => {
  const s = await startApp();
  t.after(() => s.close());
  const events = [];
  const emit = s.app.shows.emit;
  s.app.shows.emit = (ev, d) => { events.push(d); emit(ev, d); };
  const sh = (await api(s.base, "/api/shows", "POST", { name: "S", kind: "timeline", timeline: { durationMs: 90000, bpm: 120, cues: [
    { id: "q_a", controllerId: "all", at: 0, dur: 1000, state: { seg: [{ fx: 0 }] } }, { id: "q_b", controllerId: "c1", at: 0, dur: 1000, state: { seg: [{ fx: 0 }] } }] } })).json();
  let r = await request(s.base, "/api/shows", { headers: { "accept-encoding": "gzip" } });
  const list = (await api(s.base, "/api/shows")).json().shows;
  assert.equal(list[0].timeline, undefined);
  assert.deepEqual([list[0].durationMs, list[0].cueCount, list[0].cueControllers, list[0].bpm, list[0].name, list[0].updatedAt], [90000, 2, 2, 120, "S", sh.updatedAt]);
  assert.ok(r.headers.etag);
  assert.equal((await request(s.base, "/api/shows", { headers: { "if-none-match": r.headers.etag } })).status, 304);
  r = await request(s.base, `/api/shows/${sh.id}`);
  assert.equal(r.headers.etag, `W/"${sh.updatedAt}"`);
  assert.equal(r.json().timeline.cues.length, 2);
  assert.equal((await request(s.base, `/api/shows/${sh.id}`, { headers: { "if-none-match": r.headers.etag } })).status, 304);
  assert.equal((await api(s.base, `/api/shows/${sh.id}?summary=1`)).json().cueCount, 2);
  const p = (await api(s.base, `/api/shows/${sh.id}`, "PATCH", { name: "T" })).json();
  assert.deepEqual(events.at(-1), { id: sh.id, updatedAt: p.updatedAt });
  // a song URL with its version is the song's own: kept by the browser
  await request(s.base, `/api/shows/${sh.id}/audio`, { method: "PUT", body: Buffer.alloc(100, 1), headers: { "content-type": "audio/mpeg" } });
  const au = (await api(s.base, `/api/shows/${sh.id}`)).json().audio;
  assert.match((await request(s.base, `/api/shows/${sh.id}/audio?v=${encodeURIComponent(au.uploadedAt)}`)).headers["cache-control"], /immutable/);
  assert.doesNotMatch((await request(s.base, `/api/shows/${sh.id}/audio`)).headers["cache-control"], /immutable/);
});

test("the sync check's clicks: a private folder, gone when the check ends", async t => {
  const s = await startApp({ audioCommand: `"${process.execPath}" -e "setTimeout(()=>{},60000)" {file}` });
  t.after(() => s.close());
  // no controllers: refused, and no file left behind
  await api(s.base, "/api/settings", "PUT", { shows: { sound: "server" } });
  const before = fs.readdirSync(path.dirname(tmpDir())).filter(x => x.startsWith("glowsmith-clicks")).flatMap(d => { try { return fs.readdirSync(path.join(path.dirname(tmpDir()), d)).map(f => path.join(d, f)); } catch { return []; } });
  assert.equal((await api(s.base, "/api/player/sync-test", "POST", { seconds: 5, bpm: 100 })).status, 409);
  const after = fs.readdirSync(path.dirname(tmpDir())).filter(x => x.startsWith("glowsmith-clicks")).flatMap(d => { try { return fs.readdirSync(path.join(path.dirname(tmpDir()), d)).map(f => path.join(d, f)); } catch { return []; } });
  assert.deepEqual(after.filter(x => !before.includes(x)), []);
});
