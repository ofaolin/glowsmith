// Timeline shows, the powerful parts: group lanes ("all" and named groups),
// more beat looks (chase, strobe, step), following the music (tl.energy),
// keyframes in a cue, song sections, and auto-build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../../www/engine/wled-engine.js";
import { LaneRenderer, effectState, cueLevels, keyValue, energyAt, laneMembers, groupsOf, lastEvent, pitchAt, hueColor, ALL_LANE } from "../../www/js/show-timeline.js";
import { energyCurve, findSections, findHits, findDownbeat, findTempo, findOnsets, findPitch, stemLevel, loudDb } from "../../www/js/beats.js";
import { autoBuild, suggestParts, STYLES } from "../../www/js/show-autobuild.js";
import { validateTimeline } from "../lib/shows.js";

const solid = rgb => effectState({ fx: 0, col: [rgb, [0, 0, 0], [0, 0, 0]] });
const cue = (id, lane, at, dur, rgb, extra = {}) => ({ id, controllerId: lane, at, dur, state: solid(rgb), bri: 255, beat: null, fadeIn: 0, fadeOut: 0, ...extra });
const b64 = bytes => Buffer.from(Uint8Array.from(bytes)).toString("base64");
const ORDER = ["c_a", "c_b", "c_c"];
const lanes = async tl => Promise.all(ORDER.map(id => LaneRenderer.create({ createEngine, leds: 4, timeline: tl, controllerId: id, order: ORDER })));

test("validation: groups, sections, energy, react and keys", () => {
  const base = { durationMs: 10000, bpm: 120, beatOffsetMs: 0 };
  const ok = validateTimeline({ ...base, groups: [{ id: "g_f", name: " Front ", controllerIds: ["c_a", "c_a", "c_b"] }],
    sections: [{ id: "s_2", at: 4000, name: "Chorus" }, { id: "s_1", at: 0, name: "Intro" }], energy: { stepMs: 50, level: b64([0, 128, 255]), bass: b64([1, 2, 3]) },
    cues: [cue("q_1", "g_f", 0, 2000, [255, 0, 0], { beat: "chase", react: { to: "bass", bri: 40 }, keys: { sx: [[1000, 20], [0, 200]], col: [[0, [0, 0, 255]]] } }), cue("q_2", "all", 0, 1000, [0, 255, 0], { beat: "step" })] });
  assert.deepEqual(ok.groups, [{ id: "g_f", name: "Front", controllerIds: ["c_a", "c_b"] }]);
  assert.deepEqual(ok.sections.map(s => s.name), ["Intro", "Chorus"], "sections are kept in time order");
  assert.deepEqual(ok.cues[0].keys.sx, [[0, 200], [1000, 20]], "keys are sorted");
  assert.deepEqual(ok.cues[0].react, { to: "bass", bri: 40, sx: 0, ix: 0 });
  assert.equal(validateTimeline({ ...base, cues: [cue("q_1", "c_a", 0, 500, [1, 2, 3], { react: { to: "level" } })] }).cues[0].react, undefined, "a react with no amounts is dropped");
  const no = (tl, re) => assert.throws(() => validateTimeline({ ...base, cues: [], ...tl }), re);
  no({ cues: [cue("q_1", "g_nope", 0, 500, [1, 2, 3])] }, /no group g_nope/);
  no({ groups: [{ id: "g_a", name: "", controllerIds: ["c_a"] }] }, /name is required/);
  no({ groups: [{ id: "x", name: "A", controllerIds: ["c_a"] }] }, /g_abc123/);
  no({ sections: [{ id: "s_a", at: 99999, name: "Late" }] }, /inside the show/);
  no({ energy: { stepMs: 50, level: "not base64!", bass: "" } }, /base64/);
  // a show shorter than its song: the song's loudness and hits run past its end, and that's fine
  const long = b64(new Array(6000).fill(100));   // 5 minutes of 50 ms steps on a 10 s show
  const v2 = validateTimeline({ ...base, cues: [], energy: { stepMs: 50, level: long, bass: long, high: long }, hits: { kick: [1000, 290000], snare: [], hat: [], accent: [] }, stems: { stepMs: 50, level: { vocals: long } } });
  assert.equal(v2.hits.kick.at(-1), 290000);
  no({ cues: [cue("q_1", "c_a", 0, 500, [1, 2, 3], { keys: { fx: [[0, 1]] } })] }, /only bri, sx, ix and col/);
  no({ cues: [cue("q_1", "c_a", 0, 500, [1, 2, 3], { keys: { bri: [[900, 10]] } })] }, /ms into the cue/);
  no({ cues: [cue("q_1", "c_a", 0, 500, [1, 2, 3], { react: { to: "mids", bri: 10 } })] }, /react.to/);
  no({ cues: [cue("q_1", "c_a", 0, 500, [1, 2, 3], { beat: "wobble" })] }, /beat/);
});

test("lanes: a group cue plays on its controllers; a controller's own cue wins", async () => {
  const tl = { durationMs: 4000, bpm: null, beatOffsetMs: 0, groups: [{ id: "g_ab", name: "AB", controllerIds: ["c_b", "c_a"] }],
    cues: [cue("q_all", ALL_LANE, 0, 4000, [0, 0, 255]), cue("q_ab", "g_ab", 1000, 1000, [0, 255, 0]), cue("q_own", "c_a", 1500, 500, [255, 0, 0])] };
  assert.deepEqual(laneMembers(tl, "g_ab", ORDER), ["c_a", "c_b"], "members in the show's order");
  assert.deepEqual(groupsOf(tl, "c_c"), [ALL_LANE]);
  const [a, b, c] = await lanes(tl);
  const px = (l, t) => [...l.render(t, t).subarray(0, 3)];
  assert.deepEqual([px(a, 500), px(b, 500), px(c, 500)], [[0, 0, 255], [0, 0, 255], [0, 0, 255]], "all: every controller");
  assert.deepEqual([px(a, 1200), px(b, 1200), px(c, 1200)], [[0, 255, 0], [0, 255, 0], [0, 0, 255]], "the group's later cue over all");
  assert.deepEqual([px(a, 1700), px(b, 1700)], [[255, 0, 0], [0, 255, 0]], "the controller's own cue wins");
  for (const l of [a, b, c]) l.destroy();
});

test("beat looks: chase runs across a group lane, strobe, step rotates colors", async () => {
  const tl = { durationMs: 8000, bpm: 120, beatOffsetMs: 0, groups: [], cues: [cue("q_c", ALL_LANE, 0, 8000, [255, 255, 255], { beat: "chase" })] };
  const ls = await lanes(tl);
  // beat k (500 ms each) lights controller k % 3
  for (let k = 0; k < 6; k++) {
    const t = k * 500 + 100;
    const lit = ls.map(l => l.render(t, t)[0] > 100);
    assert.deepEqual(lit, ORDER.map((_, i) => i === k % 3), `beat ${k}`);
  }
  for (const l of ls) l.destroy();
  const strobe = cueLevels(tl, cue("q_s", "c_a", 0, 8000, [1, 1, 1], { beat: "strobe" }), 520).k, off = cueLevels(tl, cue("q_s", "c_a", 0, 8000, [1, 1, 1], { beat: "strobe" }), 800).k;
  assert.ok(strobe > 0.99 && off === 0, "strobe: on just after the beat, off between");
  const tl2 = { durationMs: 4000, bpm: 120, beatOffsetMs: 0, cues: [{ ...cue("q_st", "c_a", 0, 4000, [255, 0, 0]), state: effectState({ fx: 0, col: [[255, 0, 0], [0, 255, 0], [0, 0, 0]] }), beat: "step" }] };
  const [l2] = await lanes(tl2);
  const p0 = [...l2.render(100, 100).subarray(0, 3)], p1 = [...l2.render(600, 600).subarray(0, 3)], p2 = [...l2.render(1100, 1100).subarray(0, 3)];
  assert.deepEqual([p0, p1, p2], [[255, 0, 0], [0, 255, 0], [255, 0, 0]], "step: Color 1 and 2 take turns per beat");
  l2.destroy();
});

test("keyframes and following the music", async () => {
  assert.equal(keyValue([[0, 0], [1000, 100]], 250), 25);
  assert.equal(keyValue([[200, 50], [400, 150]], 0), 50, "held before the first key");
  assert.equal(keyValue([[200, 50], [400, 150]], 900), 150, "and after the last");
  assert.deepEqual(keyValue([[0, [0, 0, 0]], [1000, [200, 100, 0]]], 500), [100, 50, 0]);
  const energy = { stepMs: 100, level: b64([0, 0, 255, 255, 51]), bass: b64([255, 255, 0, 0, 0]) };
  const tl = { durationMs: 2000, bpm: null, beatOffsetMs: 0, energy, cues: [] };
  assert.equal(energyAt(tl, 50, "level"), 0);
  assert.equal(energyAt(tl, 250, "level"), 1);
  assert.equal(energyAt(tl, 50, "bass"), 1);
  assert.equal(energyAt({ durationMs: 1 }, 50), 0, "no energy data: 0");
  const c = cue("q_r", "c_a", 0, 2000, [255, 255, 255], { react: { to: "level", bri: 100, sx: 50 } });
  assert.equal(cueLevels(tl, c, 50).k, 0, "silent: dark at 100%");
  assert.equal(cueLevels(tl, c, 250).k, 1, "loud: full");
  assert.equal(cueLevels(tl, c, 250).sx, Math.round(128 * 0.5 + 255 * 0.5), "speed moves halfway to the loudness");
  // keyframed brightness and Color 1 in the rendered frames
  const tl2 = { durationMs: 2000, bpm: null, beatOffsetMs: 0, cues: [cue("q_k", "c_a", 0, 2000, [255, 0, 0], { keys: { bri: [[0, 0], [1000, 255]], col: [[0, [255, 0, 0]], [1000, [0, 0, 255]]] } })] };
  const [l] = await lanes(tl2);
  const start = [...l.render(0, 0).subarray(0, 3)], mid = [...l.render(500, 500).subarray(0, 3)], end = [...l.render(1500, 1500).subarray(0, 3)];
  assert.deepEqual(start, [0, 0, 0]);
  assert.ok(Math.abs(mid[0] - 64) <= 2 && Math.abs(mid[2] - 64) <= 2, `half bright, half way to blue: ${mid}`);
  assert.deepEqual(end, [0, 0, 255]);
  l.destroy();
});

// a synthetic song: quiet 16 s, loud 16 s, quiet 16 s (120 BPM: 8 s = 4 bars)
function song(rate = 8000) {
  const secs = [[16, 0.05], [16, 0.8], [16, 0.08]];
  const x = new Float32Array(secs.reduce((n, [s]) => n + s * rate, 0));
  let i = 0;
  for (const [s, a] of secs) for (let j = 0; j < s * rate; j++, i++) x[i] = a * Math.sin(2 * Math.PI * 110 * i / rate) * (((i / rate) % 0.5) < 0.1 ? 1 : 0.6);
  return { x, rate };
}

test("loudness curve and sections", () => {
  const { x, rate } = song();
  const e = energyCurve(x, rate, 50);
  assert.equal(e.level.length, Math.floor(48000 / 50));
  const avg = (a, b) => { let s = 0; for (let i = a / 50; i < b / 50; i++) s += e.level[i]; return s / ((b - a) / 50); };
  assert.ok(avg(2000, 14000) < 60 && avg(18000, 30000) > 200 && avg(34000, 46000) < 80, "quiet, loud, quiet");
  const secs = findSections(e.level, 50, { bpm: 120, offsetMs: 0, durationMs: 48000 });
  assert.deepEqual(secs.map(s => s.at), [0, 16000, 32000]);
  assert.deepEqual(secs.map(s => s.name), ["Intro", "Chorus", "Outro"]);
});

test("auto-build: a valid show that covers the song, by section", async () => {
  const eng = await createEngine({ ledCount: 1 });
  const { x, rate } = song();
  const e = energyCurve(x, rate, 50);
  const tl = { durationMs: 48000, bpm: 120, beatOffsetMs: 0, groups: [], sections: [{ id: "s_1", at: 0, name: "Intro" }, { id: "s_2", at: 16000, name: "Chorus" }, { id: "s_3", at: 32000, name: "Outro" }],
    energy: { stepMs: 50, level: b64(e.level), bass: b64(e.bass) }, cues: [] };
  for (const style of Object.keys(STYLES)) {
    const r = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style, feel: "relaxed", seed: 3 });
    const v = validateTimeline({ ...tl, cues: r.cues });
    assert.equal(v.cues.length, r.cues.length, style);
    assert.deepEqual(r.sections.map(s => s.tier), ["low", "high", "low"], style);
    // every controller has something at every moment
    for (const t of [500, 8000, 17000, 30000, 40000, 47000]) for (const id of ORDER) assert.ok(r.cues.some(c => (c.controllerId === id || c.controllerId === ALL_LANE) && c.at <= t && t < c.at + c.dur), `${style}: ${id} at ${t}`);
    // the song fades in and out
    assert.ok(r.cues.some(c => c.at === 0 && c.fadeIn > 0) && r.cues.some(c => c.fadeOut > 0), `${style}: fades`);
    assert.ok(r.cues.filter(c => c.at >= 16000 && c.at < 32000).every(c => c.react?.to === "bass"), `${style}: the chorus follows the bass`);
  }
  if (Object.keys(STYLES).includes("chase")) {
    const r = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "chase", seed: 1 });
    assert.ok(r.cues.some(c => c.controllerId === ALL_LANE && c.beat === "chase"), "chase: runs across the controllers");
  }
  const a = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "classic", seed: 5 });
  const b = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "classic", seed: 5 });
  const c = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "classic", seed: 6 });
  assert.deepEqual(a.cues.map(x => x.state), b.cues.map(x => x.state), "the same seed: the same draft");
  assert.notDeepEqual(a.cues.map(x => x.state), c.cues.map(x => x.state), "another seed: another draft");
  // only a part of the song (e.g. one section)
  const part = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "classic", seed: 1, from: 16000, to: 32000 });
  assert.ok(part.cues.every(c => c.at >= 16000 && c.at + c.dur <= 32000));
  eng.destroy();
});

// a drum loop: 120 BPM from 0.3 s, bars start on beat 1 (an upbeat first); kick on 1 and 3, snare on 2 and 4,
// hi-hats on the eighths; louder from 8 s, with a crash there
function drumLoop(sec = 16, SR = 22050) {
  const x = new Float32Array(SR * sec);
  let r = 7; const rnd = () => ((r = (r * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
  const add = (t0, fn, len) => { const s0 = Math.round(t0 * SR); for (let i = 0; i < len * SR && s0 + i < x.length; i++) x[s0 + i] += fn(i / SR); };
  for (let k = 0; 0.3 + k * 0.5 < sec; k++) {
    const t = 0.3 + k * 0.5, amp = t >= 8 ? 1 : 0.5, pos = (k - 1 + 4) % 4;
    if (pos % 2 === 0) add(t, u => amp * 0.9 * Math.sin(2 * Math.PI * (60 - 30 * u) * u) * Math.exp(-u / 0.08), 0.3);
    else add(t, u => amp * 0.5 * rnd() * 2 * Math.exp(-u / 0.06) + amp * 0.3 * Math.sin(2 * Math.PI * 200 * u) * Math.exp(-u / 0.05), 0.2);
    for (const h of [0, 0.25]) add(t + h, u => amp * 0.25 * rnd() * 2 * Math.exp(-u / 0.015) * Math.sin(2 * Math.PI * 8000 * u), 0.05);
  }
  add(8.3, u => 0.8 * rnd() * 2 * Math.exp(-u / 0.5), 1.5);
  return { x, SR, sec };
}

test("hits: kick, snare and hi-hats on the beat grid; the accent; the downbeat", () => {
  const { x, SR, sec } = drumLoop();
  const tp = findTempo(x, SR);
  assert.equal(Math.round(tp.bpm), 120);
  const h = findHits(x, SR, { bpm: 120, offsetMs: 300 });
  const beats = []; for (let k = 0; 0.3 + k * 0.5 < sec; k++) beats.push({ t: 300 + k * 500, pos: (k - 1 + 4) % 4 });
  const near = (arr, t) => arr.some(v => Math.abs(v - t) <= 40);
  const kicks = beats.filter(b => b.pos % 2 === 0), snares = beats.filter(b => b.pos % 2 === 1);
  assert.equal(kicks.filter(b => near(h.kick, b.t)).length, kicks.length, "every kick");
  assert.equal(snares.filter(b => near(h.snare, b.t)).length, snares.length, "every snare");
  assert.ok(!snares.some(b => near(h.kick, b.t)) && !kicks.some(b => near(h.snare, b.t)), "kick and snare not mixed up");
  const eighths = beats.flatMap(b => [b.t, b.t + 250]);
  assert.ok(eighths.filter(t => near(h.hat, t)).length >= eighths.length * 0.9, "the hi-hats");
  assert.deepEqual(h.accent.map(t => Math.round(t / 100)), [83], "the crash where it gets louder");
  assert.equal(findDownbeat(h.kick, 120, 300), 1, "the bar starts on the beat after the upbeat");
  // without a grid: hits picked freely
  const free = findHits(x, SR);
  assert.ok(kicks.filter(b => near(free.kick, b.t)).length >= kicks.length - 1);
});

test("beat looks on the drums, half beats and bars; following the treble", () => {
  const tl = { durationMs: 8000, bpm: 120, beatOffsetMs: 0, downbeat: 1, hits: { kick: [0, 1000, 2000], snare: [500, 1500], hat: [], accent: [] }, cues: [],
    energy: { stepMs: 100, level: b64([0, 0]), bass: b64([0, 0]), high: b64([255, 0]) } };
  assert.deepEqual(lastEvent(tl, 1200, "kick"), { at: 1000, index: 1 });
  assert.equal(lastEvent(tl, 400, "snare"), null);
  assert.deepEqual(lastEvent(tl, 1300, "half"), { at: 1250, index: 5 });
  assert.deepEqual(lastEvent(tl, 2600, "bar"), { at: 2500, index: 1 }, "bars from the downbeat (beat 1 = 500 ms)");
  assert.equal(lastEvent(tl, 300, "bar"), null);
  const flash = (on, t) => cueLevels(tl, cue("q_f", "c_a", 0, 8000, [1, 1, 1], { beat: "flash", beatOn: on }), t).flash;
  assert.ok(flash("kick", 1010) > 0.8 && flash("kick", 1400) < 0.02, "flashes on the kick");
  assert.ok(flash("snare", 1510) > 0.8 && flash("snare", 1100) < 0.02, "and on the snare, not the kick");
  assert.equal(energyAt(tl, 0, "treble"), 1);
  assert.equal(cueLevels(tl, cue("q_t", "c_a", 0, 8000, [1, 1, 1], { react: { to: "treble", bri: 100 } }), 150).k, 0, "quiet treble: dark");
});

test("auto-build, synced: on the bars, wipes on the beats, an impact on the drop, a build before it, accents", async () => {
  const eng = await createEngine({ ledCount: 1 });
  const B = 500, BAR = 2000;
  const tl = { durationMs: 64000, bpm: 120, beatOffsetMs: 0, downbeat: 0, groups: [], cues: [],
    sections: [{ id: "s_1", at: 0, name: "Verse" }, { id: "s_2", at: 24000, name: "Chorus" }, { id: "s_3", at: 48000, name: "Outro" }],
    energy: { stepMs: 1000, level: b64(Array.from({ length: 64 }, (_, i) => i >= 24 && i < 48 ? 250 : 90)), bass: b64(Array(64).fill(100)), high: b64(Array(64).fill(100)) },
    hits: { kick: Array.from({ length: 64 }, (_, i) => i * 1000), snare: Array.from({ length: 64 }, (_, i) => i * 1000 + 500), hat: Array.from({ length: 256 }, (_, i) => i * 250), accent: [24000, 36000] } };
  const r = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "classic", feel: "synced", seed: 2 });
  assert.equal(r.feel, "synced");
  const v = validateTimeline({ ...tl, cues: r.cues });
  assert.equal(v.cues.length, r.cues.length, "a valid show");
  assert.ok(r.cues.length > 40 && r.cues.length < 400, `${r.cues.length} cues`);
  assert.ok(r.cues.every(c => c.at % (B / 2) === 0 || Math.abs((c.at % (B / 2)) - B / 2) < 2), "every cue starts on a beat or half beat");
  // every controller has something at every moment
  for (let t = 100; t < 64000; t += 700) for (const id of ORDER) assert.ok(r.cues.some(c => (c.controllerId === id || c.controllerId === ALL_LANE) && c.at <= t && t < c.at + c.dur), `${id} at ${t}`);
  // the drop: a white impact on every controller on the chorus's first beat, fading out
  const impact = r.cues.filter(c => c.at === 24000 && c.state.seg[0].fx === 0 && c.fadeOut > 0 && c.state.seg[0].col[0].join() === "255,255,255");
  assert.equal(impact.length, ORDER.length);
  // the build: chases in the 4 bars before it, the last on half beats
  const build = r.cues.filter(c => c.at >= 24000 - 4 * BAR && c.at < 24000);
  assert.ok(build.some(c => c.controllerId === ALL_LANE && c.beat === "chase" && c.beatOn === "half"));
  assert.ok(build.some(c => c.keys?.ix?.at(-1)?.[1] === 100), "a fill that rises into the drop");
  // wipes: WLED's Percent keyed to fill on every beat (or half beat)
  const wipe = r.cues.find(c => c.state.seg[0].fx === eng.effects.indexOf("Percent") && c.keys?.ix?.length >= 8 && c.at >= 24000);
  assert.ok(wipe, "beat-exact wipes in the chorus");
  const fills = wipe.keys.ix.filter(p => p[1] === 0).map(p => p[0]);
  const step = fills[1] - fills[0];
  assert.ok(step === B || step === B / 2, `a wipe per beat or half beat (${step} ms)`);
  // the drums: flashes on the kick or a chase on the kick / snare somewhere in the loud part
  assert.ok(r.cues.some(c => c.at >= 24000 && c.at < 48000 && ["kick", "snare"].includes(c.beatOn)));
  // the accent inside the chorus (36 s): a white flash cuts in
  assert.ok(r.cues.filter(c => c.at === 36000 && c.state.seg[0].fx === 0 && c.fadeOut > 0).length === ORDER.length, "the accent");
  // an uneven tempo (most songs): still whole milliseconds, still valid
  for (const seed of [1, 2, 3, 4, 5]) {
    const odd = { ...tl, bpm: 119.94, beatOffsetMs: 471.3, downbeat: 1, hits: { ...tl.hits, accent: [24013, 30987, 36551] } };
    const x = autoBuild({ tl: odd, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: ["classic", "calm", "party", "chase"][seed % 4], feel: "synced", seed });
    assert.ok(x.cues.every(c => Number.isInteger(c.at) && Number.isInteger(c.dur)), `seed ${seed}: whole ms`);
    assert.equal(validateTimeline({ ...odd, cues: x.cues }).cues.length, x.cues.length, `seed ${seed}: valid`);
  }
  // no beat grid: relaxed instead
  assert.equal(autoBuild({ tl: { ...tl, bpm: null }, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, feel: "synced", seed: 1 }).feel, "relaxed");
  // the same seed, the same show
  const again = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "classic", feel: "synced", seed: 2 });
  assert.deepEqual(again.cues.map(c => [c.controllerId, c.at, c.dur, c.state]), r.cues.map(c => [c.controllerId, c.at, c.dur, c.state]));
  // it renders: a wipe fills across a strip within its beat
  const lane = await LaneRenderer.create({ createEngine, leds: 20, timeline: { ...tl, cues: [ { ...wipe, controllerId: "c_a" } ] }, controllerId: "c_a", order: ORDER });
  const lit = t => { const o = lane.render(t, t); let k = 0; for (let i = 0; i < o.length; i += 3) if (o[i] + o[i + 1] + o[i + 2] > 60) k++; return k; };
  const a0 = wipe.at;
  const start = lit(a0 + 5);
  let most = 0; for (let t = a0 + 25; t < a0 + step; t += 25) most = Math.max(most, lit(t));
  assert.ok(start <= 4 && most >= 16, `empty at the beat (${start}), full within it (${most})`);
  lane.destroy();
  eng.destroy();
});

test("instruments: their loudness, note starts and the singer's pitch", () => {
  const SR = 22050, voice = new Float32Array(SR * 6);
  for (let i = 0; i < SR * 4; i++) { const t = i / SR, f = t < 2 ? 220 : 329.63; voice[i] = 0.3 * Math.sin(2 * Math.PI * f * t) + 0.15 * Math.sin(4 * Math.PI * f * t); }
  const p = findPitch(voice, SR);
  assert.deepEqual([p.notes[20], p.notes[60], p.notes[100]], [57, 64, 0], "A3, E4, then silence");
  assert.deepEqual([p.lo, p.hi], [57, 64]);
  const plucks = new Float32Array(SR * 4);
  for (const s0 of [0.5, 1.5, 2.25, 3]) for (let i = 0; i < SR * 0.3; i++) plucks[Math.round(s0 * SR) + i] += 0.4 * Math.sin(2 * Math.PI * 110 * i / SR) * Math.exp(-i / (SR * 0.1));
  assert.deepEqual(findOnsets(plucks, SR).map(t => Math.round(t / 50) * 50), [500, 1500, 2250, 3000]);
  const ref = loudDb(voice, SR);
  const v = stemLevel(voice, SR, ref);
  assert.equal(v.present, true);
  assert.ok(v.level[20] > 200 && v.level[110] < 10, "loud while singing, dark after");
  assert.equal(stemLevel(new Float32Array(voice.length).fill(1e-5), SR, ref).present, false, "a track with nothing in it isn't there");
});

test("instruments on the lights: follow one, color from the singing, beat looks on its notes; validation", () => {
  const steps = 40, b64n = f => b64(Array.from({ length: steps }, (_, i) => f(i)));
  const tl = { durationMs: 2000, bpm: null, beatOffsetMs: 0, cues: [],
    stems: { stepMs: 50, level: { vocals: b64n(i => i < 20 ? 255 : 0), drums: b64n(() => 0) }, pitch: b64n(i => i < 10 ? 55 : 72), pitchRange: [55, 72] },
    hits: { kick: [], snare: [], hat: [], accent: [], vocal: [100, 600] } };
  assert.equal(energyAt(tl, 100, "vocals"), 1);
  assert.equal(energyAt(tl, 1500, "vocals"), 0);
  assert.equal(energyAt(tl, 100, "bassline"), 0, "an instrument that wasn't separated: nothing");
  assert.equal(pitchAt(tl, 100), 0, "the lowest note");
  assert.equal(pitchAt(tl, 800), 1, "the highest");
  assert.deepEqual(hueColor(0), [255, 0, 0]);
  const c = cue("q_v", "c_a", 0, 2000, [255, 255, 255], { react: { to: "vocals", bri: 100, hue: 100 }, beat: "flash", beatOn: "vocal" });
  const lo = cueLevels(tl, c, 120), hi = cueLevels(tl, c, 700), quiet = cueLevels(tl, c, 1500);
  assert.equal(lo.k, 1); assert.equal(quiet.k, 0, "dark when the singing stops");
  assert.deepEqual(lo.col0, [255, 0, 0], "a low note: red");
  assert.ok(hi.col0[2] > 200 && hi.col0[1] < 10, `a high note: violet ${hi.col0}`);
  assert.ok(lo.flash > 0.5 && cueLevels(tl, c, 400).flash < 0.05, "flashes on sung notes");
  // kept and checked by the server
  const v = validateTimeline({ ...tl, cues: [c] });
  assert.deepEqual(Object.keys(v.stems.level), ["vocals", "drums"]);
  assert.deepEqual(v.cues[0].react, { to: "vocals", bri: 100, sx: 0, ix: 0, hue: 100 });
  assert.deepEqual(v.hits.vocal, [100, 600]);
  assert.equal(validateTimeline({ ...tl, cues: [cue("q_h", "c_a", 0, 500, [1, 2, 3], { react: { to: "vocals", hue: 60 } })] }).cues[0].react.hue, 60, "color alone is enough");
  const no = (x, re) => assert.throws(() => validateTimeline({ ...tl, ...x }), re);
  no({ stems: { stepMs: 50, level: { kazoo: "AAA=" } } }, /instruments are/);
  no({ stems: { stepMs: 50, level: { vocals: "!!" } } }, /base64/);
  no({ stems: { stepMs: 50, level: {}, pitchRange: [10, 200] } }, /pitchRange/);
  no({ cues: [cue("q_x", "c_a", 0, 500, [1, 2, 3], { beat: "flash", beatOn: "kazoo" })] }, /beatOn/);
});

test("auto-build, band: each set of lights plays its instrument", async () => {
  const eng = await createEngine({ ledCount: 1 });
  const steps = 1280, b64n = f => b64(Array.from({ length: steps }, (_, i) => f(i * 50)));
  const tl = { durationMs: 64000, bpm: 120.4, beatOffsetMs: 213.7, downbeat: 2, groups: [], cues: [],
    sections: [{ id: "s_1", at: 0, name: "Verse" }, { id: "s_2", at: 24000, name: "Chorus" }, { id: "s_3", at: 48000, name: "Outro" }],
    energy: { stepMs: 1000, level: b64(Array.from({ length: 64 }, (_, i) => i >= 24 && i < 48 ? 250 : 90)), bass: b64(Array(64).fill(100)), high: b64(Array(64).fill(100)) },
    stems: { stepMs: 50, level: { vocals: b64n(t => (t % 4000) < 3000 ? 200 : 0), drums: b64n(() => 180), bass: b64n(() => 150), piano: b64n(() => 60), other: b64n(() => 120) }, pitch: b64n(() => 60), pitchRange: [55, 72] },
    hits: { kick: Array.from({ length: 64 }, (_, i) => i * 1000), snare: Array.from({ length: 64 }, (_, i) => i * 1000 + 500), hat: [], accent: [36120], vocal: Array.from({ length: 40 }, (_, i) => i * 1500), bassnote: Array.from({ length: 64 }, (_, i) => i * 1000 + 250), other: [1000, 5000] } };
  const lanes = [{ id: "c_a", leds: 300 }, { id: "c_b", leds: 60 }, { id: "c_c", leds: 200 }, { id: "c_d", leds: 100 }];
  const parts = suggestParts(tl, lanes);
  assert.deepEqual(parts, { c_a: "vocals", c_c: "other", c_d: "bass", c_b: "drums" }, "the biggest sings; then the melody, the bass, the drums");
  assert.deepEqual(suggestParts({ ...tl, stems: null }, lanes.slice(0, 2)), { c_a: "song", c_b: "song" });
  const r = autoBuild({ tl, lanes: lanes.map(l => l.id), parts, fxNames: eng.effects, palNames: eng.palettes, style: "classic", feel: "band", seed: 3 });
  assert.equal(r.feel, "band");
  assert.equal(validateTimeline({ ...tl, cues: r.cues }).cues.length, r.cues.length, "valid");
  assert.ok(r.cues.every(c => Number.isInteger(c.at) && Number.isInteger(c.dur)));
  const of = id => r.cues.filter(c => c.controllerId === id);
  assert.ok(of("c_a").some(c => c.react?.to === "vocals" && c.react.hue), "the singer: follows the vocals, colored by its notes");
  assert.ok(of("c_d").some(c => c.beatOn === "bassnote" && c.react?.to === "bassline"), "the bass: pulses on its notes");
  assert.ok(of("c_b").some(c => c.beatOn === "kick") && of("c_b").some(c => c.state.seg[0].fx === eng.effects.indexOf("Percent")), "the drums: kicks and wipes");
  assert.ok(of("c_c").every(c => c.state.seg[0].fx === 0 || c.react?.to === "other" || c.beatOn === "half"), "the melody follows its instrument");
  // all of them together on the drop and its build
  const chorus = r.sections.find(x => x.name === "Chorus");
  assert.equal(r.cues.filter(c => c.at === chorus.at && c.state.seg[0].col[0].join() === "255,255,255").length, 4, "the impact on every controller");
  assert.ok(r.cues.some(c => c.controllerId === ALL_LANE && c.beat === "chase" && c.at < chorus.at), "the build into it");
  // the same with every controller on "the whole song" still builds
  const plain = autoBuild({ tl, lanes: ["c_a", "c_b"], parts: { c_a: "song", c_b: "kazoo" }, fxNames: eng.effects, palNames: eng.palettes, feel: "band", seed: 1 });
  assert.ok(plain.cues.length > 4 && plain.cues.every(c => !c.react || c.react.to === "level"));
  // no instruments separated: synced instead
  assert.equal(autoBuild({ tl: { ...tl, stems: null }, lanes: ["c_a"], fxNames: eng.effects, palNames: eng.palettes, feel: "band", seed: 1 }).feel, "synced");
  eng.destroy();
});

test("auto-build with color sets: only their colors, sections taking turns, palettes made of them, the set kept on each cue", async () => {
  const eng = await createEngine({ ledCount: 1 });
  await import("../../www/js/fx-meta.js");
  const M = globalThis.GLOWSMITH_FX;
  const steps = 1280, b64n = f => b64(Array.from({ length: steps }, (_, i) => f(i * 50)));
  const tl = { durationMs: 64000, bpm: 120, beatOffsetMs: 0, downbeat: 0, groups: [], cues: [],
    sections: [{ id: "s_1", at: 0, name: "Verse" }, { id: "s_2", at: 24000, name: "Chorus" }, { id: "s_3", at: 48000, name: "Outro" }],
    energy: { stepMs: 1000, level: b64(Array.from({ length: 64 }, (_, i) => i >= 24 && i < 48 ? 250 : 90)), bass: b64(Array(64).fill(100)), high: b64(Array(64).fill(100)) },
    stems: { stepMs: 50, level: { vocals: b64n(() => 200), drums: b64n(() => 180), bass: b64n(() => 150) }, pitch: b64n(() => 60), pitchRange: [55, 72] },
    hits: { kick: Array.from({ length: 64 }, (_, i) => i * 1000), snare: Array.from({ length: 64 }, (_, i) => i * 1000 + 500), hat: Array.from({ length: 256 }, (_, i) => i * 250), accent: [24000],
      vocal: Array.from({ length: 40 }, (_, i) => i * 1500), bassnote: Array.from({ length: 64 }, (_, i) => i * 1000 + 250) } };
  const sets = [{ name: "Ocean", colors: ["#0030ff", "#00a0ff", "#00ffd0"] }, { name: "Team", colors: ["#FF6000", "#ffffff"] }];
  const allowed = new Set(["0,0,0", ...sets.flatMap(x => x.colors.map(h => { const v = parseInt(h.slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255].join(); }))]);
  const mine = M.MY_PALS.map(n => eng.palettes.indexOf(n)).filter(i => i > 0);
  for (const feel of ["relaxed", "synced", "band"]) for (const style of Object.keys(STYLES)) {
    const r = autoBuild({ tl, lanes: ORDER, parts: { c_a: "vocals", c_b: "drums", c_c: "bass" }, fxNames: eng.effects, fxData: eng.fxdata, palNames: eng.palettes, style, feel, seed: 4, sets });
    assert.equal(r.feel, feel);
    assert.equal(validateTimeline({ ...tl, cues: r.cues }).cues.length, r.cues.length, `${feel}/${style}: valid`);
    for (const c of r.cues) {
      const seg = c.state.seg[0], mode = M.colorMode(eng.fxdata[seg.fx]);
      assert.notEqual(mode, "fixed", `${feel}/${style}: ${eng.effects[seg.fx]} has its own colors`);
      for (const col of seg.col || []) assert.ok(allowed.has(col.join()), `${feel}/${style}: ${col} isn't from the sets`);
      for (const [, col] of c.keys?.col || []) assert.ok(allowed.has(col.join()), `${feel}/${style}: a keyframe color ${col}`);
      if (mode === "palette") assert.ok(mine.includes(seg.pal), `${feel}/${style}: ${eng.effects[seg.fx]} on palette ${eng.palettes[seg.pal]}`);
      assert.ok(!c.react?.hue, "no colors from the singing");
      if (seg.col?.[0]?.some(Boolean)) assert.ok(sets.some(x => x.name === c.cset?.name), "the set is kept");
    }
    // the sections take turns: both sets are used
    const used = new Set(r.cues.map(c => c.cset?.name).filter(Boolean));
    assert.deepEqual([...used].sort(), ["Ocean", "Team"], `${feel}/${style}: both sets`);
  }
  // without sets: as before (the style's own colors, no cset)
  const plain = autoBuild({ tl, lanes: ORDER, fxNames: eng.effects, palNames: eng.palettes, style: "classic", feel: "synced", seed: 4 });
  assert.ok(plain.cues.every(c => !c.cset));
});
