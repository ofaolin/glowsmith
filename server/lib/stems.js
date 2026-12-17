// Instrument separation ("stems") for timeline shows: the files a browser needs
// to split a song into vocals, drums, bass, guitar, piano and the rest, with
// WLED's lights then following each one (www/js/stems.js does the splitting,
// on the browser's graphics chip through WebGPU; for browsers that can't,
// lib/stems-jobs.js does it on this server's CPU).
//
// This server fetches them once from pinned URLs, checks each against its
// SHA-256, keeps them in DATA_DIR/stems-cache and serves them to browsers on
// the network (so a separation needs the internet only the first time):
//   the model   htdemucs_6s (Hybrid Transformer Demucs v4, 6 sources; MIT), as
//               an ONNX file made runnable on WebGPU (kramp/htdemucs-6s-webgpu-onnx,
//               a constant-folded copy of StemSplitio/htdemucs-6s-onnx)
//   the runtime ONNX Runtime Web (MIT): its WebGPU build and the WebAssembly it loads,
//               and its plain WebAssembly build (for this server)
// See docs/ARCHITECTURE.md "Instruments".
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HttpError } from "./http-util.js";

const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
const MODEL = "https://huggingface.co/kramp/htdemucs-6s-webgpu-onnx/resolve/0c850a01007f48d94900b21b49a0d0ae1a17239f/";
export const STEM_ASSETS = [
  { name: "ort.webgpu.min.mjs", url: ORT + "ort.webgpu.min.mjs", sha256: "329cd956772397a1aedd668e911195d39afefb182f6fc14aafa4f08ac8d8f379", size: 70742, type: "text/javascript" },
  { name: "ort-wasm-simd-threaded.asyncify.mjs", url: ORT + "ort-wasm-simd-threaded.asyncify.mjs", sha256: "59cf781530e1a16df2a291d78798e3ec1152467edaec402d6f9599d85047c302", size: 53457, type: "text/javascript" },
  { name: "ort-wasm-simd-threaded.asyncify.wasm", url: ORT + "ort-wasm-simd-threaded.asyncify.wasm", sha256: "ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec", size: 28747738, type: "application/wasm" },
  // the same runtime's plain WebAssembly build, for separating on this server (lib/stems-worker.js) for browsers that can't
  { name: "ort.wasm.min.mjs", url: ORT + "ort.wasm.min.mjs", sha256: "c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234", size: 53725, type: "text/javascript", server: true },
  { name: "ort-wasm-simd-threaded.mjs", url: ORT + "ort-wasm-simd-threaded.mjs", sha256: "30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3", size: 24738, type: "text/javascript", server: true },
  { name: "ort-wasm-simd-threaded.wasm", url: ORT + "ort-wasm-simd-threaded.wasm", sha256: "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d", size: 14848852, type: "application/wasm", server: true },
  { name: "htdemucs_6s.onnx", url: MODEL + "htdemucs_6s.onnx", sha256: "a3f5050696cda4b2344d465123acb21ee699dad7d0634dba1d282497a04ac86a", size: 284797240, type: "application/octet-stream" },
];
export const STEM_MODEL = { name: "htdemucs_6s", file: "htdemucs_6s.onnx", sources: ["drums", "bass", "other", "vocals", "guitar", "piano"], sampleRate: 44100, segment: 343980 };

export class StemAssets {
  // dir: the cache; fetch / assets: injectable (tests)
  constructor({ dir, fetch: f = globalThis.fetch, assets = STEM_ASSETS, log } = {}) {
    this.dir = dir; this.fetch = f; this.assets = assets; this.log = log;
    this.jobs = new Map();       // name → Promise (downloading)
    this.progress = new Map();   // name → bytes so far
    this.errors = new Map();
    fs.mkdirSync(dir, { recursive: true });
    for (const x of fs.readdirSync(dir)) if (x.includes(".part-")) fs.rmSync(path.join(dir, x), { force: true });
  }
  #asset(name) {
    const a = this.assets.find(x => x.name === name);
    if (!a) throw new HttpError(404, "no such file");
    return a;
  }
  file(name) { return path.join(this.dir, this.#asset(name).name); }
  cached(name) {
    try { return fs.statSync(this.file(name)).size === this.#asset(name).size; } catch { return false; }
  }
  status() {
    const assets = this.assets.map(a => ({ name: a.name, size: a.size, cached: this.cached(a.name), downloading: this.jobs.has(a.name), bytes: this.cached(a.name) ? a.size : this.progress.get(a.name) || 0, error: this.errors.get(a.name) || null }));
    const total = assets.reduce((t, a) => t + a.size, 0), done = assets.reduce((t, a) => t + a.bytes, 0);
    return { model: STEM_MODEL, ready: assets.every(a => a.cached), total, done, downloading: assets.some(a => a.downloading), error: assets.find(a => a.error)?.error || null, assets };
  }
  /** fetch every file that's missing (in the background); → status */
  prepare() {
    for (const a of this.assets) if (!this.cached(a.name) && !this.jobs.has(a.name)) this.#download(a).catch(() => {});
    return this.status();
  }
  /** a file, downloaded first when it isn't here yet */
  async ensure(name) {
    const a = this.#asset(name);
    if (this.cached(name)) return this.file(name);
    await this.#download(a);
    return this.file(name);
  }
  #download(a) {
    if (this.jobs.has(a.name)) return this.jobs.get(a.name);
    const job = (async () => {
      this.errors.delete(a.name);
      this.progress.set(a.name, 0);
      const tmp = path.join(this.dir, `${a.name}.part-${crypto.randomBytes(4).toString("hex")}`);
      try {
        let r;
        try { r = await this.fetch(a.url, { headers: { "User-Agent": "Glowsmith (WLED light shows)" }, redirect: "follow", signal: AbortSignal.timeout(30 * 60 * 1000) }); }
        catch (e) { throw new HttpError(502, `couldn't download ${a.name}: ${e.cause?.code || e.message}`); }
        if (!r.ok || !r.body) throw new HttpError(502, `couldn't download ${a.name} (${r.status})`);
        const hash = crypto.createHash("sha256");
        let n = 0;
        const count = new Transform({ transform: (chunk, _e, cb) => { n += chunk.length; hash.update(chunk); this.progress.set(a.name, n); if (n > a.size) cb(new HttpError(502, `${a.name} is larger than it should be`)); else cb(null, chunk); } });
        await pipeline(Readable.fromWeb(r.body), count, fs.createWriteStream(tmp));
        const sum = hash.digest("hex");
        if (sum !== a.sha256 || n !== a.size) throw new HttpError(502, `${a.name} didn't match its checksum: not using it`);
        await fsp.rename(tmp, this.file(a.name));
        this.log?.info?.(`stems: downloaded ${a.name} (${Math.round(a.size / 1048576)} MB)`);
      } catch (e) {
        await fsp.rm(tmp, { force: true });
        this.errors.set(a.name, e.message);
        throw e instanceof HttpError ? e : new HttpError(502, e.message);
      } finally {
        this.jobs.delete(a.name);
      }
    })();
    this.jobs.set(a.name, job);
    return job;
  }
  type(name) { return this.#asset(name).type; }
}
