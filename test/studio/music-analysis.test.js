// The song's chords and each instrument's notes (www/js/beats.js), on synthetic music.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findChords, notesFrom } from "../../www/js/beats.js";

const SR = 22050;
const hz = m => 440 * 2 ** ((m - 69) / 12);
// a progression, two bars a chord at 120 BPM: notes as sine tones with a little noise, plus a bass note an octave down
function progression(chords, { bpm = 120, beatsEach = 8, noise = 0.02, seed = 3 } = {}) {
  const beat = 60 / bpm, n = Math.round(chords.length * beatsEach * beat * SR), x = new Float32Array(n);
  let r = seed; const rnd = () => ((r = (r * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
  chords.forEach(([root, minor], k) => {
    const notes = [60 + root, 60 + root + (minor ? 3 : 4), 60 + root + 7, 48 + root];
    const a = Math.round(k * beatsEach * beat * SR), b = Math.round((k + 1) * beatsEach * beat * SR);
    for (let i = a; i < b; i++) { let s = 0; for (const m of notes) s += Math.sin(2 * Math.PI * hz(m) * i / SR); x[i] = s * 0.15 + rnd() * noise; }
  });
  return x;
}

test("chords: C, A minor, F, G, two bars each, found on the right beats", () => {
  const prog = [[0, 0], [9, 1], [5, 0], [7, 0]];
  const ch = findChords(progression(prog), SR, { bpm: 120, offsetMs: 0 });
  assert.deepEqual(ch.map(c => [c[1], c[2]]), prog);
  ch.forEach((c, k) => assert.ok(Math.abs(c[0] - k * 4000) <= 500, `chord ${k} at ${c[0]} ms`));
});

test("chords: a minor key, and no beat grid → nothing", () => {
  const prog = [[2, 1], [10, 0], [5, 0], [0, 0]];   // Dm, Bb, F, C
  assert.deepEqual(findChords(progression(prog), SR, { bpm: 120 }).map(c => [c[1], c[2]]), prog);
  assert.deepEqual(findChords(new Float32Array(SR * 4), SR, { bpm: null }), []);
});

test("notes: each start's settled pitch and how long it holds", () => {
  const step = 50, pitch = new Uint8Array(100);
  pitch.fill(60, 2, 20); pitch.fill(64, 22, 30); pitch.fill(67, 41, 60);   // C (0.1-1 s), E (1.1-1.5 s), a breath, G (2.05-3 s)
  const n = notesFrom([100, 1100, 1600, 2050], pitch, step);
  assert.deepEqual(n.map(x => x[1]), [60, 64, 67], "the breath at 1.6 s has no pitch");
  assert.equal(n[0][0], 100);
  assert.ok(n[0][2] >= 850 && n[0][2] <= 1000, `C holds ${n[0][2]} ms`);
  assert.ok(n[1][2] >= 350 && n[1][2] <= 500, `E holds ${n[1][2]} ms`);
});
