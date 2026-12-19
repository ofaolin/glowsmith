// Instrument separation on this server, for browsers that can't do it
// themselves (Safari runs out of memory; plain http pages and browsers without
// WebGPU don't get the graphics chip). The browser decodes the song and sends
// it here as 16-bit PCM; one song is separated at a time (the model takes ~3 GB
// and every CPU core it's given), in a worker thread (lib/stems-worker.js) that
// ends after each song. What comes back is only what the lights follow (each
// instrument's loudness, note starts, the singer's pitch, the drum hits).
//
//   jobs.start(pcm, { rate, channels, bpm, offsetMs }) → { id }
//   jobs.get(id) → { id, state, ahead, done, total, etaMs, assets?, result?, error? }
//     state: waiting (behind another song, or for the model to download) | loading | separating | listening | done | error | cancelled
//   jobs.cancel(id)
import os from "node:os";
import crypto from "node:crypto";
import { Worker } from "node:worker_threads";
import { HttpError } from "./http-util.js";
import { STEM_MODEL } from "./stems.js";

// minMemory: the least a server can have at all. roomyMemory / minFree: a separation takes ~3 GB on top of
// everything else. With 6 GB or more that's there (the system gives back its file cache, which macOS and Linux
// count as used, so their "free" figure says little there); below that (a 4 GB Pi) it is only when that much is
// free when the song starts, or the separator (and maybe the show) would be killed for memory.
// busyThreads: the cores a separation gets while a show plays, so the show's frames keep their time.
// maxQueuedBytes: the songs waiting their turn are kept in memory as PCM (~317 MB for 30 minutes): this much at most.
export const STEM_JOB_LIMITS = { maxSeconds: 30 * 60, maxQueued: 4, maxQueuedBytes: 640 * 1024 ** 2, keepMs: 10 * 60 * 1000, minMemory: 3.5 * 1024 ** 3, roomyMemory: 6 * 1024 ** 3, minFree: 3.5 * 1024 ** 3, busyThreads: 2 };
const WORKER = new URL("./stems-worker.js", import.meta.url);

/** the real thing: a worker thread over the cached model. → Promise<result>; onProgress(p); signal ends the thread */
export function workerRunner({ dir, pcm, channels, bpm, offsetMs, threads }, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { workerData: { dir, pcm, channels, bpm, offsetMs, threads }, transferList: [pcm.buffer], resourceLimits: { maxOldGenerationSizeMb: 2048 } });
    let settled = false;
    const end = (fn, v) => { if (settled) return; settled = true; signal?.removeEventListener("abort", onAbort); w.terminate().catch(() => {}); fn(v); };
    const onAbort = () => { const e = new Error("Cancelled"); e.name = "AbortError"; end(reject, e); };
    signal?.addEventListener("abort", onAbort, { once: true });
    w.on("message", m => {
      if (m.progress) onProgress(m.progress);
      else if (m.result) end(resolve, m.result);
      else if (m.error) end(reject, new Error(m.error));
    });
    w.on("error", e => end(reject, e));
    w.on("exit", code => end(reject, new Error(code ? `the separator stopped (code ${code}): the server may be short of memory` : "the separator stopped")));
  });
}

export class StemJobs {
  // assets: a StemAssets (lib/stems.js); runner: (input, onProgress, signal) → Promise<result> (tests: a fake);
  // totalMem / freeMem(): the computer's memory (tests); busy(): a show is playing (fewer threads then)
  constructor({ assets, runner = workerRunner, log, totalMem = os.totalmem(), freeMem = () => os.freemem(), busy = () => false, threads = Math.max(1, Math.min(8, (os.availableParallelism?.() || os.cpus().length) - 1)), limits = {} } = {}) {
    this.assets = assets; this.runner = runner; this.log = log; this.totalMem = totalMem; this.freeMem = freeMem; this.busy = busy; this.threads = threads;
    this.limits = { ...STEM_JOB_LIMITS, ...limits };
    this.jobs = new Map();     // id → job
    this.queue = [];           // ids waiting
    this.running = null;
  }
  /** can this server do it at all → null or why not */
  unable() {
    if (this.totalMem < this.limits.minMemory) return `this server has ${(this.totalMem / 1024 ** 3).toFixed(1)} GB of memory; separating a song needs about 3.5 GB`;
    return null;
  }
  /** why a separation can't start right now for memory, or null (only on a small box: see minFree above) */
  #shortOfMemory() {
    if (this.totalMem >= this.limits.roomyMemory) return null;
    const free = this.freeMem();
    return free < this.limits.minFree ? `the server is short of memory right now (${(free / 1024 ** 3).toFixed(1)} GB free; separating needs about ${(this.limits.minFree / 1024 ** 3).toFixed(1)} GB): try again later, or use Chrome or Edge on a computer` : null;
  }
  /** whether a song of `bytes` bytes would be taken, before any of it is read (throws the reason).
   *  memory: false skips the free-memory check (start() after the song came in: the song itself took some) */
  admit({ rate, channels, bytes }, { memory = true } = {}) {
    const why = this.unable();
    if (why) throw new HttpError(507, `Can't separate instruments here: ${why}. Use Chrome or Edge on a computer (it separates the song itself).`);
    if (rate !== STEM_MODEL.sampleRate) throw new HttpError(400, `send the song at ${STEM_MODEL.sampleRate} Hz`);
    if (channels !== 1 && channels !== 2) throw new HttpError(400, "send 1 or 2 channels");
    if (!Number.isInteger(bytes) || bytes < 0) throw new HttpError(411, "send the song's length (Content-Length)");
    const frames = Math.floor(bytes / 2 / channels);
    if (!frames || bytes % (2 * channels)) throw new HttpError(400, "that isn't 16-bit PCM");
    if (frames > this.limits.maxSeconds * rate) throw new HttpError(413, `songs up to ${this.limits.maxSeconds / 60} minutes`);
    const queued = this.queue.reduce((n, id) => n + (this.jobs.get(id)?.input?.pcm.length || 0), 0);
    if (this.queue.length >= this.limits.maxQueued || queued + bytes > this.limits.maxQueuedBytes) throw new HttpError(503, "the server is separating other songs: try again in a few minutes");
    const short = memory ? this.#shortOfMemory() : null;
    if (short) throw new HttpError(503, short);
    return frames;
  }
  /** admitted: admit() already said yes to this song before it was read */
  start(pcm, { rate, channels, bpm = null, offsetMs = 0 }, { admitted = false } = {}) {
    const frames = this.admit({ rate, channels, bytes: pcm.length }, { memory: !admitted });
    this.#sweep();
    const id = crypto.randomBytes(6).toString("hex");
    const job = { id, state: "waiting", done: 0, total: Math.ceil(frames / Math.floor(STEM_MODEL.segment * 3 / 4)), etaMs: null, created: Date.now(), finished: null,
      input: { pcm, channels, bpm: Number.isFinite(bpm) && bpm > 0 ? bpm : null, offsetMs: Number.isFinite(offsetMs) ? offsetMs : 0 }, ac: new AbortController(), result: null, error: null };
    this.jobs.set(id, job);
    this.queue.push(id);
    this.assets.prepare();   // the model, if it isn't here yet: fetching it while the song waits
    this.#next();
    return { id };
  }
  get(id) {
    const j = this.jobs.get(id);
    if (!j) throw new HttpError(404, "no such separation (they're kept 10 minutes)");
    const out = { id, state: j.state, done: j.done, total: j.total, etaMs: j.etaMs };
    if (j.state === "waiting") {
      out.ahead = this.queue.indexOf(id) + (this.running ? 1 : 0);
      if (this.running === null || this.running === id) { const s = this.assets.status(); if (!s.ready) out.assets = { done: s.done, total: s.total, error: s.error }; }
    }
    if (j.state === "done") out.result = j.result;
    if (j.state === "error") out.error = j.error;
    return out;
  }
  cancel(id) {
    const j = this.jobs.get(id);
    if (!j) throw new HttpError(404, "no such separation");
    if (["done", "error", "cancelled"].includes(j.state)) return this.get(id);
    this.queue = this.queue.filter(x => x !== id);
    j.ac.abort();
    this.#finish(j, "cancelled");
    return this.get(id);
  }
  #finish(j, state, { result = null, error = null } = {}) {
    j.state = state; j.result = result; j.error = error; j.finished = Date.now(); j.input = null;
  }
  #sweep() {
    const old = Date.now() - this.limits.keepMs;
    for (const [id, j] of this.jobs) if (j.finished && j.finished < old) this.jobs.delete(id);
  }
  async #next() {
    if (this.running || !this.queue.length) return;
    const id = this.queue.shift(), j = this.jobs.get(id);
    if (!j || j.state !== "waiting") return this.#next();
    this.running = id;
    const t0 = Date.now();
    try {
      for (const a of this.assets.assets) if (a.server || a.name === STEM_MODEL.file) await this.assets.ensure(a.name);
      if (j.ac.signal.aborted) return;
      // its turn may come long after it was admitted: enough memory now, or it fails rather than swapping the box
      const short = this.#shortOfMemory();
      if (short) throw new Error(short);
      j.state = "loading";
      const threads = this.busy() ? Math.min(this.limits.busyThreads, this.threads) : this.threads;
      const result = await this.runner({ dir: this.assets.dir, ...j.input, threads }, p => {
        if (j.ac.signal.aborted) return;
        if (p.phase === "separate") { j.state = "separating"; j.done = p.done; j.total = p.total; j.etaMs = p.etaMs ?? null; }
        else if (p.phase === "listen") { j.state = "listening"; j.etaMs = null; }
      }, j.ac.signal);
      if (j.ac.signal.aborted) return;
      this.#finish(j, "done", { result });
      this.log?.info?.(`stems: separated a ${Math.round(j.total * 5.85)} s song on this server in ${Math.round((Date.now() - t0) / 1000)} s`);
    } catch (e) {
      if (!j.ac.signal.aborted) {
        this.#finish(j, "error", { error: e.message });
        this.log?.warn?.(`stems: separation failed: ${e.message}`);
      }
    } finally {
      this.running = null;
      this.#next();
    }
  }
  /** shutting down: every job ends (a worker thread would keep the process alive) */
  close() {
    for (const j of this.jobs.values()) {
      if (["done", "error", "cancelled"].includes(j.state)) continue;
      j.ac.abort();
      this.#finish(j, "cancelled");
    }
    this.queue = [];
  }
}
