// Auto-build, the Director: Glowsmith's own effects (music-fx.js) cast on the show's props, the spotlight moving
// between them phrase by phrase. Judged by rendering it (test/studio/show-quality.js) on a synthetic pop song played
// on a house of props: a roofline (two eaves, mirrored, and a peak with its tip), a tree (top and bottom), two
// mirrored arches, a small window, and a bush that's in no layout (the whole controller is one prop).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL_LANE } from "../../www/js/show-timeline.js";
import { propId } from "../../www/js/show-props.js";
import { autoBuild, PRODUCE_OPTIONS, PRODUCE_DEFAULTS } from "../../www/js/show-autobuild.js";
import { validateTimeline } from "../lib/shows.js";
import { measureShow, summary } from "../../test/studio/show-quality.js";

const b64 = bytes => Buffer.from(Uint8Array.from(bytes)).toString("base64");
const OFF = 230, B = 500, BAR = 2000, PHRASE = 4 * BAR;
// intro / verse / chorus / verse / chorus / bridge / chorus / outro at 120 BPM, chords that repeat per part
const FORM = [["Intro", 8], ["Verse 1", 16], ["Chorus 1", 8], ["Verse 2", 16], ["Chorus 2", 8], ["Bridge", 8], ["Chorus 3", 8], ["Outro", 8]];
const CHORDS = { intro: [[9, 1], [5, 0], [0, 0], [7, 0]], verse: [[4, 1], [0, 0], [7, 0], [2, 0]], chorus: [[0, 0], [7, 0], [9, 1], [5, 0]], bridge: [[2, 1], [2, 1], [10, 0], [10, 0], [5, 0], [5, 0], [0, 0], [0, 0]], outro: [[0, 0], [0, 0], [5, 0], [5, 0]] };
const LOUD = { intro: 60, verse: 120, chorus: 215, bridge: 90, outro: 55 };

/** a 2:42 song: tl with sections, chords, notes (vocals, bass, piano), hits, stems and energy */
function popSong() {
  const bars = FORM.reduce((n, [, b]) => n + b, 0), durationMs = OFF + bars * BAR + 1500;
  const sections = [], chords = [], notes = { vocals: [], bass: [], piano: [] }, hits = { kick: [], snare: [], hat: [], accent: [] };
  let bar = 0;
  const kindOf = [];
  FORM.forEach(([name, len], si) => {
    const kind = name.toLowerCase().replace(/[\d\s]+$/, ""), at = OFF + bar * BAR;
    sections.push({ id: "s_" + si, at: si ? at : 0, name });
    if (kind === "chorus") hits.accent.push(at);
    for (let k = 0; k < len; k++, bar++) {
      const t0 = OFF + bar * BAR, [root, minor] = CHORDS[kind][k % CHORDS[kind].length];
      kindOf.push(kind);
      if (!chords.length || chords.at(-1)[1] !== root || chords.at(-1)[2] !== minor) chords.push([t0, root, minor]);
      const tones = [0, minor ? 3 : 4, 7, 12];
      for (let b = 0; b < 4; b++) {
        const t = t0 + b * B;
        // vocals: verses on three beats of four, choruses on eighths (higher); none in the intro, bridge or outro
        if (kind === "verse" && b !== 3 && !(k % 4 === 3 && b > 0)) notes.vocals.push([t, 60 + root % 12 + tones[(k + b) % 4] - 12 * (root > 6), 400]);
        if (kind === "chorus" && b < 3) for (const h of [0, 250]) notes.vocals.push([t + h, 67 + root % 12 + tones[(b * 2 + h / 250 + k) % 4] - 12 * (root > 6), 220]);
        // bass: half notes in verses, eighths in choruses, whole notes in the bridge and outro
        if (kind === "verse" && b % 2 === 0) notes.bass.push([t, 36 + root, 900]);
        if (kind === "chorus") for (const h of [0, 250]) notes.bass.push([t + h, 36 + root + (h ? 12 : 0), 220]);
        if ((kind === "bridge" || kind === "outro") && b === 0) notes.bass.push([t, 36 + root, 1900]);
        // piano: arpeggios in the intro and bridge, chord stabs in verses and choruses
        if (kind === "intro" || kind === "bridge") for (const h of [0, 250]) notes.piano.push([t + h, 60 + root + tones[(b * 2 + h / 250) % 4], 450]);
        if (kind === "outro" && k < 6) notes.piano.push([t, 60 + root + tones[b], 900]);
        if ((kind === "verse" && b % 2 === 0) || kind === "chorus") for (const x of tones.slice(0, 3)) notes.piano.push([t, 60 + root + x, kind === "chorus" ? 300 : 700]);
        // drums: verses kick on 1 and 3, choruses four on the floor; snare on 2 and 4; hi-hat eighths; a fill closing each verse
        if (kind === "verse" || kind === "chorus") {
          if (kind === "chorus" || b % 2 === 0) hits.kick.push(t);
          if (b % 2 === 1 || (kind === "verse" && k === len - 1)) hits.snare.push(t);
          if (kind === "verse" && k === len - 1) hits.snare.push(t + 250);
          hits.hat.push(t, t + 250);
        }
      }
    }
  });
  for (const k of Object.keys(notes)) notes[k].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (const k of Object.keys(hits)) hits[k] = [...new Set(hits[k])].sort((a, b) => a - b);
  const starts = list => [...new Set(list.map(n => n[0]))];
  Object.assign(hits, { vocal: starts(notes.vocals), bassnote: starts(notes.bass), piano: starts(notes.piano) });
  // each instrument's loudness, every 50 ms: on while its notes sound (a little decay), the drums from their hits
  const steps = Math.ceil(durationMs / 50), sounding = (list, t, v) => { let m = 0; for (const [a, , d] of list) { if (a > t) break; if (t < a + d) m = Math.max(m, v * (1 - 0.3 * (t - a) / d)); } return m; };
  const decay = (list, t, v, ms) => { let m = 0; for (const a of list) { if (a > t) break; if (t - a < ms * 3) m = Math.max(m, v * Math.exp(-(t - a) / ms)); } return m; };
  const level = {}, mix = [], bass = [], high = [];
  const lv = { vocals: [], bass: [], piano: [], drums: [] };
  for (let i = 0; i < steps; i++) {
    const t = i * 50, kind = kindOf[Math.min(kindOf.length - 1, Math.max(0, Math.floor((t - OFF) / BAR)))];
    lv.vocals.push(Math.round(sounding(notes.vocals, t, 210)));
    lv.bass.push(Math.round(sounding(notes.bass, t, 160)));
    lv.piano.push(Math.round(sounding(notes.piano, t, kind === "intro" || kind === "bridge" ? 170 : 110)));
    lv.drums.push(Math.round(Math.max(decay(hits.kick, t, 220, 120), decay(hits.snare, t, 180, 100), decay(hits.hat, t, 90, 40))));
    const base = t < OFF ? 20 : LOUD[kind];
    mix.push(Math.min(255, Math.round(base * 0.8 + 0.25 * lv.drums[i] + 0.1 * lv.vocals[i])));
    bass.push(Math.min(255, Math.round(base * 0.5 + 0.5 * decay(hits.kick, t, 230, 120) + 0.3 * lv.bass[i])));
    high.push(Math.min(255, Math.round(base * 0.4 + 0.6 * decay(hits.hat, t, 200, 40))));
  }
  for (const k of Object.keys(lv)) level[k] = b64(lv[k]);
  return { durationMs, bpm: 120, beatOffsetMs: OFF, downbeat: 0, groups: [], cues: [], sections, chords, notes, hits,
    energy: { stepMs: 50, level: b64(mix), bass: b64(bass), high: b64(high) }, stems: { stepMs: 50, level, pitch: null, pitchRange: [48, 84] } };
}

// the house (x, y 0-1 across it, y down; twice as wide as tall): runs drawn as lines, sections inside them
const HOUSE = [
  { id: "c_roof", leds: 200, runs: [["Left eave", 0, 80, [0.04, 0.22], [0.40, 0.22]], ["Right eave", 80, 80, [0.60, 0.22], [0.96, 0.22]], ["Peak", 160, 40, [0.42, 0.14], [0.58, 0.14]]], sections: [["Peak tip", "Peak", [[175, 185]]]] },
  { id: "c_tree", leds: 150, runs: [["Tree", 0, 150, [0.5, 0.95], [0.5, 0.32]]], sections: [["Tree bottom", "Tree", [[0, 75]]], ["Tree top", "Tree", [[75, 150]]]] },
  { id: "c_arch", leds: 100, runs: [["Left arch", 0, 50, [0.12, 0.92], [0.28, 0.62]], ["Right arch", 50, 50, [0.88, 0.92], [0.72, 0.62]]] },
  { id: "c_win", leds: 30, runs: [["Window", 0, 30, [0.31, 0.48], [0.35, 0.52]]] },
  { id: "c_bush", leds: 40 },   // in no layout: one prop, the whole controller
];
const OUTPUTS = HOUSE.map(h => ({ controllerId: h.id, leds: h.leds }));
const LANES = HOUSE.map(h => ({ id: h.id, leds: h.leds }));
const PROPS = HOUSE.flatMap(h => {
  const runs = (h.runs || []).map(([name, start, n]) => ({ id: propId("l_house", name), name, controllerId: h.id, ranges: [[start, start + n]], kind: "run", parent: null, layoutId: "l_house" }));
  const secs = (h.sections || []).map(([name, run, ranges]) => ({ id: propId("l_house", name), name, controllerId: h.id, ranges, kind: "section", parent: propId("l_house", run), layoutId: "l_house" }));
  return runs.flatMap(r => [r, ...secs.filter(s => s.parent === r.id)]);
});
const POSITIONS = (() => {
  const m = new Map();
  m.aspect = 2;
  for (const h of HOUSE) {
    const p = new Float32Array(h.leds * 2);
    for (let i = 0; i < h.leds; i++) { p[i * 2] = 0.92 + 0.06 * i / h.leds; p[i * 2 + 1] = 0.95; }   // the bush, low on the right
    for (const [, start, n, a, b] of h.runs || []) for (let i = 0; i < n; i++) { const f = n > 1 ? i / (n - 1) : 0.5; p[(start + i) * 2] = a[0] + (b[0] - a[0]) * f; p[(start + i) * 2 + 1] = a[1] + (b[1] - a[1]) * f; }
    m.set(h.id, p);
  }
  return m;
})();
const P = name => propId("l_house", name);
const UNITS = [...PROPS.map(p => p.id), "c_bush"];
const TL = { ...popSong(), props: PROPS };

const valid = (tl, cues) => validateTimeline({ ...tl, cues }).cues.length === cues.length;
const anyAt = (cues, t) => cues.filter(c => c.at <= t && t < c.at + c.dur);
const looks = c => { const g = c.state.gs; return g.fx === "stack" ? g.layers : [g]; };
const build = (opts = {}, tl = TL) => autoBuild({ tl, outputs: OUTPUTS, positions: POSITIONS, seed: 1, ...opts });
const secAt = (r, name) => r.sections.find(x => x.name === name);
const slots = r => r.cast.filter(x => x.focus.length);
// how long each prop holds the spotlight in a row (ms), the longest
const longestHold = r => {
  let best = 0, run = null;
  for (const s of r.cast) {
    if (!s.focus.length) { if (s.mode !== "rest") run = null; continue; }
    for (const id of s.focus) { const a = run?.ids.includes(id) ? run.at : s.at; best = Math.max(best, s.end - a); }
    run = { ids: s.focus, at: run && s.focus.some(id => run.ids.includes(id)) ? run.at : s.at };
  }
  return best;
};
// whole-prop flashes: seconds of cues × their "fill" hits that light most of a prop
const flashes = r => r.cues.reduce((t, c) => t + looks(c).filter(l => l.fx === "hits" && l.style === "fill" && (l.amount ?? 100) >= 60).length * c.dur / 1000, 0);
// how many props are lit on average in a section (cast in it)
const litIn = (r, name) => { const s = secAt(r, name), xs = r.cast.filter(x => x.at >= s.at && x.at < s.end && x.mode !== "rest"); return xs.reduce((t, x) => t + x.lit.length + (x.floors?.length || 0), 0) / Math.max(1, xs.length); };

/*
 * The harness on this song and house (seed 1, the defaults; node --test prints the director's line), against the old
 * Produced (one cue per controller per phrase, an instrument per controller), measured on the same props:
 *   director  cues  80 · on notes/hits 97% (baseline 0%) · loudness r 0.67 · dark 32% (props 36%) · structure 0.204 · spotlight 12.2/min, 11/11 props, longest 12 s
 *   old       cues  81 · on notes/hits 99% (baseline 0%) · loudness r 0.71 · dark 28% (props 28%) · structure 0.174 · spotlight 14.1/min,  7/11 props, longest 12 s
 * On a real 4-minute song (bass, piano, other and drums separated, chords; 12 props on 3 controllers and a matrix without):
 *   director  89 cues, 85% (baseline 12%), r 0.41, props dark 37%, structure 0.119, spotlight 9.4/min on 11 of 13 props, longest 14 s
 *   old       88 cues, 91% (baseline 6%),  r 0.47, props dark 33%, structure 0.109, spotlight 12.0/min on 4 of 13 props, longest 23 s
 */
test("the director, measured from the rendered show: plays the notes, rests, the spotlight moves across every prop", async () => {
  const r = build();
  const m = await measureShow(TL, r.cues, { lanes: LANES, positions: POSITIONS });
  console.log(summary("director", m));
  assert.ok(m.onEvents >= 0.85, `the lights play the notes and drums (${m.onEvents})`);
  for (const k of ["notes:vocals", "notes:bass", "kick", "snare"]) assert.ok(m.onEventsBy[k] >= 0.75, `${k}: ${m.onEventsBy[k]}`);
  assert.ok(m.baseline < 0.25, `and not all the time (${m.baseline})`);
  assert.ok(m.loudCorr > 0.45, `brighter when louder (${m.loudCorr})`);
  assert.ok(m.structure >= 0.08, `repeats look alike (${m.structure})`);
  assert.ok(m.propDark >= 0.3, `props rest (${m.propDark})`);
  assert.ok(m.darkIn(0, secAt(r, "Intro").end) >= 0.6 && m.darkIn(secAt(r, "Bridge").at, secAt(r, "Bridge").end) >= 0.55, `quiet parts mostly dark (${m.darkIn(0, 16000)})`);
  const sp = m.spotlight;
  assert.ok(sp.distinct >= Math.ceil(UNITS.length * 0.6), `the spotlight visits most props (${sp.distinct} of ${sp.units})`);
  assert.ok(sp.changesPerMin >= 4 && sp.changesPerMin <= 30, `it moves (${sp.changesPerMin.toFixed(1)}/min)`);
  assert.ok(sp.longestS <= 2 * PHRASE / 1000 + 4, `no prop holds it for long (${sp.longestS} s)`);
});

test("a valid, deterministic show of tens of cues, different per seed; the options' schema", () => {
  assert.deepEqual(PRODUCE_OPTIONS.map(o => o.key), ["intensity", "movement", "colors"]);
  assert.deepEqual(PRODUCE_DEFAULTS, { intensity: "balanced", movement: "lively", colors: "song" });
  const r = build({ seed: 3 });
  assert.ok(valid(TL, r.cues), "valid");
  assert.ok(r.cues.every(c => c.state.gs && Number.isInteger(c.at) && Number.isInteger(c.dur)), "Glowsmith's own looks, whole ms");
  assert.ok(r.cues.length >= 30 && r.cues.length <= 250, `${r.cues.length} cues`);
  const lanes = new Set(r.cues.map(c => c.controllerId));
  assert.ok(PROPS.some(p => lanes.has(p.id)) && lanes.has(ALL_LANE) && lanes.has("c_bush"), "on the props, on 'all', and on the controller without props");
  assert.deepEqual(build({ seed: 3 }).cues, r.cues, "the same seed: the same show");
  const other = build({ seed: 4 });
  const mine = new Set(r.cues.map(c => JSON.stringify(c.state)));
  assert.ok(other.cues.filter(c => !mine.has(JSON.stringify(c.state))).length / other.cues.length > 0.6, "“Try another” looks different");
  const focusOf = x => slots(x).map(s => s.focus.join()).join("|");
  assert.notEqual(focusOf(other), focusOf(r), "and casts differently");
  for (const seed of [1, 2, 5, 8]) for (const intensity of ["calm", "balanced", "wild"]) for (const movement of ["steady", "lively", "restless"])
    assert.ok(valid(TL, build({ seed, options: { intensity, movement } }).cues), `${seed} ${intensity} ${movement}`);
  // within a cue's lane: no two cues at once
  for (const lane of lanes) {
    const list = r.cues.filter(c => c.controllerId === lane).sort((a, b) => a.at - b.at);
    for (let i = 1; i < list.length; i++) assert.ok(list[i].at >= list[i - 1].at + list[i - 1].dur, `${lane}: cues don't overlap`);
    for (const c of list) assert.ok(c.dur >= B - 1 || lane === ALL_LANE, `${lane}: at least a beat`);
  }
});

test("casting: every prop gets the spotlight, it moves every phrase, big moments on big props, quiet parts on one or two", () => {
  const r = build();
  const featured = new Set(slots(r).flatMap(s => s.focus));
  assert.deepEqual(UNITS.filter(u => !featured.has(u)), [], "every prop featured");
  assert.ok(longestHold(r) <= 1.5 * PHRASE, `no prop holds it much past its phrase (${longestHold(r)} ms)`);
  const ss = slots(r);
  for (let i = 1; i < ss.length; i++) if (ss[i].at === ss[i - 1].end) assert.ok(!ss[i].focus.some(id => ss[i - 1].focus.includes(id)), `the spotlight moves at ${ss[i].at}`);
  // a prop's own cue and its run's (or its sections') never at once: the spotlight is one thing
  const runOf = new Map(PROPS.filter(p => p.parent).map(p => [p.id, p.parent]));
  for (const s of ss) for (const id of s.lit) assert.ok(!s.lit.includes(runOf.get(id)), `${id} and its run at ${s.at}`);
  // the stage: sizes and mirrors
  const st = new Map(r.stage.map(u => [u.id, u]));
  assert.equal(st.get(P("Left eave")).mirror, P("Right eave"));
  assert.equal(st.get(P("Left arch")).mirror, P("Right arch"));
  assert.ok(st.get(P("Tree")).size > st.get(P("Window")).size && st.get(P("Left eave")).size > st.get(P("Peak tip")).size);
  // big moments on big props, intimate ones on small
  const size = s => s.focus.reduce((t, id) => t + st.get(id).size, 0) / s.focus.length;
  const avg = list => list.reduce((t, s) => t + size(s), 0) / list.length;
  const loud = ss.filter(s => s.tier === "high"), quiet = ss.filter(s => s.tier === "low");
  assert.ok(avg(loud) > avg(quiet) + 0.2, `loud ${avg(loud).toFixed(2)} vs quiet ${avg(quiet).toFixed(2)}`);
  // quiet parts: one or two props, the rest dark; loud parts: everything (floors on every controller)
  assert.ok(quiet.every(s => s.lit.length <= 2 && !s.floors.length), "quiet: 1-2 props");
  assert.ok(loud.every(s => s.lit.length + s.floors.length >= 5), "loud: the whole house");
  // call and response, or a symmetric moment, on the mirrored props somewhere
  assert.ok(ss.some(s => s.focus.length === 2 && st.get(s.focus[0]).mirror === s.focus[1]), "mirrored pairs");
  const call = r.cues.find(c => c.keys?.bri && c.keys.bri.some(k => k[1] === 40));
  if (call) assert.ok(call.keys.bri.some(k => k[1] === 255), "a call and response trades the lead bar by bar");
});

test("moments: the build sweeps across the house, the beat before a drop is dark, the drop hits from the centre; fills", () => {
  const r = build({ seed: 2 });
  for (const name of ["Chorus 1", "Chorus 2", "Chorus 3"]) {
    const at = secAt(r, name).at;
    assert.deepEqual(anyAt(r.cues, at - 200), [], `${name}: dark the beat before`);
    const hit = anyAt(r.cues, at + 100);
    assert.ok(hit.length === 1 && hit[0].controllerId === ALL_LANE, `${name}: one impact on the whole house`);
    assert.ok(looks(hit[0]).some(l => l.axis === "radial"), "from the middle out");
    const ups = r.cues.filter(c => c.controllerId === ALL_LANE && c.at < at && c.at >= at - 4 * BAR).sort((a, b) => a.at - b.at);
    assert.ok(ups.length >= 2, `${name}: a build`);
    const every = ups.map(c => looks(c).find(l => l.fx === "sweep").every);
    assert.ok(every.every((e, i) => !i || e < every[i - 1]) && every.at(-1) === 1 && ups.every(c => looks(c).find(l => l.fx === "sweep").axis === "x"), `faster, across the house: ${every}`);
    const bri = ups.flatMap(c => c.keys.bri.map(k => k[1]));
    assert.ok(bri.every((v, i) => !i || v >= bri[i - 1]) && bri.at(-1) === 255, `brighter: ${bri}`);
    assert.equal(r.cues.filter(c => c.controllerId !== ALL_LANE && c.at < at && c.at + c.dur > ups[0].at).length, 0, "the props' lanes empty meanwhile");
    // everything after the impact
    const after = r.cast.find(x => x.at >= at + 2 * B && x.focus.length);
    assert.ok(after.lit.length + after.floors.length >= 5, `${name}: the drop lights everything`);
  }
  // the verses end on a drum fill into the bridge? (the chorus 2 → bridge: louder? no) a fill somewhere a section changes
  assert.ok(r.cast.some(x => x.mode === "fill") || r.cues.some(c => c.controllerId === ALL_LANE && looks(c).some(l => l.fx === "sweep" && l.every === 1 && !c.keys)), "a drum fill runs across the house");
  // in from dark, out to dark
  const first = r.cues.filter(c => c.at === 0);
  assert.ok(first.length && first.every(c => c.fadeIn >= 1000));
  const end = r.cues.filter(c => c.at + c.dur === TL.durationMs);
  assert.ok(end.length && end.every(c => c.fadeOut >= 2000));
});

test("repeats echo the first time's casting and looks, and grow", () => {
  const r = build({ seed: 2 });
  const g = name => secAt(r, name).group;
  assert.equal(g("Chorus 1"), g("Chorus 2")); assert.equal(g("Chorus 1"), g("Chorus 3")); assert.equal(g("Verse 1"), g("Verse 2"));
  assert.notEqual(g("Chorus 1"), g("Verse 1"));
  const castIn = name => { const s = secAt(r, name); return r.cast.filter(x => x.at >= s.at && x.at < s.end && x.focus.length); };
  const st = new Map(r.stage.map(u => [u.id, u]));
  const same = (a, b) => a.length === b.length && a.every((id, i) => id === b[i] || st.get(b[i])?.mirror === id);
  for (const [a, b] of [["Chorus 1", "Chorus 2"], ["Chorus 1", "Chorus 3"], ["Verse 1", "Verse 2"]]) {
    const x = castIn(a), y = castIn(b), n = Math.min(x.length, y.length);
    assert.ok(n >= 1);
    const alike = x.slice(0, n).filter((s, i) => same(s.focus, y[i].focus)).length;
    assert.ok(same(x[0].focus, y[0].focus) && alike >= Math.ceil(n / 2), `${b} echoes ${a}'s spotlight (${alike} of ${n})`);
    assert.ok(litIn(r, b) >= litIn(r, a), `${b} grows (${litIn(r, b)} vs ${litIn(r, a)} lit)`);
  }
  // an accent layer on the second time, then a sweep on the third
  const lead = name => { const s = castIn(name)[0]; return r.cues.find(c => c.controllerId === s.focus[0] && c.at === s.at); };
  assert.ok(!looks(lead("Chorus 1")).some(l => l.src === "accent" || l.fx === "sweep"));
  assert.ok(looks(lead("Chorus 2")).some(l => l.fx === "hits" && l.style === "sparkle" && ["accent", "bar"].includes(l.src)));
  assert.ok(looks(lead("Chorus 3")).some(l => l.fx === "sweep" && l.axis === "x"));
});

test("color sets: only their colors, a set per kind of section, kept on each cue; from the song: no sets", () => {
  const sets = [{ name: "Ocean", colors: ["#0030ff", "#00a0ff", "#00ffd0"] }, { name: "Team", colors: ["#FF6000", "#ffffff"] }];
  const allowed = new Set(sets.flatMap(x => x.colors.map(h => { const v = parseInt(h.slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255].join(); })));
  for (const intensity of ["calm", "balanced", "wild"]) {
    const r = build({ seed: 2, sets, options: { colors: "sets", intensity } });
    assert.ok(valid(TL, r.cues));
    for (const c of r.cues) {
      for (const l of looks(c)) for (const col of l.col || []) assert.ok(allowed.has(col.join()), `${intensity}: ${col} isn't from the sets`);
      assert.ok(sets.some(x => x.name === c.cset?.name), "the set is kept");
    }
    assert.deepEqual([...new Set(r.cues.map(c => c.cset.name))].sort(), ["Ocean", "Team"], "the parts take turns");
    for (const [a, b] of [["Chorus 1", "Chorus 3"], ["Verse 1", "Verse 2"]]) {
      const setIn = name => { const s = secAt(r, name); return r.cues.find(c => c.controllerId !== ALL_LANE && c.at >= s.at && c.at < s.end).cset.name; };
      assert.equal(setIn(a), setIn(b), `${intensity}: ${a} and ${b}`);
    }
  }
  // from the song: no sets kept, colors that change with the parts (the verses' aren't the choruses')
  const r = build({ seed: 2, sets, options: { colors: "song" } });
  assert.ok(r.cues.every(c => !c.cset));
  const colsIn = name => { const s = secAt(r, name); return new Set(r.cues.filter(c => c.at >= s.at && c.at < s.end && c.controllerId !== ALL_LANE).flatMap(c => looks(c).flatMap(l => (l.col || []).map(x => x.join())))); };
  const v = colsIn("Verse 1"), ch = colsIn("Chorus 1");
  assert.ok([...ch].some(x => !v.has(x)), "the chorus brings its own colors");
});

test("options: Calm flashes less and lights fewer props than Wild; Steady moves the spotlight less than Restless", () => {
  const calm = build({ options: { intensity: "calm" } }), bal = build(), wild = build({ options: { intensity: "wild" } });
  assert.ok(flashes(calm) < flashes(bal) && flashes(bal) <= flashes(wild), `flashes ${flashes(calm).toFixed(0)} < ${flashes(bal).toFixed(0)} ≤ ${flashes(wild).toFixed(0)}`);
  assert.equal(flashes(calm), 0, "calm: no whole-prop flashes");
  for (const name of ["Intro", "Bridge", "Verse 1"]) assert.ok(litIn(calm, name) < litIn(wild, name), `${name}: ${litIn(calm, name)} < ${litIn(wild, name)} props lit`);
  assert.ok(slots(calm).filter(s => s.tier === "low").every(s => s.lit.length === 1), "calm: one prop in the quiet parts");
  const moves = r => { const ss = slots(r); let n = 0; for (let i = 1; i < ss.length; i++) if (ss[i].focus.join() !== ss[i - 1].focus.join()) n++; return n; };
  const steady = build({ options: { movement: "steady" } }), restless = build({ options: { movement: "restless" } });
  assert.ok(moves(steady) < moves(bal) && moves(bal) < moves(restless), `spotlight moves ${moves(steady)} < ${moves(bal)} < ${moves(restless)}`);
  assert.ok(longestHold(steady) <= 2 * PHRASE + 2 * BAR, `steady still moves within about two phrases (${longestHold(steady)} ms)`);
  assert.ok(restless.cues.length <= 400, `${restless.cues.length} cues`);
});

test("without stems, notes or chords; without props or layouts; without a beat grid; one section only", async () => {
  // the mix only: hits and loudness
  const plain = { ...TL, stems: null, notes: null, chords: null, hits: { kick: TL.hits.kick, snare: TL.hits.snare, hat: TL.hits.hat, accent: TL.hits.accent } };
  const r = build({}, plain);
  assert.ok(valid(plain, r.cues));
  assert.ok(r.cues.every(c => looks(c).every(l => l.fx !== "notes" && l.fx !== "chord")), "no notes or chords to draw");
  assert.deepEqual(UNITS.filter(u => !slots(r).some(s => s.focus.includes(u))), [], "every prop featured");
  const m = await measureShow(plain, r.cues, { lanes: LANES, positions: POSITIONS, fps: 20 });
  assert.ok(m.onEventsBy.kick > 0.8 && m.propDark > 0.2, `still on the drums (${m.onEventsBy.kick}), still rests (${m.propDark})`);
  assert.equal(secAt(r, "Chorus 1").group, secAt(r, "Chorus 3").group, "the choruses found alike from loudness alone");
  // no layouts: each controller is one prop, placed in show order
  const bare = { ...TL, props: [] };
  const b = autoBuild({ tl: bare, outputs: OUTPUTS, seed: 1 });
  assert.ok(valid(bare, b.cues) && b.cues.length > 10);
  assert.deepEqual([...new Set(b.cues.map(c => c.controllerId))].sort(), [ALL_LANE, ...OUTPUTS.map(o => o.controllerId)].sort());
  assert.ok(OUTPUTS.every(o => slots(b).some(s => s.focus.includes(o.controllerId))), "every controller featured");
  // nothing but the section names (no beat grid, no loudness)
  const names = { durationMs: TL.durationMs, bpm: null, beatOffsetMs: 0, downbeat: 0, groups: [], cues: [], sections: TL.sections, props: PROPS };
  const n = build({}, names);
  assert.ok(valid(names, n.cues) && n.cues.length > 10, `${n.cues.length} cues without a beat`);
  assert.equal(secAt(n, "Chorus 1").group, secAt(n, "Chorus 2").group, "alike by name");
  assert.ok(n.cues.every(c => looks(c).every(l => !["beat", "half", "bar"].includes(l.src))), "no beat-grid events without a grid");
  // a single controller with no props
  const one = autoBuild({ tl: plain, outputs: [{ controllerId: "c_roof", leds: 200 }], seed: 1 });
  assert.ok(valid(plain, one.cues) && one.cues.length > 5);
  // just a section: inside it, the same casting as the whole song there
  const whole = build(), ch = secAt(whole, "Chorus 2");
  const part = build({ from: ch.at, to: ch.end });
  assert.ok(part.cues.length && part.cues.every(c => c.at >= ch.at && c.at + c.dur <= ch.end));
  assert.ok(valid(TL, part.cues));
  assert.deepEqual(part.cast.filter(x => x.at >= ch.at).map(x => x.focus), whole.cast.filter(x => x.at >= ch.at && x.at < ch.end).map(x => x.focus));
  // lots of props: still within the limits
  const many = Array.from({ length: 24 }, (_, i) => ({ controllerId: "c_l" + i, leds: 50 }));
  const big = autoBuild({ tl: { ...plain, props: [] }, outputs: many, seed: 1 });
  assert.ok(valid({ ...plain, props: [] }, big.cues) && big.cues.length < 1000, `${big.cues.length} cues on 24 controllers`);
});
