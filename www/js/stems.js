// Splitting a song into its instruments (vocals, drums, bass, guitar, piano,
// the rest), so a show's lights can follow each one. The model is htdemucs_6s
// (Hybrid Transformer Demucs v4) as ONNX, run by ONNX Runtime Web:
//   here      on this computer's graphics chip (WebGPU), when the browser can:
//             a secure page (https or localhost) with WebGPU, and not Safari
//             (it takes ~2 GB of memory; Safari reloads a tab long before that)
//   server    otherwise on the Glowsmith server (server/lib/stems-jobs.js): the
//             song decoded here, sent as 16-bit PCM, separated there on its CPU
// Both use www/js/stems-analysis.js (here its listening runs in a worker, beats-worker.js). The audio of the instruments is not kept,
// only what the lights follow (each one's loudness, its notes, the singer's pitch).
//
//   const w = where();                                     // { mode: "here" | "server", gpu, why, safari } (a first guess)
//   const w = await whereNow();                            // the same, once the graphics chip has answered
//   const a = await separate(songBytes, { mix, mixRate, bpm, offsetMs, onProgress, signal });
//            // → { analysis: { stems, hits, present }, where: "here" | "server", drums?: { rate, x } }
import { api, request } from "./api.js";
import { separateSong, SESSION_OPTIONS, RATE } from "./stems-analysis.js";
import { runInWorker } from "./beats-worker.js";

const OUT_RATE = 22050;
/** stems-analysis.js analyze(), off this thread (half a second for six tracks). The tracks and the mix stay yours: copies go over */
export function analyze(tracks, rate, { mix, ...opts }) {
  const copy = {}, transfer = [];
  for (const [k, x] of Object.entries(tracks)) { copy[k] = x.slice(); transfer.push(copy[k].buffer); }
  const m = mix.slice(); transfer.push(m.buffer);
  return runInWorker("analyze", [copy, rate, { mix: m, ...opts }], transfer);
}
export const STEM_LABELS = { vocals: "Vocals", drums: "Drums", bass: "Bass", guitar: "Guitar", piano: "Piano", other: "Other" };

// the graphics chip: null until asked, then whether the browser got one (WebGPU can be there with no chip to use)
let adapter = null, adapterAsk = null;
function askAdapter() {
  adapterAsk ||= (async () => {
    try { adapter = !!(await navigator.gpu.requestAdapter()); } catch { adapter = false; }
    return adapter;
  })();
  return adapterAsk;
}
/** where it runs: "here" (this browser's graphics chip) or "server", and why. Sync: a first guess until whereNow() has asked the chip */
export function where() {
  const safari = /^((?!chrome|chromium|android|crios|fxios|edg).)*safari/i.test(navigator.userAgent || "");
  // localStorage "glowsmith:stems-on" = "server" | "here": choose (troubleshooting, tests)
  let forced = null; try { forced = localStorage.getItem("glowsmith:stems-on"); } catch {}
  if (forced === "server" || forced === "here") return { mode: forced, gpu: forced === "here", why: forced === "server" ? "chosen" : "", safari };
  const why = !globalThis.isSecureContext ? "insecure" : !navigator.gpu ? "no-webgpu" : safari ? "safari" : adapter === false ? "no-gpu" : "";
  if (!why && adapter === null) askAdapter();   // the answer is there for the next look
  return { mode: why ? "server" : "here", gpu: !why, why, safari };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const abortable = signal => { if (signal?.aborted) throw new DOMException("Cancelled", "AbortError"); };

/** wait until the Glowsmith server has the model and the runtime (it fetches them the first time) */
async function serverReady(onProgress, signal) {
  let st = await api.stems.prepare();
  while (!st.ready) {
    abortable(signal);
    if (st.error && !st.downloading) throw new Error(`The Glowsmith server couldn't get the separation model: ${st.error}`);
    onProgress?.({ phase: "server", done: st.done, total: st.total });
    await sleep(800);
    st = await api.stems.status();
  }
  return st;
}

// reads a file through (into the browser's cache) without keeping it, reporting progress
async function warm(url, onBytes, signal) {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`Couldn't load ${url.split("/").pop()} (${r.status})`);
  const total = Number(r.headers.get("content-length")) || 0;
  if (!r.body) return;
  const reader = r.body.getReader();
  let n = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; n += value.length; onBytes?.(n, total || n); }
}

/** where() once the browser has said whether it has a graphics chip for WebGPU */
export async function whereNow() {
  let forced = null; try { forced = localStorage.getItem("glowsmith:stems-on"); } catch {}
  const w = where();
  if (forced === "server" || forced === "here" || w.mode !== "here") return w;
  await askAdapter();
  return where();
}

/**
 * Separates a song (its file's bytes, any format the browser decodes) and listens to the instruments.
 * opts: mix / mixRate (the song, mono: the loudness reference), bpm / offsetMs (the beat grid, for the drum hits),
 * onProgress({ phase: "server" | "model" | "upload" | "queue" | "loading" | "separate" | "listen", done, total, etaMs, where }), signal.
 */
export async function separate(songBytes, opts = {}) {
  if ((await whereNow()).mode !== "here") return separateOnServer(songBytes, opts);
  try { return await separateHere(songBytes.slice(0), opts); }
  catch (e) {
    if (e?.name === "AbortError") throw e;
    // the graphics chip couldn't (no adapter after all, out of memory, a driver's refusal): the server does it
    console.warn("separating here failed, on the server instead:", e);
    adapter = false;
    return separateOnServer(songBytes, opts);
  }
}

async function separateHere(songBytes, { mix, mixRate, bpm, offsetMs, onProgress, signal }) {
  const progress = p => onProgress?.({ ...p, where: "here" });
  await serverReady(progress, signal);
  abortable(signal);
  const base = new URL("/api/stems/assets/", location.href).href;
  const ort = await import(base + "ort.webgpu.min.mjs");
  ort.env.wasm.wasmPaths = base;
  ort.env.wasm.numThreads = globalThis.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
  ort.env.logLevel = "error";
  // the runtime fetches the model itself (no copy here); first read through once for the progress bar (then cached)
  await warm(base + "htdemucs_6s.onnx", (n, total) => progress({ phase: "model", done: n, total }), signal);
  abortable(signal);
  const session = await ort.InferenceSession.create(base + "htdemucs_6s.onnx", { executionProviders: ["webgpu"], ...SESSION_OPTIONS });
  try {
    const audio = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(songBytes);
    const L = audio.getChannelData(0), R = audio.numberOfChannels > 1 ? audio.getChannelData(1) : L;
    const sep = await separateSong(ort, session, L, R, { onProgress: progress, signal, pause: () => sleep(0) });
    progress({ phase: "listen" });
    await sleep(30);
    const analysis = await analyze(sep.tracks, OUT_RATE, { mix, mixRate, bpm, offsetMs, rates: sep.rates });
    return { analysis, where: "here", drums: sep.tracks.drums && analysis.present.includes("drums") ? { rate: sep.rates.drums, x: sep.tracks.drums } : null };
  } finally {
    await session.release?.();
  }
}

// On the Glowsmith server: the song decoded here (any format this browser plays, Apple Lossless too in Safari),
// sent as 16-bit stereo at 44.1 kHz; the server separates it and listens to it, and sends back what the lights follow.
async function separateOnServer(songBytes, { bpm, offsetMs, onProgress, signal }) {
  const progress = p => onProgress?.({ ...p, where: "server" });
  progress({ phase: "upload", done: 0, total: 1 });
  const audio = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(songBytes);
  const n = audio.length, L = audio.getChannelData(0), R = audio.numberOfChannels > 1 ? audio.getChannelData(1) : L;
  const pcm = new Int16Array(2 * n);
  for (let i = 0; i < n; i++) { pcm[i] = Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))); pcm[n + i] = Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))); }
  abortable(signal);
  // the upload is cancelled with the rest; cancelled just after it got there, the job it started is cancelled too
  const job = await request("POST", "/api/stems/jobs", new Blob([pcm.buffer]), { timeout: 600000, signal, headers: {
    "Content-Type": "application/octet-stream", "X-Sample-Rate": String(RATE), "X-Channels": "2", "X-Bpm": String(bpm || ""), "X-Offset-Ms": String(Math.round(offsetMs || 0)) } });
  const cancel = () => api.stems.cancel(job.id).catch(() => {});
  if (signal?.aborted) { cancel(); throw new DOMException("Cancelled", "AbortError"); }
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      await sleep(1000);
      abortable(signal);
      const st = await api.stems.job(job.id);
      if (st.state === "done") return { analysis: st.result, where: "server", drums: null };
      if (st.state === "error") throw new Error(st.error || "the server couldn't separate it");
      if (st.state === "cancelled") throw new DOMException("Cancelled", "AbortError");
      progress(st.state === "waiting" ? { phase: st.assets ? "server" : "queue", done: st.assets?.done || 0, total: st.assets?.total || 0, ahead: st.ahead || 0 }
        : st.state === "listening" ? { phase: "listen" }
        : { phase: st.state === "loading" ? "loading" : "separate", done: st.done || 0, total: st.total || 0, etaMs: st.etaMs });
    }
  } finally { signal?.removeEventListener("abort", cancel); }
}

/** separated tracks you made elsewhere: files named after their instrument (vocals.wav, drums.mp3…) */
export function stemOfFile(name) {
  const n = name.toLowerCase();
  if (/vocal|voice|vox|acapella|a_cappella|singing/.test(n) && !/no[_ -]?vocal|instrumental|karaoke/.test(n)) return "vocals";
  if (/drum|perc/.test(n)) return "drums";
  if (/bass/.test(n)) return "bass";
  if (/guitar|gtr/.test(n)) return "guitar";
  if (/piano|keys|keyboard/.test(n)) return "piano";
  if (/other|instrument|accomp|music|synth|strings|rest/.test(n)) return "other";
  return null;
}
export async function decodeStemFiles(files) {
  const tracks = {};
  for (const f of files) {
    const k = stemOfFile(f.name);
    if (!k) throw new Error(`Which instrument is “${f.name}”? Name the files after them: vocals, drums, bass, guitar, piano, other.`);
    const a = await new OfflineAudioContext(1, 1, OUT_RATE).decodeAudioData(await f.arrayBuffer());
    const x = new Float32Array(a.length);
    for (let c = 0; c < a.numberOfChannels; c++) { const d = a.getChannelData(c); for (let i = 0; i < a.length; i++) x[i] += d[i] / a.numberOfChannels; }
    tracks[k] = tracks[k] ? tracks[k].map((v, i) => v + (x[i] || 0)) : x;
  }
  return { rate: OUT_RATE, tracks };
}
