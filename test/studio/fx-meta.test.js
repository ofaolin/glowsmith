// Facts about WLED's effects shared by the Forge and the timeline editor (www/js/fx-meta.js),
// and the color set a timeline cue keeps (server/lib/shows.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import "../../www/js/fx-meta.js";
import { validateTimeline } from "../../server/lib/shows.js";

const M = globalThis.GLOWSMITH_FX;
const PAL = ["Default", "* Random Cycle", "* Color 1", "* Colors 1&2", "* Color Gradient", "* Colors Only", "Party"];
const OCEAN = ["#0030ff", "#00a0ff", "#00ffd0", "#0000a0"];

test("effect groups and color modes, from fxdata", () => {
  assert.equal(M.category("Fire 2012", "!,!;;!;1"), "fire");
  assert.equal(M.category("GEQ", "!,!;!,!;!;2f"), "2d");
  assert.equal(M.category("Gravimeter", "Rate of fall;!,!;!;1v"), "audio");
  assert.equal(M.category("Solid", ""), "static");
  assert.equal(M.colorMode("!,!;!,!,!;!"), "yours");
  assert.equal(M.colorMode("!,Size;;!"), "palette");
  assert.equal(M.colorMode("!,!;;"), "fixed");
  assert.equal(M.slotCount("!;!,!;!"), 2);
  assert.ok(M.CATS.some(([c]) => c === "fav") && M.CATS.some(([c]) => c === "fire"));
});

test("a color set on an effect: its colors in order; a palette effect gets a palette made of them; built-in colors: no", () => {
  // three color slots: the first three colors, and the effect's own colors (not a palette like Party)
  assert.deepEqual(M.applySet({ col: [], pal: 6 }, OCEAN, "!;!,!,!;!", PAL), { col: [[0, 48, 255], [0, 160, 255], [0, 255, 208]], pal: 0 });
  // two slots and a palette, a set of four: all three slots and the palette made of them, so more of the set shows
  assert.deepEqual(M.applySet({ col: [], pal: 6 }, OCEAN, "!;!,!;!", PAL), { col: [[0, 48, 255], [0, 160, 255], [0, 255, 208]], pal: 5 });
  // two slots without a palette: just two
  assert.deepEqual(M.applySet({ col: [] }, OCEAN, "!;!,!;", PAL).col, [[0, 48, 255], [0, 160, 255], [0, 0, 0]]);
  assert.deepEqual(M.applySet({ col: [], pal: 0 }, OCEAN, "!,Size;;!", PAL), { col: [[0, 48, 255], [0, 160, 255], [0, 255, 208]], pal: 5 });
  assert.deepEqual(M.applySet({ pal: 0 }, ["#ff0000"], "!,Size;;!", PAL).pal, 2, "one color: * Color 1");
  assert.equal(M.applySet({}, OCEAN, "!,!;;", PAL), null);
});

test("a cue keeps its color set (checked)", () => {
  const tl = c => ({ durationMs: 10000, cues: [{ id: "q_1", controllerId: "c_a", at: 0, dur: 1000, state: { seg: [{ fx: 0, col: [[0, 48, 255]] }] }, ...c }] });
  assert.deepEqual(validateTimeline(tl({ cset: { name: "Ocean", colors: OCEAN.map(x => x.toUpperCase()) } })).cues[0].cset, { name: "Ocean", colors: OCEAN });
  assert.throws(() => validateTimeline(tl({ cset: { name: "x", colors: ["blue"] } })), /cset/);
  assert.throws(() => validateTimeline(tl({ cset: { name: "x", colors: [] } })), /cset/);
  assert.equal(validateTimeline(tl({})).cues[0].cset, undefined);
});
