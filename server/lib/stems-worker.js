// One instrument separation on this server (a worker thread, started by
// lib/stems-jobs.js for each song and ended after it: the model takes ~3 GB
// while it runs, all of it given back when the thread goes).
//
// workerData: { dir (the stems cache), pcm (Int16, planar: the left channel then the right), channels, bpm, offsetMs, threads }
// posts { progress: { phase, done, total, etaMs } } … then { result: { stems, hits, present } } or { error }
import { parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { separateSong, analyze, mixOf, SESSION_OPTIONS } from "../../www/js/stems-analysis.js";

const { dir, pcm: raw, channels, bpm, offsetMs, threads } = workerData;
const progress = p => parentPort.postMessage({ progress: p });

try {
  progress({ phase: "loading" });
  const ort = await import(pathToFileURL(path.join(dir, "ort.wasm.min.mjs")).href);
  ort.env.wasm.wasmPaths = dir + path.sep;     // a plain path: Node can't fetch() file: URLs
  ort.env.wasm.numThreads = threads;
  ort.env.logLevel = "error";
  const session = await ort.InferenceSession.create(new Uint8Array(fs.readFileSync(path.join(dir, "htdemucs_6s.onnx"))), { executionProviders: ["wasm"], ...SESSION_OPTIONS });

  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength >> 1);
  const n = Math.floor(pcm.length / channels), L = new Float32Array(n), R = channels > 1 ? new Float32Array(n) : L;
  for (let i = 0; i < n; i++) L[i] = pcm[i] / 32768;
  if (channels > 1) for (let i = 0; i < n; i++) R[i] = pcm[n + i] / 32768;

  const sep = await separateSong(ort, session, L, R, { onProgress: progress });
  await session.release?.();
  progress({ phase: "listen" });
  const { mix, mixRate } = mixOf(L, R);
  const result = analyze(sep.tracks, 22050, { mix, mixRate, bpm, offsetMs, rates: sep.rates });
  parentPort.postMessage({ result });
} catch (e) {
  parentPort.postMessage({ error: e?.message || String(e) });
}
