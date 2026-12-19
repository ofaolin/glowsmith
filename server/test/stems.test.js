// The instrument separator's files (lib/stems.js): fetched once from pinned
// URLs, checked against their SHA-256, cached, served to browsers.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { startApp, api, tmpDir } from "./helpers.js";
import { StemAssets, STEM_ASSETS, STEM_MODEL } from "../lib/stems.js";
import { StemJobs } from "../lib/stems-jobs.js";

const bytes = (n, seed) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255));
const sha = b => crypto.createHash("sha256").update(b).digest("hex");
const FILES = { "ort.webgpu.min.mjs": bytes(500, 1), "htdemucs_6s.onnx": bytes(40000, 2) };
const ASSETS = [
  { name: "ort.webgpu.min.mjs", url: "https://cdn.test/ort.webgpu.min.mjs", sha256: sha(FILES["ort.webgpu.min.mjs"]), size: 500, type: "text/javascript" },
  { name: "htdemucs_6s.onnx", url: "https://models.test/htdemucs_6s.onnx", sha256: sha(FILES["htdemucs_6s.onnx"]), size: 40000, type: "application/octet-stream" },
];
function fakeFetch(log, { corrupt = false, slow = 0 } = {}) {
  return async url => {
    log.push(url);
    if (slow) await new Promise(r => setTimeout(r, slow));
    const name = url.split("/").pop(), b = FILES[name];
    if (!b) return new Response("no", { status: 404 });
    const body = corrupt ? Buffer.from(b).fill(0) : b;
    return new Response(body, { headers: { "content-length": String(body.length) } });
  };
}

test("the pinned files: exact versions, checksums and sizes", () => {
  assert.deepEqual(STEM_ASSETS.map(a => a.name), ["ort.webgpu.min.mjs", "ort-wasm-simd-threaded.asyncify.mjs", "ort-wasm-simd-threaded.asyncify.wasm",
    "ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm", "htdemucs_6s.onnx"]);
  assert.deepEqual(STEM_ASSETS.filter(a => a.server).map(a => a.name), ["ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]);
  for (const a of STEM_ASSETS) {
    assert.match(a.sha256, /^[0-9a-f]{64}$/, a.name);
    assert.ok(a.size > 1000 && a.url.startsWith("https://"), a.name);
    assert.ok(/@1\.31\.1\/|\/resolve\/[0-9a-f]{40}\//.test(a.url), `${a.name}: a pinned version`);
  }
  assert.deepEqual(STEM_MODEL.sources, ["drums", "bass", "other", "vocals", "guitar", "piano"]);
});

test("cache: downloads once (even asked twice at once), checks the checksum, keeps nothing that doesn't match", async () => {
  const dir = tmpDir(), log = [];
  const s = new StemAssets({ dir, fetch: fakeFetch(log, { slow: 30 }), assets: ASSETS });
  assert.equal(s.status().ready, false);
  const [a, b] = await Promise.all([s.ensure("htdemucs_6s.onnx"), s.ensure("htdemucs_6s.onnx")]);
  assert.equal(a, b);
  assert.equal(log.filter(u => u.endsWith(".onnx")).length, 1, "one download for both");
  assert.deepEqual(fs.readFileSync(a), FILES["htdemucs_6s.onnx"]);
  await s.ensure("htdemucs_6s.onnx");
  assert.equal(log.length, 1, "then from the cache");
  s.prepare();
  await new Promise(r => setTimeout(r, 120));
  const st = s.status();
  assert.equal(st.ready, true);
  assert.equal(st.done, st.total);
  // a file that doesn't match its checksum is refused and not kept
  const dir2 = tmpDir(), bad = new StemAssets({ dir: dir2, fetch: fakeFetch([], { corrupt: true }), assets: ASSETS });
  await assert.rejects(bad.ensure("ort.webgpu.min.mjs"), e => e.status === 502 && /checksum/.test(e.message));
  assert.deepEqual(fs.readdirSync(dir2), []);
  assert.match(bad.status().error, /checksum/);
  await assert.rejects(bad.ensure("../../etc/passwd"), e => e.status === 404);
  // leftovers of an interrupted download are cleared on start
  fs.writeFileSync(path.join(dir2, "htdemucs_6s.onnx.part-abcd"), "x");
  new StemAssets({ dir: dir2, fetch: fakeFetch([]), assets: ASSETS });
  assert.deepEqual(fs.readdirSync(dir2), []);
});

test("the API: status, prepare, the files served (ranges, cached for a year)", async t => {
  const log = [];
  const s = await startApp({ stemsFetch: fakeFetch(log), stemsAssets: ASSETS });
  t.after(() => s.close());
  let r = await api(s.base, "/api/stems");
  assert.equal(r.json().ready, false);
  assert.deepEqual(r.json().model.sources, STEM_MODEL.sources);
  r = await api(s.base, "/api/stems/prepare", "POST", {});
  assert.equal(r.status, 200);
  for (let i = 0; i < 50 && !(await api(s.base, "/api/stems")).json().ready; i++) await new Promise(res => setTimeout(res, 20));
  assert.equal((await api(s.base, "/api/stems")).json().ready, true);
  let f = await fetch(`${s.base}/api/stems/assets/ort.webgpu.min.mjs`);
  assert.equal(f.status, 200);
  assert.equal(f.headers.get("content-type"), "text/javascript");
  assert.match(f.headers.get("cache-control"), /max-age=31536000, immutable/);
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), FILES["ort.webgpu.min.mjs"]);
  f = await fetch(`${s.base}/api/stems/assets/htdemucs_6s.onnx`, { headers: { Range: "bytes=100-199" } });
  assert.equal(f.status, 206);
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), FILES["htdemucs_6s.onnx"].subarray(100, 200));
  f = await fetch(`${s.base}/api/stems/assets/nope.bin`);
  assert.equal(f.status, 404);
  assert.equal(log.length, 2, "each file fetched once");
});

// separating on the server (lib/stems-jobs.js), with a fake model run: one song at a time, progress, cancel
const RESULT = { stems: { stepMs: 50, level: { drums: "AAAA" }, pitch: null }, hits: { kick: [0, 500], snare: [], hat: [] }, present: ["drums"] };
function fakeRunner(calls, { chunks = 3, stepMs = 20, fail = null } = {}) {
  return async (input, onProgress, signal) => {
    calls.push(input);
    onProgress({ phase: "loading" });
    for (let k = 1; k <= chunks; k++) {
      await new Promise(r => setTimeout(r, stepMs));
      if (signal.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" });
      onProgress({ phase: "separate", done: k, total: chunks, etaMs: (chunks - k) * stepMs });
    }
    if (fail) throw new Error(fail);
    onProgress({ phase: "listen" });
    return RESULT;
  };
}
const pcmOf = (sec, ch = 2) => new Uint8Array(44100 * sec * ch * 2);
const until = async (fn, ms = 3000) => { const t = Date.now() + ms; while (!(await fn())) { if (Date.now() > t) throw new Error("timed out"); await new Promise(r => setTimeout(r, 10)); } };

test("server separation: queued one at a time, with progress; cancel; refusals", async () => {
  const dir = tmpDir(), calls = [];
  const assets = new StemAssets({ dir, fetch: fakeFetch([]), assets: ASSETS });
  const jobs = new StemJobs({ assets, runner: fakeRunner(calls), totalMem: 16 * 1024 ** 3, threads: 4 });
  const a = jobs.start(pcmOf(10), { rate: 44100, channels: 2, bpm: 120, offsetMs: 30 });
  const b = jobs.start(pcmOf(5), { rate: 44100, channels: 2 });
  assert.equal(jobs.get(b.id).state, "waiting");
  assert.equal(jobs.get(b.id).ahead, 1);
  await until(() => jobs.get(a.id).state === "done");
  const ra = jobs.get(a.id);
  assert.deepEqual(ra.result, RESULT);
  assert.equal(ra.done, 3);
  assert.equal(calls[0].bpm, 120); assert.equal(calls[0].offsetMs, 30); assert.equal(calls[0].channels, 2); assert.equal(calls[0].threads, 4);
  assert.equal(calls[0].dir, dir);
  assert.ok(assets.cached("htdemucs_6s.onnx"), "the model fetched first");
  await until(() => jobs.get(b.id).state === "done");
  assert.equal(calls[1].bpm, null);
  // cancel while it runs
  const c = jobs.start(pcmOf(5), { rate: 44100, channels: 2 });
  await until(() => jobs.get(c.id).state === "separating");
  assert.equal(jobs.cancel(c.id).state, "cancelled");
  await new Promise(r => setTimeout(r, 100));
  assert.equal(jobs.get(c.id).state, "cancelled");
  // and one that fails
  const failing = new StemJobs({ assets, runner: fakeRunner([], { fail: "out of memory" }), totalMem: 16 * 1024 ** 3 });
  const f = failing.start(pcmOf(1, 1), { rate: 44100, channels: 1 });
  await until(() => failing.get(f.id).state === "error");
  assert.match(failing.get(f.id).error, /out of memory/);
  // refusals
  assert.throws(() => jobs.start(pcmOf(1), { rate: 48000, channels: 2 }), e => e.status === 400);
  assert.throws(() => jobs.start(pcmOf(1), { rate: 44100, channels: 3 }), e => e.status === 400);
  assert.throws(() => jobs.start(new Uint8Array(7), { rate: 44100, channels: 2 }), e => e.status === 400);
  assert.throws(() => jobs.get("nope"), e => e.status === 404);
  const small = new StemJobs({ assets, runner: fakeRunner([]), totalMem: 2 * 1024 ** 3 });
  assert.match(small.unable(), /2\.0 GB/);
  assert.throws(() => small.start(pcmOf(1), { rate: 44100, channels: 2 }), e => e.status === 507 && /Chrome or Edge/.test(e.message));
});

test("server separation: the API (16-bit PCM in, what the lights follow out)", async t => {
  const calls = [];
  const s = await startApp({ stemsFetch: fakeFetch([]), stemsAssets: ASSETS, stemsRunner: fakeRunner(calls), stemsTotalMem: 16 * 1024 ** 3 });
  t.after(() => s.close());
  assert.equal((await api(s.base, "/api/stems")).json().serverUnable, null);
  const pcm = new Int16Array(44100 * 2 * 2).fill(1000);
  let r = await fetch(`${s.base}/api/stems/jobs`, { method: "POST", body: Buffer.from(pcm.buffer), headers: { "Content-Type": "application/octet-stream", "X-Sample-Rate": "44100", "X-Channels": "2", "X-Bpm": "128", "X-Offset-Ms": "40" } });
  assert.equal(r.status, 200);
  const { id } = await r.json();
  await until(async () => (await api(s.base, `/api/stems/jobs/${id}`)).json().state === "done");
  assert.deepEqual((await api(s.base, `/api/stems/jobs/${id}`)).json().result, RESULT);
  assert.equal(calls[0].bpm, 128);
  assert.equal(calls[0].pcm.byteLength, pcm.byteLength);
  assert.equal(new Int16Array(calls[0].pcm.buffer)[5], 1000);
  r = await fetch(`${s.base}/api/stems/jobs`, { method: "POST", body: Buffer.alloc(100), headers: { "Content-Type": "application/octet-stream", "X-Sample-Rate": "22050", "X-Channels": "2" } });
  assert.equal(r.status, 400);
  r = await fetch(`${s.base}/api/stems/jobs/${id}`, { method: "DELETE" });
  assert.equal((await r.json()).state, "done", "finished ones stay finished");
  assert.equal((await api(s.base, "/api/stems/jobs/nope")).status, 404);
  const small = await startApp({ stemsFetch: fakeFetch([]), stemsAssets: ASSETS, stemsRunner: fakeRunner([]), stemsTotalMem: 1024 ** 3 });
  t.after(() => small.close());
  assert.match((await api(small.base, "/api/stems")).json().serverUnable, /memory/);
  r = await fetch(`${small.base}/api/stems/jobs`, { method: "POST", body: Buffer.from(pcm.buffer), headers: { "Content-Type": "application/octet-stream", "X-Sample-Rate": "44100", "X-Channels": "2" } });
  assert.equal(r.status, 507);
});

test("server separation: memory is checked before the song comes in (not again after), and again when its turn comes; a cap on what waits; close ends everything", async () => {
  const assets = { prepare() {}, assets: [], status: () => ({ ready: true }) };
  let free = 1024 ** 3;
  const calls = [];
  const jobs = new StemJobs({ assets, runner: fakeRunner(calls, { chunks: 2, stepMs: 20 }), totalMem: 4 * 1024 ** 3, freeMem: () => free, limits: { maxQueuedBytes: 1000 } });
  // short of memory: refused before the upload; the same song after the upload (admitted: the upload itself took some) is taken
  assert.throws(() => jobs.start(pcmOf(0.001), { rate: 44100, channels: 2 }), e => e.status === 503 && /short of memory/.test(e.message));
  const a = jobs.start(new Uint8Array(400), { rate: 44100, channels: 2 }, { admitted: true });
  // …but its turn only comes with the memory there: it fails clearly rather than swapping the box
  await until(() => jobs.get(a.id).state === "error");
  assert.match(jobs.get(a.id).error, /short of memory/);
  assert.equal(calls.length, 0, "the separator never started");
  free = 8 * 1024 ** 3;
  // what waits in memory is capped
  const slow = new StemJobs({ assets, runner: fakeRunner([], { chunks: 20, stepMs: 20 }), totalMem: 16 * 1024 ** 3, limits: { maxQueuedBytes: 1000 } });
  const running = slow.start(new Uint8Array(400), { rate: 44100, channels: 2 });
  slow.start(new Uint8Array(800), { rate: 44100, channels: 2 });   // waiting: 800 of 1000
  assert.throws(() => slow.start(new Uint8Array(400), { rate: 44100, channels: 2 }), e => e.status === 503 && /other songs/.test(e.message));
  assert.doesNotThrow(() => slow.start(new Uint8Array(200), { rate: 44100, channels: 2 }));
  await until(() => slow.get(running.id).state === "separating");
  // shutting down: the running one and the waiting ones end (a worker thread would keep the process alive)
  slow.close();
  assert.ok([...slow.jobs.values()].every(j => j.state === "cancelled"), [...slow.jobs.values()].map(j => j.state).join());
  assert.deepEqual(slow.queue, []);
  await new Promise(r => setTimeout(r, 60));
  assert.ok([...slow.jobs.values()].every(j => j.state === "cancelled"), "nothing restarted");
});
