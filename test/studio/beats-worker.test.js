// The song analysis worker's client (www/js/beats-worker.js): without Worker (here, in node) it runs the
// analysis in place, as a promise; the dispatch table covers what the editor asks for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runInWorker, stopWorker, workerState } from "../../www/js/beats-worker.js";
import { findHits, waveformPeaks } from "../../www/js/beats.js";

const SR = 22050;
// 8 s at 120 BPM: a kick on every beat
function song() {
  const x = new Float32Array(SR * 8);
  for (let t = 0; t < 8; t += 0.5) { const s = Math.round(t * SR); for (let i = 0; i < SR * 0.12 && s + i < x.length; i++) x[s + i] += Math.sin(2 * Math.PI * 60 * i / SR) * Math.exp(-i / (SR * 0.04)) * 0.8; }
  return x;
}

test("gridAnalysis: the hits and chords of the song in one answer, the drum track's hits when given", async () => {
  const x = song(), grid = { bpm: 120, offsetMs: 0 };
  const r = await runInWorker("gridAnalysis", [x, SR, grid]);
  assert.deepEqual(r.hits.kick, findHits(x, SR, grid).kick);
  assert.ok(r.hits.kick.length >= 12);
  assert.ok(Array.isArray(r.chords));
  assert.equal(r.drumHits, null);
  const d = await runInWorker("gridAnalysis", [x, SR, { bpm: null, offsetMs: 0 }, x.slice(), SR]);
  assert.equal(d.chords, null);
  assert.ok(d.drumHits.kick.length >= 12);
});

test("songPrep: the waveform and the loudness", async () => {
  const x = song();
  const p = await runInWorker("songPrep", [x, SR, { buckets: 100, stepMs: 50 }]);
  assert.equal(p.peaks.length, 200);
  assert.deepEqual([...p.peaks], [...waveformPeaks(x, 100)]);
  assert.ok(p.energy.level.length > 150 && p.energy.bass && p.energy.high);
});

test("an unknown analysis is refused; without Worker nothing runs elsewhere; stopWorker is safe with nothing running", async () => {
  await assert.rejects(runInWorker("nope", []), /no such analysis/);
  assert.deepEqual(workerState(), { running: false, pending: 0, broken: false });
  stopWorker();
  assert.equal((await runInWorker("findHits", [song(), SR, { bpm: 120 }])).kick.length >= 12, true);
});
