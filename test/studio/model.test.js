// Studio v3 layer model (www/js/studio/model.js): targets, compiling to WLED segments, drawing, import.
// Run: node --test test/studio/
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
vm.runInThisContext(fs.readFileSync(path.join(ROOT, "www/js/studio/model.js"), "utf8"), { filename: "model.js" });
const M = globalThis.StudioModel;

const LIGHTS = {
  controllerId: "c_roof",
  layouts: [
    { id: "l_front", name: "Front", runs: [{ id: "r1", name: "Roofline", start: 0, count: 100 }, { id: "r2", name: "Garage", start: 100, count: 50 }],
      sections: [{ id: "s_left", name: "Left gable", color: "#f00", ranges: [[0, 40]] }, { id: "s_ends", name: "Ends", color: "#0f0", ranges: [[0, 10], [90, 100]] }] },
    { id: "l_side", name: "Side", runs: [{ id: "r3", name: "Side run", start: 150, count: 60 }], sections: [] },
  ],
};
const opts = { count: 300, maxseg: 32, lights: LIGHTS, customFrameSegs: null };

test("normLayer migrates v2 layers (start/stop) to targets", () => {
  const whole = M.normLayer({ start: 0, stop: 300, fx: 9, col: [[1, 2, 3]] }, { count: 300 });
  assert.deepEqual(whole.target, []);
  assert.equal(whole.kind, "effect");
  assert.equal(whole.fx, 9);
  assert.deepEqual(whole.col, [[1, 2, 3], [0, 0, 0], [0, 0, 0]]);
  assert.match(whole.id, /^ly_/);
  const part = M.normLayer({ start: 10, stop: 20 }, { count: 300 });
  assert.deepEqual(part.target, [{ k: "leds", ranges: [[10, 20]] }]);
  // unknown strip length: never widened to "all"
  assert.deepEqual(M.normLayer({ start: 0, stop: 150 }, { count: 0 }).target, [{ k: "leds", ranges: [[0, 150]] }]);
  // WLED hex colors, bad parts dropped, v3 kept
  const v3 = M.normLayer({ id: "ly_a", target: [{ k: "sec", layout: "l_front", id: "s_left" }, { k: "bogus" }], col: ["ff0000"], kind: "paint", paint: { 3: "#00FF00", x: "zz" } });
  assert.equal(v3.id, "ly_a");
  assert.deepEqual(v3.target, [{ k: "sec", layout: "l_front", id: "s_left" }]);
  assert.deepEqual(v3.col[0], [255, 0, 0]);
  assert.deepEqual(v3.paint, { 3: "00ff00" });
});

test("resolveTarget: union of sections, runs and LED ranges, clipped; [] = everything", () => {
  const ly = M.normLayer({ target: [{ k: "sec", layout: "l_front", id: "s_ends" }, { k: "run", layout: "l_side", id: "r3" }, { k: "leds", ranges: [[5, 20], [290, 400]] }] });
  assert.deepEqual(M.resolveTarget(ly, LIGHTS, 300), [[0, 20], [90, 100], [150, 210], [290, 300]]);
  assert.deepEqual(M.resolveTarget(M.normLayer({}), LIGHTS, 300), [[0, 300]]);
  const missing = { k: "sec", layout: "l_front", id: "gone" };
  assert.deepEqual(M.resolveTarget(M.normLayer({ target: [missing] }), LIGHTS, 300), []);
  assert.equal(M.partMissing(missing, LIGHTS), true);
  assert.equal(M.partMissing(missing, null), false);   // layouts not loaded yet
});

test("labels and names", () => {
  assert.equal(M.targetLabel({ k: "sec", layout: "l_front", id: "s_left" }, LIGHTS), "Left gable");
  assert.equal(M.targetLabel({ k: "run", layout: "l_front", id: "r2" }, LIGHTS), "Garage");
  assert.equal(M.targetLabel({ k: "leds", ranges: [[0, 50]] }, LIGHTS), "LEDs 0–49");
  assert.equal(M.targetLabel({ k: "leds", ranges: [[7, 8]] }, LIGHTS), "LED 7");
  assert.equal(M.targetLabel({ k: "leds", ranges: [[1, 2], [4, 5], [7, 8], [9, 11]] }, LIGHTS), "5 LEDs");
  assert.equal(M.targetLabel({ k: "sec", layout: "l_front", id: "nope" }, LIGHTS), "Missing section");
  const ly = M.normLayer({ target: [{ k: "sec", layout: "l_front", id: "s_left" }, { k: "leds", ranges: [[120, 141]] }] });
  assert.equal(M.targetSummary(ly, LIGHTS), "Left gable + LEDs 120–140");
  assert.equal(M.targetSummary(M.normLayer({}), LIGHTS), "All lights");
  assert.equal(M.layerName(M.normLayer({ target: [{ k: "sec", layout: "l_front", id: "s_left" }] }), 0, LIGHTS), "Left gable");
  assert.equal(M.layerName(M.normLayer({ n: "Mine" }), 0, LIGHTS), "Mine");
  assert.equal(M.layerName(M.normLayer({}), 2, LIGHTS), "Layer 3");
});

test("compile: effect layers make one segment per range with the look and spacing", () => {
  const ly = M.normLayer({ n: "Ends", fx: 28, sx: 200, grp: 2, spc: 1, col: [[255, 0, 0]], target: [{ k: "sec", layout: "l_front", id: "s_ends" }] });
  const c = M.compileBuild([ly], opts);
  assert.equal(c.total, 2);
  assert.deepEqual(c.segs.map(s => [s.start, s.stop, s.grp, s.spc, s.fx, s.sx, s.n]), [[0, 10, 2, 1, 28, 200, "Ends"], [90, 100, 2, 1, 28, 200, "Ends"]]);
  assert.deepEqual(c.owners, [ly.id, ly.id]);
  assert.equal(c.over, false);
  const w = M.wledSeg(c.segs[0]);
  assert.equal(w._layer, undefined); assert.equal(w.frz, false);
});

test("compile: hidden layers make no segments; over the limit is flagged", () => {
  const many = Array.from({ length: 40 }, (_, i) => M.normLayer({ target: [{ k: "leds", ranges: [[i, i + 1]] }] }));
  const c = M.compileBuild(many, opts);
  assert.equal(c.total, 40); assert.equal(c.over, true);
  many.forEach(l => (l.on = false));
  assert.equal(M.compileBuild(many, opts).total, 0);
});

test("compile: pattern layers shift the start per color run (v1 pattern builder)", () => {
  const ly = M.normLayer({ kind: "pattern", fx: 0, target: [{ k: "leds", ranges: [[10, 40]] }], pattern: { colors: ["#ff0000", "#00ff00"], cells: [0, 0, 1, -1] } });
  const c = M.compileBuild([ly], opts);
  assert.deepEqual(c.segs.map(s => [s.start, s.stop, s.grp, s.spc, s.col[0]]), [[10, 40, 2, 2, [255, 0, 0]], [12, 40, 1, 3, [0, 255, 0]]]);
  // the colors land where the repeat says
  const cols = M.renderLayers([ly], { ...opts, t: null });
  assert.deepEqual(cols.slice(10, 18), [[255, 0, 0], [255, 0, 0], [0, 255, 0], null, [255, 0, 0], [255, 0, 0], [0, 255, 0], null]);
  assert.equal(cols[9], null);
  // the layer's own other colors (from its Effect tab) don't leak into the pattern's segments
  const ly2 = M.normLayer({ ...ly, col: [[1, 2, 3], [255, 128, 0], [255, 255, 0]] });
  assert.deepEqual(M.compileBuild([ly2], opts).segs.map(s => s.col.slice(1)), [[[0, 0, 0], [0, 0, 0]], [[0, 0, 0], [0, 0, 0]]]);
});

test("compile: paint layers use WLED per-LED colors, merging runs over uncovered gaps", () => {
  const paint = M.normLayer({ kind: "paint", paint: { 5: "ff0000", 6: "ff0000", 9: "00ff00", 30: "0000ff" } });
  let c = M.compileBuild([paint], opts);
  assert.equal(c.total, 1);
  assert.deepEqual([c.segs[0].start, c.segs[0].stop, c.segs[0].fx], [5, 31, 0]);
  assert.deepEqual(c.segs[0].i, [0, 2, "FF0000", 2, 4, "000000", 4, "00FF00", 5, 25, "000000", 25, "0000FF"]);
  assert.equal(M.wledSeg(c.segs[0]).frz, undefined);
  // something below shows through 10..29: the 30 bulb gets its own segment
  const below = M.normLayer({ fx: 2, target: [{ k: "leds", ranges: [[20, 25]] }], col: [[9, 9, 9]] });
  c = M.compileBuild([below, paint], opts);
  assert.deepEqual(c.segs.slice(1).map(s => [s.start, s.stop]), [[5, 10], [30, 31]]);
  const cols = M.renderLayers([below, paint], { ...opts, t: null });
  assert.deepEqual(cols[5], [255, 0, 0]); assert.deepEqual(cols[9], [0, 255, 0]); assert.deepEqual(cols[7], [0, 0, 0]);
  assert.deepEqual(cols[22], [9, 9, 9]); assert.deepEqual(cols[30], [0, 0, 255]); assert.equal(cols[31], null);
  // paint outside the layer's target doesn't count
  const limited = M.normLayer({ kind: "paint", paint: { 5: "ff0000", 50: "00ff00" }, target: [{ k: "leds", ranges: [[0, 10]] }] });
  assert.deepEqual(M.compileBuild([limited], opts).segs.map(s => [s.start, s.stop]), [[5, 6]]);
});

test("render: top-most layer wins, brightness scales still colors, animation goes through the sim", () => {
  const base = M.normLayer({ col: [[100, 100, 100]] });
  const top = M.normLayer({ col: [[200, 0, 0]], bri: 128, target: [{ k: "leds", ranges: [[10, 20]] }] });
  const cols = M.renderLayers([base, top], { ...opts, t: null });
  assert.deepEqual(cols[0], [100, 100, 100]); assert.deepEqual(cols[15], [100, 0, 0]);
  const comp = M.compileBuild([base, top], opts);
  assert.equal(M.ownerAtIn(comp, 15), top.id); assert.equal(M.ownerAtIn(comp, 50), base.id); assert.equal(M.ownerAtIn(comp, 999), null);
  let seen = null;
  const sim = { render(layers, count, t) { seen = { n: layers.length, t }; return Array.from({ length: count }, (_, p) => [p, 0, 0]); } };
  const anim = M.renderLayers([base, top], { ...opts, t: 1.5, sim });
  assert.deepEqual(seen, { n: 2, t: 1.5 }); assert.deepEqual(anim[15], [15, 0, 0]);
});

test("custom layers: frame-0 segments and customColorAt for the preview", () => {
  const ly = M.normLayer({ kind: "custom", custom: { effectId: "e_1" }, target: [{ k: "leds", ranges: [[0, 4]] }, { k: "leds", ranges: [[10, 12]] }] });
  const c = M.compileBuild([ly], { ...opts, customFrameSegs: (l, rs, f) => rs.map(([a, b]) => ({ start: a, stop: b, fx: 0, col: [[1, 1, 1], [0, 0, 0], [0, 0, 0]] })) });
  assert.equal(c.total, 2);
  const cols = M.renderLayers([ly], { ...opts, t: null, compiled: c, customColorAt: (l, pos) => [pos, 0, 0] });
  assert.deepEqual([cols[0], cols[3], cols[10], cols[11]], [[0, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0]]);
});

test("layersFromSegs links segments to sections and runs", () => {
  const segs = [
    { id: 0, start: 0, stop: 300, fx: 0, col: [[1, 1, 1]] },
    { id: 1, start: 0, stop: 40, fx: 9, col: [[2, 2, 2]] },
    { id: 2, start: 100, stop: 150, fx: 0, col: [[3, 3, 3]] },
    { id: 3, start: 0, stop: 10, fx: 1, col: [[4, 4, 4]] },
    { id: 4, start: 90, stop: 100, fx: 1, col: [[4, 4, 4]] },
    { id: 5, start: 220, stop: 230, fx: 1, col: [[5, 5, 5]], n: "Odd" },
    { id: 6, start: 5, stop: 5 },
  ];
  const ls = M.layersFromSegs(segs, { lights: LIGHTS, count: 300 });
  assert.deepEqual(ls.map(l => l.target), [
    [], [{ k: "sec", layout: "l_front", id: "s_left" }], [{ k: "run", layout: "l_front", id: "r2" }],
    [{ k: "sec", layout: "l_front", id: "s_ends" }], [{ k: "leds", ranges: [[220, 230]] }],
  ]);
  assert.equal(ls[4].n, "Odd");
  assert.equal(new Set(ls.map(l => l.id)).size, ls.length);
  // without layouts: plain ranges
  assert.deepEqual(M.layersFromSegs(segs.slice(1, 2), { lights: null, count: 300 })[0].target, [{ k: "leds", ranges: [[0, 40]] }]);
});

test("range helpers", () => {
  assert.deepEqual(M.mergeRanges([[5, 10], [0, 3], [3, 4], [9, 12]]), [[0, 4], [5, 12]]);
  assert.deepEqual(M.ledsToRanges([3, 1, 2, 7, 2]), [[1, 4], [7, 8]]);
  assert.deepEqual(M.subtractRanges([[0, 10], [20, 30]], [[5, 22]]), [[0, 5], [22, 30]]);
  assert.deepEqual(M.encodePaintI(["aa0000", "aa0000", "00bb00"]), [0, 2, "AA0000", 2, "00BB00"]);
});

test("color sets: normLayer keeps a layer's set; csetSlots fills an effect's color slots", () => {
  const l = M.normLayer({ cset: { name: "Christmas", colors: ["#FF0000", "00ff00", "bad", "#ffffff"] } });
  assert.deepEqual(l.cset, { name: "Christmas", colors: ["#ff0000", "#00ff00", "#ffffff"] });
  assert.equal(M.normLayer({ cset: { colors: [] } }).cset, null);
  assert.equal(M.normLayer({}).cset, null);
  const prev = [[1, 1, 1], [2, 2, 2], [3, 3, 3]];
  assert.deepEqual(M.csetSlots(["#ff0000", "#00ff00", "#0000ff"], 2, prev), [[255, 0, 0], [0, 255, 0], [3, 3, 3]]);
  assert.deepEqual(M.csetSlots(["#ff0000"], 3, prev), [[255, 0, 0], [0, 0, 0], [0, 0, 0]]);
  assert.deepEqual(M.csetSlots([], 3, prev), prev);
  // at: where this layer starts in the set (wrapping)
  assert.deepEqual(M.csetSlots(["#ff0000", "#00ff00", "#0000ff", "#ffffff"], 3, prev, 2), [[0, 0, 255], [255, 255, 255], [255, 0, 0]]);
  assert.deepEqual(M.normLayer({ cset: { name: "R", colors: ["#ff0000", "#00ff00"], at: 1 } }).cset, { name: "R", colors: ["#ff0000", "#00ff00"], at: 1 });
  assert.equal(M.normLayer({ cset: { name: "R", colors: ["#ff0000", "#00ff00"], at: 5 } }).cset.at, undefined);
});
