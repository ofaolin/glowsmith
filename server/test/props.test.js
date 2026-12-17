// Props in timeline shows: tl.props (runs and sections of your layouts) checked by the server, cues on a
// prop's lane, groups of props, and the player lighting just a prop's LEDs on a controller.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startApp, api, request, delay } from "./helpers.js";
import { startEmulator } from "../../emu/wled-emu.js";
import { effectState } from "../../www/js/show-timeline.js";
import { showProps } from "../../www/js/show-props.js";
import { validateTimeline } from "../lib/shows.js";

const solid = rgb => effectState({ fx: 0, col: [rgb, [0, 0, 0], [0, 0, 0]] });
const cue = (id, lane, at, dur, rgb, extra = {}) => ({ id, controllerId: lane, at, dur, state: solid(rgb), bri: 255, beat: null, fadeIn: 0, fadeOut: 0, ...extra });
const PROPS = [
  { id: "p_peak", name: " High Peak ", controllerId: "c_roof", ranges: [[0, 36]], kind: "run", parent: null, layoutId: "l_5f2899" },
  { id: "p_center", name: "High Peak Center", controllerId: "c_roof", ranges: [[15, 21]], kind: "section", parent: "p_peak", layoutId: "l_5f2899" },
  { id: "p_rail", name: "Railing", controllerId: "c_bmhb", ranges: [[0, 20], [40, 60]], kind: "section", parent: null }];

test("validation: props, cues on a prop's lane, groups of props", () => {
  const base = { durationMs: 10000, bpm: 120, beatOffsetMs: 0, props: PROPS };
  const ok = validateTimeline({ ...base, groups: [{ id: "g_p", name: "Peak and rail", controllerIds: ["p_rail", "p_peak", "c_roof"] }],
    cues: [cue("q_1", "p_center", 0, 1000, [255, 0, 0]), cue("q_2", "g_p", 0, 1000, [0, 255, 0]), cue("q_3", "c_roof", 0, 1000, [0, 0, 255])] });
  assert.equal(ok.props[0].name, "High Peak", "names trimmed");
  assert.deepEqual(ok.props[2], { id: "p_rail", name: "Railing", controllerId: "c_bmhb", ranges: [[0, 20], [40, 60]], kind: "section", parent: null });
  assert.equal(ok.props[1].layoutId, "l_5f2899");
  assert.deepEqual(ok.groups[0].controllerIds, ["p_rail", "p_peak", "c_roof"], "the group's own order");
  assert.deepEqual(validateTimeline({ durationMs: 5000, cues: [] }).props, [], "none: an empty list");
  // what showProps makes passes as it is
  const made = showProps({ layouts: [{ id: "l_x", runs: [{ id: "r_1", name: "Roof", controllerId: "c_a", start: 0, count: 30 }], sections: [{ id: "s_1", name: "Middle", controllerId: "c_a", ranges: [[10, 20]] }] }], outputs: [{ controllerId: "c_a", leds: 30 }] });
  assert.deepEqual(validateTimeline({ durationMs: 5000, props: made, cues: [] }).props, made);

  const no = (tl, re) => assert.throws(() => validateTimeline({ ...base, cues: [], ...tl }), re);
  const prop = (k, v) => ({ props: [{ ...PROPS[0], [k]: v }] });
  no({ cues: [cue("q_1", "p_nope", 0, 500, [1, 2, 3])] }, /no prop p_nope/);
  no({ groups: [{ id: "g_a", name: "A", controllerIds: ["p_nope"] }] }, /no prop p_nope/);
  no(prop("id", "P_Peak"), /p_abc123/);
  no({ props: [PROPS[0], PROPS[0]] }, /once/);
  no(prop("name", " "), /name is required/);
  no(prop("controllerId", "g_x"), /controller id/);
  no(prop("controllerId", 7), /controller id/);
  no(prop("ranges", []), /ranges/);
  no(prop("ranges", [[5, 5]]), /ranges\[0\]/);
  no(prop("ranges", [[0, 10], [8, 12]]), /not overlapping/);
  no(prop("ranges", [[10, 20], [0, 5]]), /rising/);
  no(prop("ranges", [[0, 20001]]), /0-20000/);
  no(prop("ranges", [[0.5, 3]]), /ranges\[0\]/);
  no(prop("kind", "tree"), /kind/);
  no(prop("parent", "p_peak"), /parent/);
  no({ props: [PROPS[0], { ...PROPS[1], parent: "p_gone" }] }, /parent/);
  no({ props: Array.from({ length: 201 }, (_, i) => ({ ...PROPS[0], id: `p_${i}` })) }, /up to 200/);
  no({ props: { a: 1 } }, /props/);
  const long = validateTimeline({ ...base, ...prop("name", "x".repeat(80)), cues: [] });
  assert.equal(long.props[0].name.length, 60);
});

async function until(fn, ms = 4000, what = "condition") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}
const px = (emu, i = 0) => emu.rt ? [...emu.rt.pixels.subarray(i * 3, i * 3 + 3)] : null;

test("the player lights a prop's LEDs over its controller's cue; edits while playing", async t => {
  const a = await startEmulator({ name: "Roof", leds: 30 });
  const s = await startApp();
  t.after(async () => { await s.close(); await a.close(); });
  const ca = (await api(s.base, "/api/controllers", "POST", { name: "Roof", host: `127.0.0.1:${a.port}`, ddpPort: a.ddpPort })).json();
  await s.app.controllers.poll(ca.id);
  // a layout: two runs on the controller and a section inside the first; the show takes its props from it
  const layout = { id: "l_roof", runs: [{ id: "r_l", name: "Left", controllerId: ca.id, start: 0, count: 15 }, { id: "r_r", name: "Right", controllerId: ca.id, start: 15, count: 15 }],
    sections: [{ id: "s_m", name: "Middle", controllerId: ca.id, ranges: [[5, 10]] }] };
  const props = showProps({ layouts: [layout], outputs: [{ controllerId: ca.id, leds: 30 }] });
  const [left, mid, right] = props;
  assert.deepEqual([left.name, mid.name, right.name, mid.parent], ["Left", "Middle", "Right", left.id]);

  let r = await api(s.base, "/api/shows", "POST", { name: "Props", kind: "timeline", outputs: [{ controllerId: ca.id, channel: 1, leds: 30 }] });
  assert.equal(r.status, 201, r.text());
  const show = r.json();
  const tl = { durationMs: 20000, bpm: 120, beatOffsetMs: 0, props, cues: [cue("q_own", ca.id, 0, 20000, [0, 0, 255]), cue("q_mid", mid.id, 0, 20000, [255, 0, 0])] };
  const put = (body, tag) => request(s.base, `/api/shows/${show.id}/timeline`, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json", "if-match": `"${tag}"` } });
  r = await put(tl, show.updatedAt);
  assert.equal(r.status, 200, r.text());
  let saved = r.json();
  assert.equal(saved.timeline.props.length, 3);
  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  assert.equal(r.status, 200, r.text());
  await until(() => px(a, 5)?.[0] === 255 && px(a, 0)?.[2] === 255, 4000, "the section red over the controller's blue");
  assert.deepEqual([4, 5, 9, 10, 29].map(i => px(a, i)), [[0, 0, 255], [255, 0, 0], [255, 0, 0], [0, 0, 255], [0, 0, 255]]);

  // while it plays: the right-hand run gets a green cue (an engine is made for it)
  tl.cues.push(cue("q_right", right.id, 0, 20000, [0, 255, 0]));
  r = await put(tl, saved.updatedAt);
  assert.equal(r.status, 200, r.text());
  saved = r.json();
  await until(() => px(a, 15)?.[1] === 255, 3000, "the right-hand run turns green");
  assert.deepEqual([px(a, 14), px(a, 29)], [[0, 0, 255], [0, 255, 0]]);
  await api(s.base, "/api/player/stop", "POST", {});
  await until(() => !a.rt, 3000, "back to its own effect");
});
