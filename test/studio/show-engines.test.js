// LaneRenderer: props' WLED engines are made only around their WLED looks and
// given back after (browsers allow only so many wasm memories a page); which
// lane wins (own > group > all); hits on "accent".
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../../www/engine/wled-engine.js";
import { LaneRenderer, PROP_ENGINES, lastEvent, BEAT_ON, cueAt, cueAtSorted } from "../../www/js/show-timeline.js";
import { renderMusicFx, validateMusicFx } from "../../www/js/music-fx.js";

const solid = c => ({ seg: [{ fx: 0, col: [c, [0, 0, 0], [0, 0, 0]] }] });
const cue = (id, lane, at, dur, c) => ({ id, controllerId: lane, at, dur, state: solid(c), bri: 255, beat: null, fadeIn: 0, fadeOut: 0 });
const prop = (id, a, b) => ({ id, name: id, controllerId: "c_a", ranges: [[a, b]], kind: "run", parent: null });
const px = (rgb, i) => [...rgb.subarray(i * 3, i * 3 + 3)];
const RED = [255, 0, 0], BLUE = [0, 0, 255];

function tune(t, o) {
  const was = { ...PROP_ENGINES };
  Object.assign(PROP_ENGINES, o);
  t.after(() => { for (const k of ["cap", "aheadMs", "idleMs", "busyMs"]) PROP_ENGINES[k] = was[k]; });
}

test("lanes: a prop's engine is made just before its WLED look, and given back when idle", async t => {
  tune(t, { idleMs: 0 });
  let made = 0;
  const mk = o => { made++; return createEngine(o); };
  const tl = { durationMs: 20000, bpm: null, beatOffsetMs: 0, props: [prop("p_r", 0, 5)], groups: [], cues: [cue("q_r", "p_r", 10000, 2000, RED)] };
  const lane = await LaneRenderer.create({ createEngine: mk, leds: 10, timeline: tl, controllerId: "c_a" });
  t.after(() => lane.destroy());
  const s = lane.props.get("p_r");
  assert.equal(made, 1, "only the controller's engine at first");
  lane.render(5000);
  assert.equal(s.eng || s.engP, null, "nothing for a look 5 s away");
  lane.render(10000 - PROP_ENGINES.aheadMs + 100);
  assert.ok(s.engP, "being made ahead of the look");
  await lane.ready;
  assert.deepEqual(px(lane.render(10100), 0), RED, "ready when it starts");
  assert.equal(made, 2);
  lane.swept = -Infinity;
  lane.render(15000);
  assert.equal(s.eng, null, "given back after its look");
  assert.equal(PROP_ENGINES.slots.has(s), false);
  // started in the middle of the look (the server's first frame): made before create() resolves
  const at = await LaneRenderer.create({ createEngine, leds: 10, timeline: tl, controllerId: "c_a", at: 10500 });
  t.after(() => at.destroy());
  assert.deepEqual(px(at.render(10500), 0), RED);
});

test("lanes: at most PROP_ENGINES.cap prop engines; idle ones make room, ones in use don't", async t => {
  tune(t, { cap: 2 });
  const props = ["p1", "p2", "p3", "p4"].map((id, i) => prop(id, i * 2, i * 2 + 2));
  const tl = { durationMs: 20000, bpm: null, beatOffsetMs: 0, props, groups: [], cues: [
    cue("q_own", "c_a", 0, 20000, BLUE),
    cue("q1", "p1", 0, 1000, RED), cue("q2", "p2", 0, 1000, RED), cue("q3", "p3", 0, 1000, RED), cue("q4", "p4", 5000, 1000, RED)] };
  const lane = await LaneRenderer.create({ createEngine, leds: 10, timeline: tl, controllerId: "c_a" });
  t.after(() => lane.destroy());
  assert.equal(PROP_ENGINES.slots.size, 2, "two engines, not three");
  const f = lane.render(100);
  assert.equal([0, 2, 4].filter(i => px(f, i)[0] === 255).length, 2, "two props draw their look");
  assert.equal([0, 2, 4].filter(i => px(f, i)[2] === 255).length, 1, "the third shows what's under it");
  // later the fourth prop's look: an idle engine makes room for it
  tune(t, { busyMs: -1 });
  lane.render(4000);
  await lane.ready;
  assert.ok(lane.props.get("p4").eng, "the fourth prop got one");
  assert.ok(PROP_ENGINES.slots.size <= 2);
  assert.deepEqual(px(lane.render(5100), 6), RED);
});

test("lanes: a group's cue beats \"all\"; the controller's own beats both", async t => {
  const tl = { durationMs: 10000, bpm: null, beatOffsetMs: 0, groups: [{ id: "g_a", name: "G", controllerIds: ["c_a"] }], props: [], cues: [
    cue("q_g", "g_a", 0, 10000, RED), cue("q_all", "all", 5000, 5000, BLUE), cue("q_own", "c_a", 8000, 1000, [0, 255, 0])] };
  const lane = await LaneRenderer.create({ createEngine, leds: 4, timeline: tl, controllerId: "c_a", order: ["c_a"] });
  t.after(() => lane.destroy());
  assert.deepEqual(px(lane.render(1000), 0), RED);
  assert.deepEqual(px(lane.render(6000), 0), RED, "the group's cue, though \"all\"'s started later");
  assert.deepEqual(px(lane.render(8500), 0), [0, 255, 0]);
  const onlyAll = await LaneRenderer.create({ createEngine, leds: 4, timeline: { ...tl, cues: [tl.cues[1]] }, controllerId: "c_a", order: ["c_a"] });
  t.after(() => onlyAll.destroy());
  assert.deepEqual(px(onlyAll.render(6000), 0), BLUE);
});

test("hits on \"accent\": Glowsmith's effects follow them; beat looks don't offer them", () => {
  const tl = { durationMs: 60000, bpm: null, beatOffsetMs: 0, hits: { kick: [], accent: [10000, 20000] } };
  assert.deepEqual(lastEvent(tl, 10010, "accent"), { at: 10000, index: 0 });
  const gs = validateMusicFx({ fx: "hits", src: "accent", col: [RED] });
  const out = renderMusicFx(gs, { t: 10010, tc: 10010, leds: 10, pos: null, member: null, tl, seed: 1 }, new Uint8Array(30));
  assert.ok(Math.max(...out) > 100, "lit just after an accent");
  assert.equal(BEAT_ON.includes("accent"), false);
});

// the controller lanes look their cue up by binary search now (cueAtSorted, as the props do): the same answer as
// the linear cueAt, "the last-starting cue that covers t", on overlapping cues and cues starting at the same time
test("cueAtSorted agrees with cueAt on a random lane: overlaps, equal starts, the edges of every cue", async t => {
  let seed = 11;
  const rnd = n => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
  const byStart = (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1);
  const cues = [];
  for (let i = 0; i < 300; i++) {
    const at = rnd(40) * 500;                              // 80 slots: many cues share a start
    cues.push({ id: `q${String(i).padStart(3, "0")}`, controllerId: "c_a", at, dur: 50 + rnd(12000), state: solid(RED), bri: 255, beat: null, fadeIn: 0, fadeOut: 0 });
  }
  cues.sort(byStart);
  const maxDur = cues.reduce((m, c) => Math.max(m, c.dur), 0);
  const ts = new Set([-1, 0, 1]);
  for (const c of cues) for (const d of [-1, 0, 1]) { ts.add(c.at + d); ts.add(c.at + c.dur + d); }
  for (let i = 0; i < 2000; i++) ts.add(rnd(40000));
  let hits = 0;
  for (const tt of ts) { const a = cueAt(cues, tt), b = cueAtSorted(cues, tt, maxDur); assert.equal(b, a, `at ${tt}`); if (a) hits++; }
  assert.ok(hits > 100 && hits < ts.size, "both covered and dark moments were tried");
  // through the renderer too: its own lane, a group's and "all"'s, with the same precedence
  const lanes = cues.map((c, i) => ({ ...c, controllerId: i % 3 === 0 ? "c_a" : i % 3 === 1 ? "g_a" : "all" }));
  const tl = { durationMs: 60000, bpm: null, beatOffsetMs: 0, groups: [{ id: "g_a", name: "G", controllerIds: ["c_a"] }], props: [], cues: lanes };
  const lane = await LaneRenderer.create({ createEngine, leds: 4, timeline: tl, controllerId: "c_a", order: ["c_a"] });
  t.after(() => lane.destroy());
  const linear = tt => cueAt(lane.own, tt) || cueAt(lane.groupCues, tt) || cueAt(lane.allCues, tt);
  for (const tt of ts) assert.equal(lane.cueAt(tt), linear(tt), `renderer at ${tt}`);
});
