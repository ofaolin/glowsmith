// Auto-build, Produced: phrase-level recipes of Glowsmith's own effects (music-fx.js) that play the song's notes,
// judged by rendering it (test/studio/show-quality.js) against the Synced feel on a synthetic pop song.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../../www/engine/wled-engine.js";
import { ALL_LANE } from "../../www/js/show-timeline.js";
import { autoBuild, FEELS } from "../../www/js/show-autobuild.js";
import { validateTimeline } from "../lib/shows.js";
import { measureShow, summary } from "../../test/studio/show-quality.js";

const b64 = bytes => Buffer.from(Uint8Array.from(bytes)).toString("base64");
const OFF = 230, B = 500, BAR = 2000;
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
        // drums: verses kick on 1 and 3, choruses four on the floor; snare on 2 and 4; hi-hat eighths
        if (kind === "verse" || kind === "chorus") {
          if (kind === "chorus" || b % 2 === 0) hits.kick.push(t);
          if (b % 2 === 1) hits.snare.push(t);
          hits.hat.push(t, t + 250);
        }
      }
    }
  });
  for (const k of Object.keys(notes)) notes[k].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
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

const LANES = [{ id: "c_roof", leds: 120 }, { id: "c_tree", leds: 60 }, { id: "c_arch", leds: 90 }, { id: "c_bush", leds: 40 }];
const IDS = LANES.map(l => l.id);
const TL = popSong();
const valid = (tl, cues) => validateTimeline({ ...tl, cues }).cues.length === cues.length;
const coversAt = (cues, lane, t) => cues.filter(c => (c.controllerId === lane) && c.at <= t && t < c.at + c.dur);
const anyAt = (cues, t) => cues.filter(c => c.at <= t && t < c.at + c.dur);
const looks = (c) => { const g = c.state.gs; return g.fx === "stack" ? g.layers : [g]; };

const eng = await createEngine({ ledCount: 1 });
const build = (tl, feel, seed = 1, extra = {}) => autoBuild({ tl, lanes: IDS, fxNames: eng.effects, fxData: eng.fxdata, palNames: eng.palettes, style: "classic", feel, seed, ...extra });
const secAt = (r, name) => r.sections.find(x => x.name === name);
// the instrument's own layers of a cue (without a repeat's accent sparkles and sweeps)
const own = c => looks(c).filter(l => !(l.fx === "sweep" || (l.fx === "hits" && ["accent", "bar"].includes(l.src) && l.style === "sparkle")));
const recipe = (r, name) => { const s = secAt(r, name); return IDS.map(id => r.cues.filter(c => c.controllerId === id && c.at >= s.at && c.at < s.end).map(c => JSON.stringify([own(c), c.bri >= 255]))); };

/*
 * The harness on this song (seed 1, classic), produced vs synced (node --test prints them):
 *   produced  cues  63 · on notes/hits 99% (baseline 0%) · loudness r 0.74 · changes/min 10.4 · dark 34% · alike 0.96 vs 0.75 (structure 0.208)
 *   synced    cues 220 · on notes/hits 80% (baseline 5%) · loudness r 0.09 · changes/min 25.6 · dark  2% · alike 0.96 vs 0.84 (structure 0.117)
 * On a real 4-minute song (energy, hits and stems; no notes or chords): produced 88 cues, 98% (baseline 37%), r 0.64,
 * 7.9 changes/min, dark 43%, structure 0.103; synced 364 cues, 67% (33%), r 0.09, 27.8/min, dark 3%, structure −0.014.
 */
test("produced vs synced, measured from the rendered show: plays the notes, rests, looks alike where the song repeats", async () => {
  const p = build(TL, "produced", 1), s = build(TL, "synced", 1);
  const mp = await measureShow(TL, p.cues, { lanes: LANES }), ms = await measureShow(TL, s.cues, { lanes: LANES });
  console.log(summary("produced", mp)); console.log(summary("synced", ms));
  assert.ok(mp.onEvents >= 0.9 && mp.onEvents > ms.onEvents + 0.1, `the lights play the notes and drums (${mp.onEvents} vs ${ms.onEvents})`);
  for (const k of ["notes:vocals", "notes:bass", "notes:piano", "kick", "snare"]) assert.ok(mp.onEventsBy[k] >= 0.85, `${k}: ${mp.onEventsBy[k]}`);
  assert.ok(mp.baseline < 0.2, `and not all the time (${mp.baseline})`);
  assert.ok(mp.dark >= 0.2 && mp.dark > ms.dark + 0.15, `rests: dark ${mp.dark} vs ${ms.dark}`);
  assert.ok(mp.structure >= 0.15 && mp.structure > ms.structure + 0.05, `repeats look alike (${mp.structure} vs ${ms.structure})`);
  assert.ok(mp.loudCorr > 0.5, `brighter when louder (${mp.loudCorr})`);
  assert.ok(mp.changesPerMin < ms.changesPerMin && mp.changesPerMin < 20, `calmer cutting (${mp.changesPerMin}/min)`);
});

test("produced: a valid, deterministic show of few cues, different per seed", () => {
  assert.equal(FEELS.produced.name, "Produced");
  const r = build(TL, "produced", 3);
  assert.equal(r.feel, "produced");
  assert.ok(valid(TL, r.cues), "valid");
  assert.ok(r.cues.every(c => c.state.gs && Number.isInteger(c.at) && Number.isInteger(c.dur)), "Glowsmith's own looks, whole ms");
  const synced = build(TL, "synced", 3);
  assert.ok(r.cues.length < synced.cues.length / 2.5 && r.cues.length < 200, `${r.cues.length} cues (synced ${synced.cues.length})`);
  assert.deepEqual(build(TL, "produced", 3).cues, r.cues, "the same seed: the same show");
  const other = build(TL, "produced", 4);
  const mine = new Set(r.cues.map(c => JSON.stringify(c.state)));
  const changed = other.cues.filter(c => !mine.has(JSON.stringify(c.state))).length / other.cues.length;
  assert.ok(changed > 0.6, `"Try another" looks different (${Math.round(changed * 100)}% of its looks are new)`);
  assert.ok(valid(TL, other.cues));
  for (const style of ["classic", "calm", "party", "chase"]) for (const seed of [1, 2, 5]) assert.ok(valid(TL, build(TL, "produced", seed, { style }).cues), `${style} ${seed}`);
  assert.ok(build(TL, "produced", 1, { style: "calm" }).cues.every(c => !looks(c).some(l => l.fx === "hits" && l.style === "fill" && l.amount > 40)), "calm: no flashes");
  // no beat grid: relaxed, as the other feels
  assert.equal(build({ ...TL, bpm: null }, "produced").feel, "relaxed");
});

test("produced: each instrument on its lights, the busiest leading, silent ones resting", () => {
  const r = build(TL, "produced", 1);
  assert.deepEqual(r.parts, { c_roof: "vocals", c_tree: "piano", c_arch: "bass", c_bush: "drums" });
  const of = id => r.cues.filter(c => c.controllerId === id);
  assert.ok(of("c_roof").every(c => looks(c).some(l => l.fx === "notes" && l.src === "vocals")), "the singer: the vocals' notes");
  assert.ok(of("c_tree").every(c => looks(c).some(l => l.fx === "notes" && l.src === "piano")), "the piano's notes");
  assert.ok(of("c_bush").every(c => looks(c).some(l => l.fx === "hits" && l.src === "kick")), "the drums: kicks");
  assert.ok(of("c_arch").every(c => looks(c).some(l => l.src === "bassline" || l.src === "bass" || l.src === "bassnote")), "the bass");
  // the intro and the bridge have no singing and no drums: those lights rest (dark)
  for (const name of ["Intro", "Bridge"]) {
    const s = secAt(r, name);
    for (const id of ["c_roof", "c_bush"]) assert.equal(r.cues.filter(c => c.controllerId === id && c.at < s.end && c.at + c.dur > s.at).length, 0, `${id} rests in the ${name}`);
    assert.ok(coversAt(r.cues, "c_tree", s.at + 3000).length, `the piano plays the ${name}`);
  }
  // one focal prop per phrase at full brightness, the others lower
  const starts = [...new Set(r.cues.filter(c => c.controllerId !== ALL_LANE).map(c => c.at))];
  for (const t of starts) {
    const lit = IDS.map(id => coversAt(r.cues, id, t + 1)[0]).filter(Boolean);
    assert.equal(lit.filter(c => c.bri === 255).length, 1, `one focal at ${t}`);
    assert.ok(lit.every(c => c.bri === 255 || (c.bri >= 100 && c.bri <= 230)), `supporting lights lower at ${t}`);
  }
  // the vocals lead while they sing
  const v1 = secAt(r, "Verse 1");
  assert.equal(coversAt(r.cues, "c_roof", v1.at + 4000)[0].bri, 255);
  // quiet parts light fewer controllers than loud ones
  const litIn = name => { const s = secAt(r, name); return IDS.filter(id => coversAt(r.cues, id, s.at + 6000).length).length; };
  assert.ok(litIn("Intro") < litIn("Chorus 2") && litIn("Chorus 2") === 4, `${litIn("Intro")} vs ${litIn("Chorus 2")}`);
});

test("produced: repeats share a recipe and grow; drops: a build, a beat of dark, an impact across the house", () => {
  const r = build(TL, "produced", 2);
  const g = name => secAt(r, name).group;
  assert.equal(g("Chorus 1"), g("Chorus 2")); assert.equal(g("Chorus 1"), g("Chorus 3")); assert.equal(g("Verse 1"), g("Verse 2"));
  assert.notEqual(g("Chorus 1"), g("Verse 1")); assert.notEqual(g("Intro"), g("Chorus 1"));
  assert.deepEqual(recipe(r, "Chorus 2"), recipe(r, "Chorus 1"), "the chorus looks like the chorus");
  assert.deepEqual(recipe(r, "Chorus 3"), recipe(r, "Chorus 1"));
  assert.deepEqual(recipe(r, "Verse 2"), recipe(r, "Verse 1"));
  assert.notDeepEqual(recipe(r, "Verse 1"), recipe(r, "Chorus 1"));
  // each repeat adds: an accent layer, then a sweep across the house
  const extra = name => { const s = secAt(r, name); const c = r.cues.find(x => x.controllerId === "c_roof" && x.at >= s.at && x.at < s.end); return looks(c).length - own(c).length; };
  assert.deepEqual([extra("Chorus 1"), extra("Chorus 2"), extra("Chorus 3")], [0, 1, 2]);
  assert.ok(looks(r.cues.find(c => c.controllerId === "c_roof" && c.at >= secAt(r, "Chorus 3").at)).some(l => l.fx === "sweep" && l.axis === "x"));
  for (const name of ["Chorus 1", "Chorus 2", "Chorus 3"]) {
    const at = secAt(r, name).at;
    assert.deepEqual(anyAt(r.cues, at - 200), [], `${name}: dark the beat before`);
    const hit = anyAt(r.cues, at + 100);
    assert.ok(hit.length === 1 && hit[0].controllerId === ALL_LANE, `${name}: the impact on every controller at once`);
    assert.ok(own(hit[0]).some(l => l.axis === "radial") || looks(hit[0]).some(l => l.axis === "radial"), "from the middle of the house out");
    // the build: sweeps across the house on "all" (nothing on the controllers), faster and brighter
    const build = r.cues.filter(c => c.controllerId === ALL_LANE && c.at < at && c.at >= at - 4 * BAR).sort((a, b) => a.at - b.at);
    assert.ok(build.length >= 2, `${name}: a build`);
    const every = build.map(c => looks(c).find(l => l.fx === "sweep").every);
    assert.ok(every.every((e, i) => !i || e < every[i - 1]) && every.at(-1) === 1, `faster: ${every}`);
    const bri = build.flatMap(c => c.keys.bri.map(k => k[1]));
    assert.ok(bri.every((v, i) => !i || v >= bri[i - 1]) && bri.at(-1) === 255, `brighter: ${bri}`);
    assert.equal(r.cues.filter(c => c.controllerId !== ALL_LANE && c.at < at && c.at + c.dur > build[0].at).length, 0, "the controllers' lanes empty meanwhile");
  }
  // in from dark, out to dark
  const first = r.cues.filter(c => c.at === 0);
  assert.ok(first.length && first.every(c => c.fadeIn >= 1000));
  const end = r.cues.filter(c => c.at + c.dur === TL.durationMs);
  assert.ok(end.length && end.every(c => c.fadeOut >= 2000));
});

test("produced: clean (a look per phrase at most per bar, merged neighbours, a beat or more), parts of the song", () => {
  const r = build(TL, "produced", 5);
  for (const id of IDS) {
    const list = r.cues.filter(c => c.controllerId === id).sort((a, b) => a.at - b.at);
    for (let i = 0; i < list.length; i++) {
      assert.ok(list[i].dur >= B - 1, `${id}: at least a beat`);
      if (i) assert.ok(list[i].at - list[i - 1].at >= BAR - 1, `${id}: at most a look per bar`);
      if (i && list[i].at === list[i - 1].at + list[i - 1].dur) assert.notDeepEqual([list[i].state, list[i].bri], [list[i - 1].state, list[i - 1].bri], `${id}: alike neighbours merged`);
    }
  }
  // just a section
  const ch = secAt(r, "Chorus 2");
  const part = build(TL, "produced", 5, { from: ch.at, to: ch.end });
  assert.ok(part.cues.length && part.cues.every(c => c.at >= ch.at && c.at + c.dur <= ch.end));
  assert.ok(valid(TL, part.cues));
  // lots of controllers: still far under the limits
  const many = Array.from({ length: 24 }, (_, i) => "c_l" + i);
  const big = autoBuild({ tl: TL, lanes: many, feel: "produced", seed: 1 });
  assert.ok(valid(TL, big.cues) && big.cues.length < 1000, `${big.cues.length} cues on 24 controllers`);
});

test("produced with color sets: only their colors, a set per kind of section, kept on each cue", () => {
  const sets = [{ name: "Ocean", colors: ["#0030ff", "#00a0ff", "#00ffd0"] }, { name: "Team", colors: ["#FF6000", "#ffffff"] }];
  const allowed = new Set(sets.flatMap(x => x.colors.map(h => { const v = parseInt(h.slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255].join(); })));
  for (const style of ["classic", "calm", "party", "chase"]) {
    const r = build(TL, "produced", 2, { sets, style });
    assert.ok(valid(TL, r.cues));
    for (const c of r.cues) {
      for (const l of looks(c)) for (const col of l.col || []) assert.ok(allowed.has(col.join()), `${style}: ${col} isn't from the sets`);
      assert.ok(sets.some(x => x.name === c.cset?.name), "the set is kept");
    }
    assert.deepEqual([...new Set(r.cues.map(c => c.cset.name))].sort(), ["Ocean", "Team"]);
    // a kind of section keeps its set
    for (const [a, b] of [["Chorus 1", "Chorus 3"], ["Verse 1", "Verse 2"]]) {
      const setIn = name => { const s = secAt(r, name); return r.cues.find(c => c.controllerId !== ALL_LANE && c.at >= s.at && c.at < s.end).cset.name; };
      assert.equal(setIn(a), setIn(b), `${style}: ${a} and ${b}`);
    }
  }
});

test("produced without stems, notes or chords: parts of the mix by size; without hits or loudness: on the beat", async () => {
  const plain = { ...TL, stems: null, notes: null, chords: null, hits: { kick: TL.hits.kick, snare: TL.hits.snare, hat: TL.hits.hat, accent: TL.hits.accent } };
  const r = autoBuild({ tl: plain, lanes: LANES, feel: "produced", seed: 1 });
  assert.equal(r.feel, "produced");
  assert.ok(valid(plain, r.cues));
  assert.ok(r.cues.every(c => looks(c).every(l => l.fx !== "notes" && l.fx !== "chord")), "no notes or chords to draw");
  assert.deepEqual(r.parts, { c_roof: "song", c_tree: "song", c_arch: "song", c_bush: "song" });
  const ofRoof = r.cues.filter(c => c.controllerId === "c_roof"), ofTree = r.cues.filter(c => c.controllerId === "c_tree");
  assert.ok(ofRoof.every(c => looks(c).some(l => l.fx === "level" || l.fx === "wave")), "the biggest leads on the loudness");
  assert.ok(r.cues.filter(c => c.controllerId === "c_arch").every(c => looks(c).some(l => l.src === "kick")), "the next one on the kick");
  assert.ok(ofTree.every(c => looks(c).some(l => l.src === "snare" || l.src === "hat")) || ofTree.every(c => looks(c).some(l => l.fx === "sparkle")), "the others on the snare and hi-hats");
  for (const name of ["Intro", "Bridge"]) { const s = secAt(r, name); assert.equal(coversAt(r.cues, "c_arch", s.at + 3000).length, 0, `no drums in the ${name}: the kick's lights rest`); }
  assert.deepEqual(secAt(r, "Chorus 1").group, secAt(r, "Chorus 3").group, "the choruses found alike from loudness alone");
  const m = await measureShow(plain, r.cues, { lanes: LANES, fps: 20 });
  assert.ok(m.onEventsBy.kick > 0.9 && m.dark > 0.15, `still on the drums (${m.onEventsBy.kick}), still rests (${m.dark})`);
  // nothing but the beat grid and the section names
  const bare = { durationMs: TL.durationMs, bpm: 120, beatOffsetMs: OFF, downbeat: 0, groups: [], cues: [], sections: TL.sections };
  const b = autoBuild({ tl: bare, lanes: IDS, feel: "produced", seed: 1 });
  assert.ok(valid(bare, b.cues) && b.cues.length > 10);
  assert.equal(secAt(b, "Chorus 1").group, secAt(b, "Chorus 2").group, "alike by name");
  assert.notEqual(secAt(b, "Chorus 1").group, secAt(b, "Verse 1").group);
  // a single controller still plays the kick
  const one = autoBuild({ tl: plain, lanes: ["c_roof"], feel: "produced", seed: 1 });
  assert.ok(valid(plain, one.cues) && one.cues.some(c => looks(c).some(l => l.src === "kick")));
});
