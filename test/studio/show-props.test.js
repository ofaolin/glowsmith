// Props (show-props.js): the runs and sections of your layouts as lanes of a timeline show, and how the
// lane renderer draws them over the controller's own cue (show-timeline.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { showProps, propInfo, propId, propLeds, PROP_ID_RE } from "../../www/js/show-props.js";
import { housePositions } from "../../www/js/house-map.js";
import { createEngine } from "../../www/engine/wled-engine.js";
import { LaneRenderer, effectState, laneMembers } from "../../www/js/show-timeline.js";

// shaped like real layouts: a roofline controller with four runs and two sections, a tree garland split in two
const FRONT = { id: "l_5f2899", name: "Front of house", runs: [
  { id: "r_peak", name: "High Peak", controllerId: "c_roof", start: 0, count: 36 },
  { id: "r_porch", name: "Porch Awning", controllerId: "c_roof", start: 36, count: 36 },
  { id: "r_garage", name: "Garage", controllerId: "c_roof", start: 72, count: 62 },
  { id: "r_gable", name: "Gable", controllerId: "c_roof", start: 134, count: 23 }],
  sections: [{ id: "s_center", name: "High Peak Center", controllerId: "c_roof", ranges: [[15, 21]] }, { id: "s_gable", name: "Gable", controllerId: "c_roof", ranges: [[142, 149]] }] };
const YARD = { id: "l_620e5d", name: "Yard", runs: [
  { id: "r_tree", name: "Tree garland", controllerId: "c_2rag", start: 0, count: 200 },
  { id: "r_rail", name: "Porch rail", controllerId: "c_other", start: 0, count: 60 }],
  sections: [{ id: "s_ttop", name: "Tree top", controllerId: "c_2rag", ranges: [[100, 200]] }, { id: "s_tbot", name: "Tree bottom", controllerId: "c_2rag", ranges: [[0, 100]] },
    { id: "s_both", name: "Across", controllerId: "c_roof", ranges: [[30, 40]] }] };
const OUTS = [{ controllerId: "c_2rag", leds: 150 }, { controllerId: "c_roof", leds: 157 }];

test("showProps: every run and section on the show's controllers, in order, clipped, with parents", () => {
  const ps = showProps({ layouts: [FRONT, YARD], outputs: OUTS });
  assert.deepEqual(ps.map(p => `${p.controllerId} ${p.kind} ${p.name}`), [
    "c_2rag run Tree garland", "c_2rag section Tree bottom", "c_2rag section Tree top",   // the show's controller order, then the first LED
    "c_roof run High Peak", "c_roof section High Peak Center", "c_roof section Across", "c_roof run Porch Awning", "c_roof run Garage", "c_roof run Gable", "c_roof section Gable"]);
  const by = n => ps.find(p => p.name === n && (n !== "Gable" || p.kind === "section"));
  assert.deepEqual(by("Tree garland").ranges, [[0, 150]], "clipped to the controller's 150 LEDs");
  assert.deepEqual(by("Tree top").ranges, [[100, 150]]);
  assert.equal(by("Tree top").parent, by("Tree garland").id);
  assert.equal(by("High Peak Center").parent, by("High Peak").id);
  assert.equal(by("Gable").parent, ps.find(p => p.name === "Gable" && p.kind === "run").id);
  assert.equal(by("Across").parent, null, "spans two runs: no parent");
  assert.ok(!ps.some(p => p.controllerId === "c_other"), "a controller not in the show has no props");
  for (const p of ps) { assert.match(p.id, PROP_ID_RE); assert.ok(p.layoutId); }
  assert.equal(new Set(ps.map(p => p.id)).size, ps.length);
  // the same ids every time, whatever else changes
  const again = showProps({ layouts: [YARD, { ...FRONT, runs: FRONT.runs.map(r => ({ ...r, name: r.name + "!" })) }], outputs: OUTS });
  assert.equal(again.find(p => p.name === "High Peak!").id, by("High Peak").id);
  assert.equal(by("High Peak").id, propId("l_5f2899", "r_peak"));
  // nothing left after clipping: dropped; the same prop in two layouts: once
  const short = showProps({ layouts: [FRONT, { ...FRONT, id: "l_copy" }], outputs: [{ controllerId: "c_roof", leds: 30 }] });
  assert.deepEqual(short.map(p => p.name), ["High Peak", "High Peak Center"]);
  assert.deepEqual(short[0].ranges, [[0, 30]]);
  assert.deepEqual(showProps({ layouts: [], outputs: OUTS }), []);
  assert.deepEqual([...propLeds({ ranges: [[2, 4], [6, 8]] })], [2, 3, 6, 7]);
});

test("propInfo: where a prop is and its shape", () => {
  const L = { id: "l_h", name: "House", canvas: { w: 2000, h: 1000 }, runs: [
    { id: "a", controllerId: "c_a", start: 0, count: 50, points: [[0, 100], [1000, 100]] },          // the roofline: wide
    { id: "b", controllerId: "c_a", start: 50, count: 30, points: [[1500, 0], [1500, 1000]] },       // a column: tall
    { id: "c", controllerId: "c_a", start: 80, count: 20, points: [[0, 500], [400, 900]] },          // a gable edge: a diagonal line
    { id: "d", controllerId: "c_a", start: 100, count: 40, points: [[1700, 400], [1900, 400], [1900, 600], [1700, 600]], closed: true },   // a wreath: a block
    { id: "e", controllerId: "c_a", start: 140, count: 20, points: [[2000, 100], [1000, 100]] }],    // the roof's mirror half
  sections: [] };
  const outputs = [{ controllerId: "c_a", leds: 160 }];
  const ps = showProps({ layouts: [L], outputs }), pos = housePositions({ layouts: [L], outputs });
  assert.ok(Math.abs(pos.aspect - 2) < 0.01, "the house is twice as wide as tall");
  const info = propInfo(ps, pos);
  assert.deepEqual(info.map(i => i.shape), ["wide", "tall", "line", "block", "wide"]);
  assert.deepEqual(info.map(i => i.leds), [50, 30, 20, 40, 20]);
  const [roof, col, , , mirror] = info;
  assert.ok(Math.abs(roof.cx - 0.25) < 0.01 && Math.abs(roof.cy - 0.1) < 0.01 && Math.abs(roof.w - 0.5) < 0.01, JSON.stringify(roof));
  assert.ok(Math.abs(col.cx - 0.75) < 0.01 && Math.abs(col.h - 1) < 0.01);
  assert.ok(Math.abs(mirror.cy - roof.cy) < 0.01 && Math.abs(mirror.cx - (1 - roof.cx)) < 0.01, "mirrored props: the same height, mirrored across");
  assert.equal(info[0].id, ps[0].id);
  assert.deepEqual(propInfo(ps.slice(0, 1), new Map())[0], { id: ps[0].id, leds: 50, cx: 0.5, cy: 0.5, w: 0, h: 0, shape: "block" }, "no positions");
});

// ------------------------------------------------------------------ the renderer
const solid = rgb => effectState({ fx: 0, col: [rgb, [0, 0, 0], [0, 0, 0]] });
const cue = (id, lane, at, dur, look, extra = {}) => ({ id, controllerId: lane, at, dur, state: Array.isArray(look) ? solid(look) : look, bri: 255, beat: null, fadeIn: 0, fadeOut: 0, ...extra });
const R = "p_run", S = "p_sec", R2 = "p_run2";
const PROPS = [
  { id: R, name: "Left", controllerId: "c_a", ranges: [[0, 10]], kind: "run", parent: null },
  { id: S, name: "Middle", controllerId: "c_a", ranges: [[2, 4], [6, 8]], kind: "section", parent: R },
  { id: R2, name: "Right", controllerId: "c_a", ranges: [[10, 20]], kind: "run", parent: null },
  { id: "p_elsewhere", name: "Other", controllerId: "c_b", ranges: [[0, 5]], kind: "run", parent: null }];
const base = { durationMs: 20000, bpm: 120, beatOffsetMs: 0, props: PROPS, groups: [{ id: "g_ab", name: "Both", controllerIds: ["c_a", "c_b"] }] };
const px = (rgb, i) => [...rgb.subarray(i * 3, i * 3 + 3)];
const mk = (timeline, opts = {}) => LaneRenderer.create({ createEngine, leds: 20, timeline, controllerId: "c_a", order: ["c_a", "c_b"], ...opts });

test("renderer: a section's cue > a run's > the controller's own > a group's > all", async () => {
  const W = [10, 10, 10], G = [20, 0, 20], B = [0, 0, 255], RED = [255, 0, 0], GRN = [0, 255, 0];
  const tl = { ...base, cues: [cue("q_all", "all", 0, 5000, W), cue("q_g", "g_ab", 0, 4000, G), cue("q_own", "c_a", 0, 3000, B), cue("q_r", R, 0, 2000, RED), cue("q_s", S, 0, 1000, GRN)] };
  const lane = await mk(tl);
  let f = lane.render(500);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 19].map(i => px(f, i)), [RED, RED, GRN, GRN, RED, RED, GRN, GRN, RED, RED, B, B]);
  f = lane.render(1500); assert.deepEqual([px(f, 2), px(f, 9), px(f, 10)], [RED, RED, B]);
  f = lane.render(2500); assert.deepEqual([px(f, 0), px(f, 19)], [B, B]);
  f = lane.render(3500); assert.deepEqual([px(f, 0), px(f, 19)], [G, G]);
  f = lane.render(4500); assert.deepEqual([px(f, 0), px(f, 19)], [W, W]);
  f = lane.render(6000); assert.deepEqual([px(f, 0), px(f, 19)], [[0, 0, 0], [0, 0, 0]]);
  // a prop's cue over a dark controller: only its LEDs light
  f = lane.render(500, 7000);   // jumped back
  assert.deepEqual(px(f, 3), GRN);
  const only = await mk({ ...base, cues: [cue("q_s", S, 0, 1000, GRN)] });
  f = only.render(100);
  assert.deepEqual([...Array(20).keys()].filter(i => f[i * 3 + 1]), [2, 3, 6, 7]);
  assert.equal(only.props.get(S).eng.ledCount, 4, "a WLED look on an engine of the prop's size");
  assert.equal(only.props.get(R).eng, null, "no engine for a prop without cues");
  assert.equal(only.props.has("p_elsewhere"), false, "another controller's props aren't drawn here");
  lane.destroy(); only.destroy();
});

test("renderer: a prop's look runs along it; levels, fades and the beat apply to its LEDs", async () => {
  // a Glowsmith look across the house (x): each LED takes the color at its place in the house, not along the prop
  const pos = new Float32Array(40);
  for (let i = 0; i < 20; i++) { pos[i * 2] = 1 - i / 19; pos[i * 2 + 1] = 0.5; }
  const glow = axis => ({ gs: { fx: "glow", col: [[255, 0, 0], [0, 0, 255]], amount: 0, floor: 100, axis } });
  let lane = await mk({ ...base, cues: [cue("q_x", S, 0, 4000, glow("x")), cue("q_strip", R2, 0, 4000, glow("strip"))] }, { positions: pos });
  let f = lane.render(1000);
  assert.ok(px(f, 2)[2] > 200 && px(f, 2)[0] < 40, "LED 2 is far right in the house: blue");
  assert.deepEqual(px(f, 10), [255, 0, 0], "along the prop: its first LED takes the first color");
  assert.deepEqual(px(f, 19), [0, 0, 255], "…its last the last");
  assert.deepEqual([...lane.props.get(S).pos], [2, 3, 6, 7].flatMap(i => [pos[i * 2], pos[i * 2 + 1]]), "the prop's positions: its LEDs' places in the house");
  assert.equal(lane.props.get(S).engP, null, "Glowsmith's looks need no engine");
  lane.destroy();

  // brightness and a fade: on the prop's pixels only
  lane = await mk({ ...base, cues: [cue("q_own", "c_a", 0, 4000, [0, 0, 200]), cue("q_r", R, 0, 4000, [200, 0, 0], { bri: 128, fadeIn: 1000 })] });
  f = lane.render(500);
  assert.ok(Math.abs(px(f, 0)[0] - 200 * (128 / 255) * 0.5) <= 1, String(px(f, 0)));
  assert.deepEqual(px(f, 15), [0, 0, 200]);
  lane.destroy();

  // a chase on a group of props: the beat moves from member to member in the group's order
  const tl = { ...base, groups: [{ id: "g_p", name: "Sides", controllerIds: [R2, R] }], cues: [cue("q_c", "g_p", 0, 4000, [255, 255, 255], { beat: "chase" })] };
  assert.deepEqual(laneMembers(tl, "g_p", ["c_a", "c_b"]), [R2, R], "a group of props: its own order");
  assert.deepEqual(laneMembers(base, "g_ab", ["c_b", "c_a"]), ["c_b", "c_a"], "a group of controllers: the show's order (as before)");
  lane = await mk(tl);
  f = lane.render(100);   // beat 0: the first member
  assert.ok(px(f, 15)[0] > 200 && px(f, 5)[0] < 30, `${px(f, 15)} ${px(f, 5)}`);
  f = lane.render(600);   // beat 1: the second
  assert.ok(px(f, 5)[0] > 200 && px(f, 15)[0] < 30);
  lane.destroy();
});

test("renderer: the timeline changes while playing (cues, props)", async () => {
  const tl = { ...base, cues: [cue("q_r", R, 0, 4000, { gs: { fx: "chord", col: [[0, 255, 0]] } })] };
  const lane = await mk(tl);
  assert.deepEqual(px(lane.render(100), 0), [0, 255, 0]);
  // its look becomes WLED's: an engine is made for the prop, then it draws
  lane.setTimeline({ ...tl, cues: [cue("q_r", R, 0, 4000, [255, 0, 0])] });
  assert.deepEqual(px(lane.render(125), 0), [0, 0, 0], "until the engine is ready, what's under it shows");
  await lane.ready;
  assert.deepEqual(px(lane.render(150), 0), [255, 0, 0]);
  // the prop gets fewer LEDs in a new snapshot
  lane.setTimeline({ ...tl, props: PROPS.map(p => p.id === R ? { ...p, ranges: [[0, 5]] } : p), cues: [cue("q_r", R, 0, 4000, [255, 0, 0])] });
  await lane.ready;
  const f = lane.render(175);
  assert.deepEqual([px(f, 4), px(f, 5)], [[255, 0, 0], [0, 0, 0]]);
  // the prop is gone: its cue plays nowhere
  lane.setTimeline({ ...tl, props: PROPS.filter(p => p.id !== R), cues: [cue("q_r", R, 0, 4000, [255, 0, 0])] });
  assert.deepEqual(px(lane.render(200), 0), [0, 0, 0]);
  lane.destroy();
});
