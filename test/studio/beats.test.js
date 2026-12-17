// The timeline editor's beat finder (www/js/beats.js) on synthetic songs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findTempo, waveformPeaks, monoOf } from "../../www/js/beats.js";

const SR = 22050;
// kick on every beat, a quieter hat on the off-beats, noise underneath
function song({ bpm, offsetMs, seconds = 30, hats = true, seed = 1 }) {
  const x = new Float32Array(SR * seconds);
  let r = seed;
  const rnd = () => ((r = (r * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
  for (let i = 0; i < x.length; i++) x[i] = rnd() * 0.05;
  const beat = 60 / bpm;
  for (let t = offsetMs / 1000; t < seconds; t += beat) {
    const s = Math.round(t * SR);
    for (let i = 0; i < SR * 0.12 && s + i < x.length; i++) x[s + i] += Math.sin(2 * Math.PI * 60 * i / SR) * Math.exp(-i / (SR * 0.04)) * 0.8;
    if (hats) {
      const h = Math.round((t + beat / 2) * SR);
      for (let i = 0; i < SR * 0.03 && h + i < x.length; i++) x[h + i] += rnd() * 0.3 * Math.exp(-i / (SR * 0.008));
    }
  }
  return x;
}

const phaseErr = (got, want, bpm) => {
  const p = 60000 / bpm;
  const d = Math.abs(((got - want) % p + p) % p);
  return Math.min(d, p - d);
};

for (const [bpm, off] of [[128, 300], [96, 120], [140, 0], [174, 410], [75, 900]]) {
  test(`finds ${bpm} BPM and its beats`, () => {
    const r = findTempo(song({ bpm, offsetMs: off }), SR);
    assert.ok(r, "a tempo");
    assert.ok(Math.abs(r.bpm - bpm) < 1, `bpm ${r.bpm} (want ${bpm})`);
    assert.ok(phaseErr(r.offsetMs, off, bpm) < 30, `offset ${r.offsetMs} (want ${off} mod ${Math.round(60000 / bpm)})`);
    assert.ok(r.confidence > 0.2, `confidence ${r.confidence}`);
  });
}

test("noise: no confident beat", () => {
  const x = new Float32Array(SR * 20);
  let r = 7;
  for (let i = 0; i < x.length; i++) x[i] = ((r = (r * 1103515245 + 12345) >>> 0) / 2 ** 32 - 0.5) * 0.4;
  const t = findTempo(x, SR);
  assert.ok(!t || t.confidence < 0.2, JSON.stringify(t));
});

test("waveform peaks and the mono mix", () => {
  const x = new Float32Array([0, 0.5, -0.25, 0, 1, -1, 0, 0]);
  assert.deepEqual([...waveformPeaks(x, 2)], [-0.25, 0.5, -1, 1]);
  const buf = { numberOfChannels: 2, length: 2, getChannelData: i => i ? new Float32Array([1, 0]) : new Float32Array([0, 1]) };
  assert.deepEqual([...monoOf(buf)], [0.5, 0.5]);
});
