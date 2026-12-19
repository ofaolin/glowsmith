// The song's analysis off the page's thread: the drum hits and chords on a beat
// grid (beats.js) and the separated instruments' listening (stems-analysis.js)
// take 0.3-0.5 s each on a 4-minute song, more on a long one: run in a module
// Worker so the editor doesn't freeze on every BPM edit.
//
// One file, two halves. Imported by the page (timeline.js, stems.js) it is the
// client: runInWorker(fn, args, transfer?) → a promise of FNS[fn](...args) run
// in the worker (made on first use; without Worker, run right here). Loaded as
// the worker itself, it answers { id, fn, args } with { id, result } or
// { id, error }. A stale answer is the caller's to drop (the song or grid moved
// on); stopWorker() ends the worker and rejects what's in flight (AbortError):
// a new song, the page going away.
import { findHits, findChords, waveformPeaks, energyCurve } from "./beats.js";
import { analyze } from "./stems-analysis.js";

const FNS = {
  findHits, findChords, analyze,
  // a song just decoded: its waveform and loudness (what the editor draws and the lights follow)
  songPrep: (x, rate, { buckets, stepMs }) => ({ peaks: waveformPeaks(x, buckets), energy: energyCurve(x, rate, stepMs) }),
  // the hits and chords of a song on its grid in one go (one copy of the song over); drums: the separated drum track, when there is one
  gridAnalysis: (x, rate, grid, drums = null, drumsRate = 0) => ({
    hits: findHits(x, rate, grid),
    chords: grid.bpm ? findChords(x, rate, grid) : null,
    drumHits: drums ? findHits(drums, drumsRate, grid) : null,
  }),
};

const inWorker = typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope;
if (inWorker) {
  self.onmessage = e => {
    const { id, fn, args } = e.data || {};
    try { self.postMessage({ id, result: FNS[fn](...args) }); }
    catch (err) { self.postMessage({ id, error: err?.message || String(err) }); }
  };
}

let worker = null, broken = false, seq = 0;
const pending = new Map();   // id → { resolve, reject }
const cancelled = () => { const e = new Error("Cancelled"); e.name = "AbortError"; return e; };
function make() {
  const w = new Worker(new URL("./beats-worker.js", import.meta.url), { type: "module" });
  w.onmessage = e => {
    const { id, result, error } = e.data || {};
    const p = pending.get(id); if (!p) return;
    pending.delete(id);
    error != null ? p.reject(new Error(error)) : p.resolve(result);
  };
  // it couldn't load (an old browser): what's waiting runs here, and so does everything after
  w.onerror = () => { broken = true; stopWorker(new Error("worker failed")); };
  return w;
}
/** FNS[fn](...args) in the worker (the buffers in `transfer` go over without a copy: don't keep using them) */
export function runInWorker(fn, args, transfer = []) {
  if (!FNS[fn]) return Promise.reject(new Error(`no such analysis: ${fn}`));
  if (broken || typeof Worker === "undefined" || inWorker) return new Promise(r => r(FNS[fn](...args)));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    try { (worker ||= make()).postMessage({ id, fn, args }, transfer); }
    catch (e) { pending.delete(id); reject(e); }
  });
}
/** ends the worker; what's in flight is rejected (an AbortError unless `why` is given). The next call makes a new one */
export function stopWorker(why = null) {
  worker?.terminate(); worker = null;
  const all = [...pending.values()]; pending.clear();
  for (const p of all) p.reject(why || cancelled());
}
export const workerState = () => ({ running: !!worker, pending: pending.size, broken });
if (!inWorker && typeof addEventListener === "function") addEventListener("pagehide", () => stopWorker());
