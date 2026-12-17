// Glowsmith's own effects (www/js/music-fx.js), the house map (www/js/house-map.js), and the lane renderer drawing them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMusicFx, validateMusicFx, MUSIC_FX, LEAD_MS } from "../../www/js/music-fx.js";
import { housePositions } from "../../www/js/house-map.js";
import { LaneRenderer } from "../../www/js/show-timeline.js";
import { createEngine } from "../../www/engine/wled-engine.js";

const N = 100;
const tl = {
  durationMs: 20000, bpm: 120, beatOffsetMs: 0, downbeat: 0,
  notes: { vocals: [[1000, 60, 500], [2000, 72, 500], [3000, 66, 2000]] },
  hits: { kick: [4000, 4500], snare: [], hat: [] },
  chords: [[0, 0, 0], [8000, 9, 1]],
};
const draw = (gs, t, extra = {}) => renderMusicFx(gs, { t, tc: t, leds: N, pos: null, member: null, tl, seed: 1, ...extra }, new Uint8Array(N * 3));
const lit = out => { const on = []; for (let i = 0; i < N; i++) if (out[i * 3] + out[i * 3 + 1] + out[i * 3 + 2] > 30) on.push(i); return on; };
const centre = on => on.reduce((a, b) => a + b, 0) / on.length;

test("notes: a spot placed by pitch, held while it sounds, then ringing out", () => {
  const red = { fx: "notes", src: "vocals", col: [[255, 0, 0]], width: 10, decay: 300 };
  assert.deepEqual(lit(draw(red, 900)), [], "nothing before the first note");
  const low = lit(draw(red, 1100)), high = lit(draw(red, 2100)), mid = lit(draw(red, 3100));
  assert.ok(centre(low) < 10, `the lowest note at the start (${centre(low)})`);
  assert.ok(centre(high) > 90, `the highest at the end (${centre(high)})`);
  assert.ok(Math.abs(centre(mid) - 50) < 8, `in between (${centre(mid)})`);
  assert.ok(draw(red, 3100 + 1500)[Math.round(centre(mid)) * 3] > 60, "held while the note sounds");
  assert.deepEqual(lit(draw(red, 1000 + 500 + 1200)), [], "rung out after the note ends");
  // drawn a little early: the attack peaks on the note
  assert.ok(draw(red, 1000 - LEAD_MS + 15)[3] > 0);
});

test("hits: a fill that decays; sparkles; the same picture after a seek", () => {
  const fill = { fx: "hits", src: "kick", style: "fill", col: [[0, 0, 255]], decay: 200 };
  const at = t => draw(fill, t)[50 * 3 + 2];
  assert.ok(at(3990) > 200, "at its peak right on the kick (drawn a little early)");
  assert.ok(at(4150) < at(3990));
  assert.equal(at(4390), 0, "gone before the next kick");
  assert.ok(at(4490) > 200, "the next kick");
  const sp = { fx: "hits", src: "kick", style: "sparkle", col: [[255, 255, 255]], decay: 300 };
  const a = lit(draw(sp, 4020)), b = lit(draw(sp, 4020));
  assert.ok(a.length > 10 && a.length < 60, `some LEDs sparkle (${a.length})`);
  assert.deepEqual(a, b, "deterministic");
});

test("sweep crosses the strip once per period; chords take their colors; layers", () => {
  const sw = { fx: "sweep", every: 4, width: 10, tail: 0, axis: "strip", col: [[255, 255, 255]] };
  const c1 = centre(lit(draw(sw, 500))), c2 = centre(lit(draw(sw, 1500)));
  assert.ok(c1 < c2, `moves forward (${c1} → ${c2})`);
  const ch = { fx: "chord", col: [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [255, 0, 255], [0, 255, 255], [255, 128, 0], [128, 0, 255]] };
  assert.deepEqual([...draw(ch, 1000).subarray(150, 153)], [255, 0, 0], "C: the first color");
  assert.notDeepEqual([...draw(ch, 9000).subarray(150, 153)], [255, 0, 0], "A minor: another");
  const stack = { fx: "stack", layers: [{ fx: "glow", src: "level", col: [[20, 20, 20]], floor: 100 }, { fx: "hits", src: "kick", col: [[0, 0, 255]] }] };
  const o = draw(stack, 3990);
  assert.ok(o[2] > 200 && o[0] >= 15, "the kick over the glow");
});

test("across the house: x follows the positions", () => {
  const pos = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) { pos[i * 2] = 1 - i / (N - 1); pos[i * 2 + 1] = 0.5; }   // a strip wired right to left
  const sw = { fx: "sweep", every: 4, width: 10, tail: 0, axis: "x", col: [[255, 255, 255]] };
  assert.ok(centre(lit(draw(sw, 500, { pos }))) > 70, "starts on the house's left: this strip's far end");
});

test("validation: effects, sources, colors, settings; layers", () => {
  assert.deepEqual(validateMusicFx({ fx: "notes", src: "piano", col: [[1, 2, 3]], decay: 500 }), { fx: "notes", src: "piano", col: [[1, 2, 3]], decay: 500 });
  assert.equal(validateMusicFx({ fx: "hits" }).src, "kick");
  for (const bad of [{ fx: "lasers" }, { fx: "notes", src: "kazoo" }, { fx: "notes", decay: 1 }, { fx: "glow", col: [[300, 0, 0]] }, { fx: "stack", layers: [] },
    { fx: "stack", layers: [{ fx: "stack", layers: [{ fx: "glow" }] }] }, { fx: "sweep", axis: "diagonal" }]) assert.throws(() => validateMusicFx(bad), JSON.stringify(bad));
  for (const k of Object.keys(MUSIC_FX)) if (k !== "stack") assert.ok(validateMusicFx({ fx: k }), k);
});

test("house positions: from a layout, between placed LEDs, and a slice for a controller in no layout", () => {
  const layout = { id: "l_1", name: "House", canvas: { w: 1000, h: 500 }, runs: [{ id: "r1", controllerId: "c_a", start: 0, count: 10, shape: "line", points: [[0, 0], [900, 0]] }] };
  const pos = housePositions({ layouts: [layout], outputs: [{ controllerId: "c_a", leds: 10 }, { controllerId: "c_b", leds: 4 }] });
  const a = pos.get("c_a"), b = pos.get("c_b");
  assert.ok(Math.abs(a[0]) < 1e-6 && Math.abs(a[18] - 1) < 1e-6, "left to right across the lights");
  assert.equal(b.length, 8);
  assert.ok(b[0] >= 0.5 && b[6] <= 1, "c_b: the second slice");
});

test("the lane renderer draws a Glowsmith look (and still WLED's)", async () => {
  const timeline = { ...tl, cues: [
    { id: "q_1", controllerId: "c_a", at: 0, dur: 5000, state: { gs: { fx: "hits", src: "kick", col: [[0, 255, 0]] } }, bri: 255, beat: null, fadeIn: 0, fadeOut: 0 },
    { id: "q_2", controllerId: "c_a", at: 5000, dur: 5000, state: { seg: [{ fx: 0, col: [[255, 0, 0]] }] }, bri: 255, beat: null, fadeIn: 0, fadeOut: 0 } ] };
  const lane = await LaneRenderer.create({ createEngine, leds: 20, timeline, controllerId: "c_a" });
  assert.ok(lane.render(3990)[1] > 200, "the kick, green");
  assert.equal(lane.render(4400)[1], 0);
  assert.deepEqual([...lane.render(6000).subarray(0, 3)], [255, 0, 0], "then WLED's Solid");
  lane.destroy();
});
