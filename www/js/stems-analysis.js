// The instrument separator's core, the same in a browser (www/js/stems.js) and
// on the Glowsmith server (server/lib/stems-worker.js): running the model over
// a song in overlapping windows, and listening to what comes out. No DOM, no
// network: plain functions on Float32Arrays.
import { stemLevel, loudDb, findOnsets, findPitch, findHits, notesFrom } from "./beats.js";

export const SOURCES = ["drums", "bass", "other", "vocals", "guitar", "piano"];   // the model's output order
export const N = 343980, RATE = 44100;                                           // its window: 7.8 s at 44.1 kHz
// what each instrument is kept at: the drums at 22.05 kHz (hi-hats are above 6 kHz), the rest at 11.025 kHz
// (their loudness, note starts and the voice's pitch need no more): less memory
export const KEEP = { drums: 2, bass: 4, other: 4, vocals: 4, guitar: 4, piano: 4 };
export const SESSION_OPTIONS = { graphOptimizationLevel: "all", enableCpuMemArena: false, enableMemPattern: false };

const aborted = signal => { if (signal?.aborted) { const e = new Error("Cancelled"); e.name = "AbortError"; throw e; } };

/**
 * Runs the model (an ONNX Runtime session: mix [1, 2, N] → stems [1, 6, 2, N]) over a stereo song at 44.1 kHz in
 * windows overlapping by a quarter (linear crossfades), each instrument mixed to mono at its KEEP rate as it comes.
 * onProgress({ phase: "separate", done, total, etaMs }); pause(): awaited between windows (a browser yields there).
 * → { rates: { drums: 22050, … }, tracks: { drums: Float32Array, … }, seconds }
 */
export async function separateSong(ort, session, L, R, { onProgress, signal, pause } = {}) {
  const total = L.length, overlap = Math.floor(N / 4), stride = N - overlap;
  const chunks = Math.max(1, Math.ceil(total / stride));
  const window = new Float32Array(N).fill(1);
  for (let i = 0; i < overlap; i++) { const v = i / overlap; window[i] = v; window[N - 1 - i] = v; }
  const tracks = {}, weights = {};
  for (const s of SOURCES) { const len = Math.ceil(total / KEEP[s]); tracks[s] = new Float32Array(len); weights[KEEP[s]] ||= new Float32Array(len); }
  const buf = new Float32Array(2 * N), t0 = Date.now();
  for (let k = 0; k < chunks; k++) {
    aborted(signal);
    const start = k * stride, len = Math.min(N, total - start);
    buf.fill(0);
    buf.set(L.subarray(start, start + len), 0); buf.set(R.subarray(start, start + len), N);
    const out = await session.run({ mix: new ort.Tensor("float32", buf, [1, 2, N]) });
    const d = out.stems.data;
    for (let si = 0; si < SOURCES.length; si++) {
      const name = SOURCES[si], tr = tracks[name], dv = KEEP[name], l = si * 2 * N, r = l + N, g = 0.5 / dv;
      for (let i = 0; i < len; i++) tr[((start + i) / dv) | 0] += (d[l + i] + d[r + i]) * g * window[i];
    }
    for (const [dv, wt] of Object.entries(weights)) { const g = 1 / dv; for (let i = 0; i < len; i++) wt[((start + i) / dv) | 0] += g * window[i]; }
    out.stems.dispose?.();
    const spent = Date.now() - t0;
    onProgress?.({ phase: "separate", done: k + 1, total: chunks, etaMs: Math.round(spent / (k + 1) * (chunks - k - 1)) });
    if (pause) await pause();
  }
  for (const s of SOURCES) { const tr = tracks[s], wt = weights[KEEP[s]]; for (let i = 0; i < tr.length; i++) if (wt[i] > 1e-6) tr[i] /= wt[i]; }
  return { rates: Object.fromEntries(SOURCES.map(s => [s, RATE / KEEP[s]])), tracks, seconds: total / RATE };
}

const b64 = bytes => {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s);
};

/**
 * What the lights follow, from the separated tracks: each one's loudness (against the whole song: mix, mono),
 * where its notes start, the singer's notes, and the drum hits (from the drums alone: much cleaner than the mix).
 * rates: each track's sample rate (default `rate`).
 * → { stems: tl.stems, hits: { kick, snare, hat (when there are drums), vocal, bassnote, guitar, piano, other }, notes: tl.notes, present: [names] }
 *   notes: each pitched instrument's notes, [[ms, midi, durMs], …] (what Glowsmith's own effects play)
 */
export function analyze(tracks, rate, { mix, mixRate, bpm = null, offsetMs = 0, stepMs = 50, rates = {} }) {
  const songDb = loudDb(mix, mixRate), level = {}, present = [], hits = {};
  const rateOf = n => rates[n] || rate;
  for (const [name, x] of Object.entries(tracks)) {
    const l = stemLevel(x, rateOf(name), songDb, stepMs);
    if (!l.present) continue;
    present.push(name);
    level[name] = b64(l.level);
  }
  const has = n => present.includes(n);
  if (has("drums")) { const h = findHits(tracks.drums, rateOf("drums"), { bpm, offsetMs }); hits.kick = h.kick; hits.snare = h.snare; hits.hat = h.hat; }
  if (has("vocals")) hits.vocal = findOnsets(tracks.vocals, rateOf("vocals"), { minGapMs: 120 });
  if (has("bass")) hits.bassnote = findOnsets(tracks.bass, rateOf("bass"), { minGapMs: 110 });
  for (const n of ["guitar", "piano", "other"]) if (has(n)) hits[n] = findOnsets(tracks[n], rateOf(n), { minGapMs: 100 });
  let pitch = null, pitchRange;
  const notes = {};
  if (has("vocals")) { const p = findPitch(tracks.vocals, rateOf("vocals"), { stepMs }); pitch = b64(p.notes); pitchRange = [p.lo, p.hi]; notes.vocals = notesFrom(hits.vocal, p.notes, stepMs).slice(0, 6000); }
  // the other pitched instruments' notes: their note starts, at the pitch they settle on
  const RANGE = { bass: [28, 400], guitar: [70, 1200], piano: [50, 1500], other: [60, 1500] }, START = { bass: "bassnote" };
  for (const n of ["bass", "guitar", "piano", "other"]) {
    if (!has(n) || !hits[START[n] || n]?.length) continue;
    const p = findPitch(tracks[n], rateOf(n), { stepMs, fmin: RANGE[n][0], fmax: RANGE[n][1] });
    const list = notesFrom(hits[START[n] || n], p.notes, stepMs).slice(0, 6000);
    if (list.length) notes[n] = list;
  }
  return { stems: { stepMs, level, pitch, ...(pitchRange ? { pitchRange } : {}) }, hits, notes, present };
}

/** the song's mono mix at about 11 kHz (the loudness every instrument is measured against) from 44.1 kHz stereo */
export function mixOf(L, R) {
  const n = Math.floor(L.length / 4), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < 4; k++) s += L[i * 4 + k] + R[i * 4 + k]; out[i] = s / 8; }
  return { mix: out, mixRate: RATE / 4 };
}
