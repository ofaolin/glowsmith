// Auto-build, the Director: produces a timeline show from the song, made of Glowsmith's own effects
// (music-fx.js) on your props (show-props.js: the runs and sections of your layouts; a controller without
// any is one prop). Pure (no DOM): the editor calls it and adds the cues as one undoable change.
// Deterministic per seed: "Try another" (seed + 1) casts and colors it anew.
//
//   const { cues, sections, cast } = autoBuild({ tl, outputs: [{ controllerId, leds }], positions, seed,
//     from, to, options: { intensity, movement, colors }, sets: [{ name, colors: ["#rrggbb", …] }] });
//
// positions: housePositions(…) (house-map.js; slices in show order when omitted). options: PRODUCE_OPTIONS.
//
// How it directs, slot by slot (a phrase of 4 bars; 8 or 2 by Movement; split at a vocal entrance):
//   features  the music as rhythm (kick, snare, hats), bass line, lead melody (the vocals' notes, else the
//             busiest melodic instrument), a second melody, harmony (chords) and loudness: from the separated
//             instruments when there are any, else from the mix
//   casting   one prop (or a mirrored pair) has the spotlight and plays the lead; others carry the drums, the
//             bass, a second line. The spotlight moves every slot, far from where it was, to the prop whose turn
//             it is: big moments on big props, intimate ones on small. Quiet parts light 1-3 props (Intensity),
//             the rest dark; loud parts light everything (a chord-colored floor on each controller's lane, under
//             the cast props: a prop's own cue wins on its LEDs)
//   moments   a build sweeps across the house on "all", faster and brighter; the beat before a drop is dark; the
//             drop opens with an impact from the centre; a drum fill into a new section runs across the house;
//             call and response between mirrored props (similar height, opposite sides)
//   repeats   alike sections (groupSections) echo the first one's casting and looks, and grow: more props, an
//             accent layer, then a sweep
import { ALL_LANE, energyAt, keyValue, TL_LIMITS } from "./show-timeline.js";
import { propInfo } from "./show-props.js";
import { housePositions } from "./house-map.js";

/** the production's options, for the editor's dialog: [{ key, name, tip, def, choices: [[value, name, tip]] }] */
export const PRODUCE_OPTIONS = [
  { key: "intensity", name: "Intensity", def: "balanced", tip: "How much flashing, and how many props light up in the quiet parts",
    choices: [["calm", "Calm", "Soft swells, no flashing; one prop in quiet parts"], ["balanced", "Balanced", "Hits on the drums; two props in quiet parts"], ["wild", "Wild", "Full flashes, drum fills, more props lit"]] },
  { key: "movement", name: "Movement", def: "lively", tip: "How often the spotlight moves to another prop",
    choices: [["steady", "Steady", "Every 8 bars"], ["lively", "Lively", "Every 4 bars"], ["restless", "Restless", "Every 2 bars"]] },
  { key: "colors", name: "Colors", def: "song", tip: "From the song: colors that change with its chords and parts. My color sets: only their colors, the parts taking turns",
    choices: [["song", "From the song", ""], ["sets", "My color sets", ""]] },
];
export const PRODUCE_DEFAULTS = Object.fromEntries(PRODUCE_OPTIONS.map(o => [o.key, o.def]));

// quiet / mid: how many props light up at most; high: how many carry the drums; kick: how much of a prop flashes
const INTENSITY = {
  calm: { quiet: 1, mid: 2, high: 1, kick: 35, snare: false, hat: 25, decay: 2, fills: false, accents: false, flash: false, floorsMid: 0, pulse: false, pair: 0.25, support: 0.75 },
  balanced: { quiet: 2, mid: 3, high: 2, kick: 80, snare: true, hat: 40, decay: 1, fills: true, accents: true, flash: true, floorsMid: 1, pulse: false, pair: 0.45, support: 0.9 },
  wild: { quiet: 3, mid: 4, high: 3, kick: 100, snare: true, hat: 60, decay: 0.8, fills: true, accents: true, flash: true, floorsMid: 2, pulse: true, pair: 0.6, support: 1 },
};
// bars per slot (how long the spotlight stays), and for how many slots a prop keeps a supporting part
const MOVEMENT = { steady: { bars: 8, hold: 2 }, lively: { bars: 4, hold: 2 }, restless: { bars: 2, hold: 2 } };

const MELODY = ["vocals", "guitar", "piano", "other"];
const HIT_OF = { vocals: "vocal", guitar: "guitar", piano: "piano", other: "other", bass: "bassnote" };
const LEVEL_OF = { vocals: "vocals", drums: "drums", bass: "bassline", guitar: "guitar", piano: "piano", other: "other" };
const SUPPORT = { low: 130, mid: 150, high: 170 };

// "From the song": palettes that go together, per part of the song (cool quiet parts, warm verses, bright choruses)
const SCHEMES = [
  { mood: "warm", low: ["#2a3cff", "#7a2cff", "#00a6c8"], mid: ["#ff8a1e", "#ffc46b", "#ff3d6e"], high: ["#ff2a1a", "#ffb000", "#ff2bd6", "#fff1d6"], accent: "#ffffff" },
  { mood: "warm", low: ["#3a1cff", "#9b2cff", "#ff3d8b"], mid: ["#ff6a1a", "#ff2f7a", "#ffb347"], high: ["#ff1f1f", "#ff8c00", "#ffd200", "#ffffff"], accent: "#fff4e0" },
  { mood: "warm", low: ["#ffb46b", "#c40018", "#0b8a2a"], mid: ["#e0001b", "#0fa83a", "#ffc88a"], high: ["#ff0018", "#00c83c", "#ffd200", "#ffffff"], accent: "#fff4e0" },
  { mood: "cool", low: ["#00b3a4", "#1846ff", "#00664f"], mid: ["#2ee86a", "#00d5ff", "#8a5cff"], high: ["#ff2bd6", "#00e5ff", "#c6ff1a", "#ffffff"], accent: "#ffffff" },
  { mood: "cool", low: ["#2a5cff", "#9ec9ff", "#1a1a8c"], mid: ["#bfe3ff", "#00c8ff", "#6a7dff"], high: ["#ffffff", "#7fd4ff", "#8a5cff", "#00e5ff"], accent: "#ffffff" },
  { mood: "cool", low: ["#5a00ff", "#00b8ff", "#ff007a"], mid: ["#ff00c8", "#00ffd5", "#7a5cff"], high: ["#ff0090", "#00ffea", "#ffe600", "#ffffff"], accent: "#ffffff" },
];

function rng(seed) {   // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hexRgb = h => { const v = parseInt(h.slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255]; };
const rgbHex = c => "#" + c.map(v => v.toString(16).padStart(2, "0")).join("");
const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const rotC = (cs, k) => cs.map((_, i) => cs[(((i + k) % cs.length) + cs.length) % cs.length]);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
// how many events (ms, or [ms, …]) of a sorted list fall in [a, b)
function count(arr, a, b) {
  if (!arr?.length) return 0;
  const f = x => { let l = 0, h = arr.length; while (l < h) { const m = (l + h) >> 1; if ((arr[m][0] ?? arr[m]) < x) l = m + 1; else h = m; } return l; };
  return f(b) - f(a);
}

/** → { cues, sections: [{ at, end, name, tier, group, drop }], cast: [{ at, end, tier, mode, focus, lit, echo }], stage } */
export function autoBuild(opts = {}) {
  const tl = opts.tl, seed = opts.seed ?? 1;
  const outputs = (opts.outputs || (opts.lanes || []).map(l => typeof l === "string" ? { controllerId: l, leds: 60 } : { controllerId: l.id, leds: l.leds || 60 }))
    .filter(x => x && typeof x.controllerId === "string" && x.leds > 0);
  const sets = (opts.sets || []).map(x => ({ name: String(x.name || "Colors").slice(0, 80), colors: (x.colors || []).map(c => String(c).toLowerCase()).filter(c => /^#[0-9a-f]{6}$/.test(c)).slice(0, 12) })).filter(x => x.colors.length);
  const o = { ...PRODUCE_DEFAULTS, colors: sets.length ? "sets" : "song", ...(opts.options || {}) };
  const INT = INTENSITY[o.intensity] || INTENSITY.balanced, MOV = MOVEMENT[o.movement] || MOVEMENT.lively;
  const useSets = o.colors === "sets" && sets.length > 0;
  const from = Math.max(0, opts.from ?? 0), to = Math.min(tl.durationMs, opts.to ?? tl.durationMs);
  const rand = rng(Math.imul(seed, 2654435761) ^ 0x5bd1e995);
  const pick = list => list[Math.floor(rand() * list.length)];
  const empty = { cues: [], sections: [], cast: [], stage: [] };
  if (!outputs.length || !(tl.durationMs > 0)) return empty;
  const positions = opts.positions || housePositions({ outputs });

  // ---- the song: the beat grid (a nominal one without), what's in it
  const grid = tl.bpm > 0, B = grid ? 60000 / tl.bpm : 500, BAR = 4 * B;
  const bar0 = grid ? (tl.beatOffsetMs || 0) + (tl.downbeat || 0) * B : 0;
  const hits = tl.hits || {}, hitsOf = k => (hits[k]?.length ? hits[k] : null);
  const notesOf = k => (Array.isArray(tl.notes?.[k]) && tl.notes[k].length ? tl.notes[k] : null);
  const stems = new Set(Object.keys(tl.stems?.level || {}));
  const chords = Array.isArray(tl.chords) && tl.chords.length ? tl.chords : null;
  const hasEnergy = !!tl.energy;
  const knowsParts = stems.size > 0 || !!tl.notes;
  // an event source a look can follow: the song's hits, else the beat grid's (alt), else nothing
  const ev = (k, alt = null) => hitsOf(k) ? k : grid && alt ? alt : null;
  const meanE = (src, a, b) => { let s = 0, c = 0; for (let t = a; t < b; t += 100) { s += energyAt(tl, t, src); c++; } return c ? s / c : 0; };

  // ---- the stage: every prop (a controller without props is one), its size, place and mirror image
  const units = stageOf(tl, outputs, positions);
  const byId = new Map(units.map(u => [u.id, u]));
  const AX = clamp(positions.aspect || 1, 1, 2.5);
  const dist = (u, p) => p ? Math.hypot((u.cx - p.cx) * AX, u.cy - p.cy) / Math.hypot(AX, 1) : 0.5;
  const centre = ids => { const us = ids.map(i => byId.get(i)).filter(Boolean); return us.length ? { cx: us.reduce((s, u) => s + u.cx, 0) / us.length, cy: us.reduce((s, u) => s + u.cy, 0) / us.length } : null; };
  const overlaps = (a, b) => a.id === b.id || (a.ctl === b.ctl && a.ranges.some(([x, y]) => b.ranges.some(([p, q]) => x < q && p < y)));
  const pairs = units.filter(u => u.mirror && u.cx < byId.get(u.mirror).cx).map(u => [u, byId.get(u.mirror)]);
  const ctlIds = outputs.map(x => x.controllerId);

  // ---- sections: snapped to bars, their tiers, drops and groups of alike sections
  const snapBar = t => grid ? Math.max(0, bar0 + Math.round((t - bar0) / BAR) * BAR) : t;
  const marks = (tl.sections?.length ? tl.sections : [{ at: 0, name: "Song" }]).filter(s => s.at < tl.durationMs).sort((a, b) => a.at - b.at);
  const secs = marks.map((s, i) => ({ at: i ? snapBar(s.at) : 0, end: i < marks.length - 1 ? snapBar(marks[i + 1].at) : tl.durationMs, name: s.name || "" })).filter(s => s.end - s.at >= B);
  if (!secs.length) secs.push({ at: 0, end: tl.durationMs, name: "Song" });
  for (let i = 1; i < secs.length; i++) secs[i].at = secs[i - 1].end;
  for (const s of secs) s.energy = hasEnergy ? meanE("level", s.at, s.end) : 0.5;
  const sorted = secs.map(s => s.energy).sort((a, b) => a - b);
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0.5;
  const hi = q(0.67), lo = q(0.34);
  for (const s of secs) {
    const nm = s.name.toLowerCase();
    s.tier = /chorus|drop/.test(nm) ? "high" : /intro|outro|break/.test(nm) ? "low" : /build/.test(nm) ? "mid"
      : !hasEnergy || secs.length < 3 ? "mid" : s.energy >= hi ? "high" : s.energy <= lo ? "low" : "mid";
  }
  secs.forEach((s, i) => { s.drop = s.tier === "high" && i > 0 && secs[i - 1].tier !== "high"; });
  groupSections(tl, secs, chords, stems, hasEnergy);

  // ---- colors: a palette per group of alike sections (the song's scheme by tier, or your sets in turn)
  const minorShare = chords ? chords.filter(c => c[2]).length / chords.length : 0.5;
  const moods = chords ? (minorShare > 0.55 ? ["cool", "cool", "warm"] : ["warm", "warm", "cool"]) : ["warm", "cool"];
  const schemes = SCHEMES.filter(s => s.mood === moods[Math.floor(rand() * moods.length)]);
  const scheme = schemes[Math.floor(rand() * schemes.length)];
  const palShift = Math.floor(rand() * 8);
  const dedupe = cs => cs.filter((c, i) => (c[0] | c[1] | c[2]) && cs.findIndex(d => d.join() === c.join()) === i);
  const setPal = x => { const cols = dedupe(x.colors.map(hexRgb)).slice(0, 8); return { cols: cols.length ? cols : [[255, 255, 255]], accent: cols.slice().sort((a, b) => lum(b) - lum(a))[0] || [255, 255, 255], set: x }; };
  const palOf = s => useSets ? setPal(sets[(s.group + palShift) % sets.length])
    : { cols: rotC(scheme[s.tier].map(hexRgb), s.group + palShift), accent: hexRgb(scheme.accent), set: null };
  const impact = useSets ? (() => { const all = sets.map(setPal).sort((a, b) => lum(b.accent) - lum(a.accent)); return { col: all[0].accent, set: all[0].set }; })() : { col: [255, 255, 255], set: null };
  const csetOf = pal => pal.set ? { cset: { name: pal.set.name, colors: pal.set.colors.slice() } } : {};

  // each group's signature, drawn once so its repeats look alike (seeded: "Try another")
  const sigs = [];
  for (const s of secs) if (!sigs[s.group]) sigs[s.group] = {
    width: 8 + Math.floor(rand() * 10), pitchColor: rand() < 0.5 ? 1 : 0, snare: rand() < 0.5 ? "ripple" : "chase",
    sweep: pick(["forward", "pingpong", "back"]), impact: rand() < 0.5 ? "out" : "ripple", mixLook: rand() < 0.5 ? "level" : "wave",
    rot: Math.floor(rand() * 8), callFirst: rand() < 0.5,
  };

  // ---- the music in [a, b): who plays the lead, a second line, drums, bass; silence
  const playing = (k, a, b) => {
    const list = notesOf(k) || hitsOf(HIT_OF[k]), beats = Math.max(1, (b - a) / B);
    const n = count(list, a, b) / beats, lv = stems.has(k) ? meanE(LEVEL_OF[k], a, b) : 0;
    return { v: 0.6 * Math.min(1, n) + 0.8 * lv, on: !!(list || stems.has(k)) && (n >= 0.12 || lv >= 0.06) };
  };
  const features = (a, b, tier) => {
    const mel = MELODY.map(k => ({ k, ...playing(k, a, b) })).filter(x => x.on).sort((x, y) => y.v * (y.k === "vocals" ? 1.4 : 1) - x.v * (x.k === "vocals" ? 1.4 : 1));
    const beats = Math.max(1, (b - a) / B);
    const drumHits = (count(hits.kick, a, b) + count(hits.snare, a, b)) / beats;
    const drums = hitsOf("kick") || hitsOf("snare") ? drumHits >= 0.2 : stems.has("drums") ? meanE("drums", a, b) >= 0.06 : grid && tier !== "low";
    const bass = notesOf("bass") || hitsOf("bassnote") || stems.has("bass") ? playing("bass", a, b).on : hasEnergy ? tier !== "low" && meanE("bass", a, b) > 0.25 : tier !== "low";
    const lv = hasEnergy ? meanE("level", a, b) : 0.5;
    const rest = !mel.length && !drums && !bass && (hasEnergy ? lv < 0.05 : knowsParts);
    return { lead: mel[0]?.k || null, second: mel[1]?.k || null, drums, bass, rest };
  };
  // a vocal entrance in [a, b): the first sung note after a bar or more of silence (the spotlight moves there)
  const vocalTimes = notesOf("vocals")?.map(n => n[0]) || hitsOf("vocal") || [];
  const entrance = (a, b) => {
    for (let i = 0; i < vocalTimes.length; i++) {
      const t = vocalTimes[i];
      if (t < a + BAR) continue;
      if (t > b - BAR) break;
      if (!i || t - vocalTimes[i - 1] >= BAR) return snapBar(t);
    }
    return null;
  };

  // ---- the looks: layers of Glowsmith's own effects (≤ 4 per cue)
  const look = layers => { const ls = layers.filter(Boolean).slice(0, 4); return { gs: ls.length === 1 ? ls[0] : { fx: "stack", layers: ls } }; };
  const c1 = (cols, i) => [cols[i % cols.length]];
  const leadLayers = (lead, tier, sig, cols, u) => {
    const width = clamp(Math.round(sig.width + (1 - u.size) * 18 + (tier === "high" ? 6 : 0)), 4, 60);
    // the notes over a steady base (the chords' colors): each note's attack stands out, and the prop reads as lit
    if (lead && notesOf(lead)) return [
      { fx: "notes", src: lead, col: cols, width, decay: tier === "low" ? 800 : 450, pitchColor: sig.pitchColor },
      chords ? { fx: "chord", col: cols, floor: tier === "low" ? 20 : 28, fade: 300 } : { fx: "glow", src: "level", col: c1(cols, 1), amount: 40, floor: 10, release: 800 },
    ];
    if (lead) return [
      { fx: "glow", src: stems.has(lead) ? LEVEL_OF[lead] : "level", col: cols, amount: 90, floor: 14, release: 350 },
      hitsOf(HIT_OF[lead]) ? { fx: "hits", src: HIT_OF[lead], style: "sparkle", col: c1(cols, 1), decay: 300, amount: 60 } : null,
    ];
    // the mix: its loudness across the prop, sparkles on the highs
    return tier === "low" ? [{ fx: "wave", src: "level", col: cols, every: 16, amount: 70, floor: 20 }]
      : [sig.mixLook === "level" ? { fx: "level", src: "level", col: cols, mirror: 1, gain: 150 } : { fx: "wave", src: "level", col: cols, every: 8, amount: 80, floor: 20 },
        hasEnergy ? { fx: "sparkle", src: "treble", col: c1(cols, 2), density: tier === "high" ? 45 : 25, decay: 220 } : null];
  };
  const rhythmLayers = (tier, sig, cols) => {
    const kick = ev("kick", "beat"), snare = ev("snare", "half");
    const L = [
      kick ? { fx: "hits", src: kick, style: "fill", col: c1(cols, 0), decay: Math.round((tier === "low" ? 300 : 220) * INT.decay), amount: tier === "low" ? Math.min(50, INT.kick) : INT.kick } : null,
      tier !== "low" && snare ? (INT.snare ? { fx: "hits", src: snare, style: sig.snare, col: c1(cols, 1), decay: 320, amount: 100 } : { fx: "hits", src: snare, style: "sparkle", col: c1(cols, 1), decay: 500, amount: 50 }) : null,
      hitsOf("hat") ? { fx: "hits", src: "hat", style: "sparkle", col: c1(cols, 2), decay: 140, amount: INT.hat } : null,
    ].filter(Boolean);
    return L.length ? L : [{ fx: "sparkle", src: "treble", col: cols, density: 40, decay: 260 }];
  };
  const bassLayers = (tier, cols) => notesOf("bass")
    ? [{ fx: "notes", src: "bass", col: cols, width: 36, decay: 260, pitchColor: 0 },
      ev("bassnote") ? { fx: "hits", src: "bassnote", style: "fill", col: c1(cols, 1), decay: 160, amount: INT.flash ? 35 : 20 } : null]
    : stems.has("bass") ? [{ fx: "glow", src: "bassline", col: cols, amount: 100, floor: 0, release: 250 },
      hitsOf("bassnote") ? { fx: "hits", src: "bassnote", style: "fill", col: c1(cols, 1), decay: 200, amount: INT.flash ? 60 : 30 } : null]
    : [{ fx: "glow", src: hasEnergy ? "bass" : "level", col: cols, amount: 100, floor: 0, release: 250 },
      ev("kick") ? { fx: "hits", src: "kick", style: "fill", col: c1(cols, 1), decay: 200, amount: INT.flash ? 40 : 25 } : null];
  const secondLayers = (second, cols) => second && notesOf(second) ? [{ fx: "notes", src: second, col: cols, width: 10, decay: 700, pitchColor: 1 }]
    : second && stems.has(second) ? [{ fx: "glow", src: LEVEL_OF[second], col: cols, amount: 100, floor: 0, release: 400 }]
    : chords ? [{ fx: "chord", col: cols, floor: 60, fade: 300 }] : [{ fx: "wave", src: "level", col: cols, every: 16, amount: 60, floor: 10 }];
  const floorLook = (tier, pal) => {
    const base = chords ? { fx: "chord", col: pal.cols, floor: { low: 14, mid: 18, high: 26 }[tier], fade: 300 }
      : { fx: "glow", src: "level", col: pal.cols, amount: 50, floor: 6, release: 600 };
    const kick = ev("kick", "beat");
    return { layers: [base, tier === "high" && INT.pulse && kick ? { fx: "hits", src: kick, style: "fill", col: [pal.cols[0]], decay: 200, amount: 30 }
      : tier === "high" && hasEnergy ? { fx: "sparkle", src: "treble", col: [pal.accent], density: 15, decay: 300 } : null], bri: chords ? 255 : 70 };
  };

  // ---- cues
  const cues = [];
  let seq = 0;
  const id = () => "q_" + (seed % 1296).toString(36) + "d" + (seq++).toString(36);
  const add = (lane, a, b, state, extra = {}) => {
    a = Math.round(a); b = Math.round(Math.min(b, tl.durationMs));
    if (b - a < TL_LIMITS.minDurMs) return null;
    const c = { id: id(), controllerId: lane, at: a, dur: b - a, state, bri: 255, beat: null, fadeIn: 0, fadeOut: 0, ...extra };
    if (c.keys) for (const k of Object.keys(c.keys)) c.keys[k] = c.keys[k].map(p => [clamp(Math.round(p[0]), 0, c.dur), p[1]]);   // whole ms, inside the cue
    cues.push(c);
    return c;
  };
  const songEnd = tl.durationMs;
  const fades = (a, b) => ({ fadeIn: a <= 1 ? Math.min(Math.round(2 * BAR), Math.round((b - a) / 2)) : 0, fadeOut: b >= songEnd - 1 ? Math.min(Math.round(4 * BAR), Math.round((b - a) / 2)) : 0 });

  // ---- casting
  const last = new Map();   // unit id → the slot it last had the spotlight
  let prevFocus = [], slotNo = 0, sup = [];   // sup: [{ role, id, age }]
  const sizeTarget = { low: 0.15, mid: 0.5, high: 0.95 };
  // big moments on the bigger half of the props, quiet ones on the smaller 60 %
  const bySize = units.map(u => u.size).sort((a, b) => a - b), nU = bySize.length;
  const fits = (u, tier) => tier === "high" ? u.size >= bySize[Math.floor((nU - 1) * 0.5)] - 1e-9 : tier === "low" ? u.size <= bySize[Math.ceil((nU - 1) * 0.6)] + 1e-9 : true;
  // whose turn it is: the longer since a prop had the spotlight, the more it's due; never yet: more so as the song goes on
  let progress = 0;
  const recency = u => last.has(u.id) ? Math.min(1, (slotNo - last.get(u.id)) / Math.max(2, units.length)) : 1.6 + 1.5 * progress;
  const focusScore = (u, tier, pc, held) => {
    if (held.has(u.id) && units.length > 1) return -Infinity;
    const near = prevFocus.some(p => byId.get(p) && overlaps(u, byId.get(p))) ? 0.7 : 0;
    return 1.3 * (1 - Math.abs(u.size - sizeTarget[tier])) - (fits(u, tier) ? 0 : 3) + 2 * recency(u) + 0.9 * dist(u, pc) - near + 0.45 * rand();
  };
  const pickFocus = (tier, mode) => {
    const pc = centre(prevFocus), held = new Set(prevFocus);
    if (mode !== "solo") {
      const scored = pairs.map(([a, b]) => ({ p: [a, b], s: (focusScore(a, tier, pc, held) + focusScore(b, tier, pc, held)) / 2 + 0.3 })).filter(x => x.s > -Infinity).sort((x, y) => y.s - x.s);
      if (scored.length) return scored[0].p.map(u => u.id);
    }
    const best = units.map(u => ({ u, s: focusScore(u, tier, pc, held) })).filter(x => x.s > -Infinity).sort((x, y) => y.s - x.s)[0];
    return [best ? best.u.id : units[0].id];
  };
  // a supporting part: drums on a mid-sized prop away from the spotlight, the bass low in the house
  const pickSupport = (role, taken, pc) => {
    const free = units.filter(u => !taken.some(t => overlaps(u, byId.get(t))));
    if (!free.length) return null;
    const keep = sup.find(x => x.role === role && x.age < MOV.hold && free.some(u => u.id === x.id) && !taken.includes(x.id));
    if (keep) return keep.id;
    const score = u => role === "bass" ? 1.2 * u.cy + 0.6 * (1 - Math.abs(u.size - 0.5)) + 0.5 * dist(u, pc) + 0.4 * rand()
      : role === "second" ? 0.8 * (1 - Math.abs(u.size - 0.35)) + 0.8 * dist(u, pc) + 0.4 * rand()
      : 1.0 * (1 - Math.abs(u.size - 0.6)) + 0.9 * dist(u, pc) + 0.4 * rand();
    return free.map(u => ({ u, s: score(u) })).sort((a, b) => b.s - a.s)[0].u.id;
  };
  const supportRoles = (tier, f, nFocus, grow) => {
    const roles = tier === "low"
      ? [f.bass && "bass", f.drums && "rhythm", "second", "second"]
      : tier === "mid" ? [f.drums && "rhythm", f.bass && "bass", f.second && "second", f.drums && "rhythm"]
      : [...Array.from({ length: INT.high }, () => f.drums && "rhythm"), f.bass && "bass", f.second && "second"];
    const want = tier === "low" ? INT.quiet - nFocus : tier === "mid" ? INT.mid - nFocus + grow : INT.high + 2 + grow;
    return roles.filter(Boolean).slice(0, Math.max(0, want));
  };

  const cast = [];
  const patterns = new Map();   // group → the casting of its first time, slot by slot
  const reps = new Map();
  secs.forEach((s, si) => {
    const r = reps.get(s.group) || 0; reps.set(s.group, r + 1);
    const sig = sigs[s.group], pal = palOf(s), tier = s.tier, next = secs[si + 1];
    // the build into the next drop (its last 1-4 bars), then a beat of dark
    const buildBars = next?.drop && grid ? clamp(Math.floor((s.end - s.at) / BAR / 4), 1, 4) : 0;
    const dark = next?.drop ? s.end - B : s.end;
    const buildAt = buildBars ? Math.max(s.at, s.end - buildBars * BAR) : dark;
    // a drum fill into a new (not dropping) section: the last bar runs across the house
    const fillAt = (() => {
      if (!next || next.drop || buildBars || !INT.fills || !grid || s.end - s.at < 3 * BAR) return null;
      const t = s.end - BAR, perBar = (count(hits.kick, s.at, t) + count(hits.snare, s.at, t)) / Math.max(1, (t - s.at) / BAR);
      const inFill = count(hits.kick, t, s.end) + count(hits.snare, t, s.end) + count(hits.hat, t, s.end) / 4;
      const busy = perBar > 0 && inFill >= 1.4 * perBar, accent = count(hits.accent, t - B, s.end + B) > 0;
      return (busy || accent || (hasEnergy && next.energy - s.energy > 0.08)) && (tier !== "low" || next.tier !== "low") ? t : null;
    })();
    const startAt = s.drop ? s.at + 2 * B : s.at;
    const endAt = Math.min(buildAt, fillAt ?? Infinity, dark);
    // slots: every MOV.bars bars from the section's first bar (the song's first takes the pickup); a short tail joins the last
    const len = MOV.bars * BAR, anchor = si === 0 ? ((bar0 % BAR) + BAR) % BAR : s.at;
    const bounds = [startAt];
    for (let t = anchor + len; t < endAt - Math.min(2 * BAR, len / 2) + 1; t += len) if (t > startAt + BAR - 1) bounds.push(t);
    bounds.push(endAt);
    const slots = [];
    for (let k = 0; k < bounds.length - 1; k++) {
      const a = bounds[k], b = bounds[k + 1];
      if (b - a < B) continue;
      const e = entrance(a, b);
      if (e !== null && e - a >= BAR && b - e >= BAR) slots.push([a, e], [e, b]); else slots.push([a, b]);
    }
    const pattern = r ? patterns.get(s.group) || [] : [];
    if (!r) patterns.set(s.group, pattern);
    const accentSrc = count(hits.accent, s.at, s.end) >= (s.end - s.at) / BAR / 8 ? "accent" : grid ? "bar" : null;
    const grow = r && tier !== "low" ? 1 : 0;
    let swapped = false;
    slots.forEach(([a, b], k) => {
      progress = a / tl.durationMs;
      const f = features(a, b, tier);
      if (f.rest && !(si === 0 && k === 0)) { cast.push({ at: a, end: b, tier, mode: "rest", focus: [], lit: [], echo: !!r }); if (!r) pattern[k] = null; return; }
      // the spotlight: echo the first time's (moved to its mirror image if it would stay put), or cast anew
      const echo = r ? pattern[k] : null;
      let mode, focus;
      if (echo) {
        mode = echo.mode;
        focus = echo.focus.map(fid => {
          if (!prevFocus.includes(fid)) return fid;
          const m = byId.get(fid)?.mirror;
          return m && !prevFocus.includes(m) ? m : null;
        });
        if (focus.some(x => !x)) { mode = "solo"; focus = pickFocus(tier, "solo"); }
        // a prop that hasn't had the spotlight yet takes one of the echo's (once a section, not its opening): alike, not identical
        const due = units.filter(u => !last.has(u.id) && fits(u, tier) && !prevFocus.includes(u.id));
        if (due.length && mode === "solo" && !swapped && (k > 0 || slots.length === 1)) {
          const was = byId.get(focus[0]), u = due.sort((x, y) => Math.abs(x.size - was.size) - Math.abs(y.size - was.size) || x.cx - y.cx)[0];
          if (Math.abs(u.size - was.size) <= 0.3) { focus = [u.id]; swapped = true; }
        }
      } else {
        mode = tier === "high" && pairs.length && rand() < INT.pair ? "pair" : tier === "mid" && pairs.length && f.lead && rand() < 0.35 ? "call" : "solo";
        focus = pickFocus(tier, mode);
        if (focus.length < 2) mode = "solo";
      }
      for (const x of focus) last.set(x, slotNo);
      // the supporting parts (kept a while: the eye follows the spotlight, not every prop changing)
      const roles = supportRoles(tier, f, focus.length, grow);
      const taken = focus.slice(), pc = centre(focus), mine = [];
      const want = echo ? [...(echo.sup || []).filter(x => roles.includes(x.role)), ...roles.slice((echo.sup || []).length).map(role => ({ role }))] : roles.map(role => ({ role }));
      for (const w of want) {
        const uid = w.id && !taken.some(t => overlaps(byId.get(w.id), byId.get(t))) ? w.id : pickSupport(w.role, taken, pc);
        if (!uid) continue;
        taken.push(uid);
        mine.push({ role: w.role, id: uid, age: (sup.find(x => x.id === uid && x.role === w.role)?.age ?? -1) + 1 });
      }
      sup = mine;
      if (!r) pattern[k] = { mode, focus: focus.slice(), sup: mine.map(({ role, id }) => ({ role, id })) };
      const fd = fades(a, b), cs = csetOf(pal);
      // the spotlight: the lead (a call and response trades it bar by bar)
      const growth = [
        r >= 1 && tier !== "low" && INT.accents && accentSrc ? { fx: "hits", src: accentSrc, style: "sparkle", col: [pal.accent], decay: 500, amount: 70 } : null,
        r >= 2 && tier !== "low" ? { fx: "sweep", axis: "x", every: 4, style: sig.sweep, width: 16, tail: 40, col: pal.cols.slice(0, 8) } : null,
      ].filter(Boolean);
      focus.forEach((fid, j) => {
        const u = byId.get(fid), cols = rotC(pal.cols, sig.rot + k + j * 2);
        const lead = leadLayers(f.lead, tier, sig, cols, u);
        const extra = { ...cs, ...fd };
        if (mode === "call") {
          const on = (j === 0) === sig.callFirst, keys = [];
          for (let t = 0, n = 0; t < b - a - 1 && keys.length < 60; t += BAR, n++) { const v = (n % 2 === 0) === on ? 255 : 40; keys.push([Math.round(t), v], [Math.round(Math.min(b - a, t + BAR) - 1), v]); }
          extra.keys = { bri: keys };
        }
        add(fid, a, b, look([...lead.slice(0, 4 - growth.length), ...growth]), extra);
      });
      for (const x of mine) {
        const u = byId.get(x.id), cols = rotC(pal.cols, sig.rot + (x.role === "bass" ? 2 : x.role === "second" ? 3 : 1));
        const layers = x.role === "bass" ? bassLayers(tier, cols) : x.role === "second" ? secondLayers(f.second, cols) : rhythmLayers(tier, sig, cols);
        add(u.id, a, b, look(layers), { bri: Math.round(SUPPORT[tier] * INT.support), ...cs, ...fd });
      }
      // the floor under it all: dim chord colors on the controllers' lanes (a prop's own cue wins on its LEDs)
      const litCtl = new Set([...focus, ...mine.map(x => x.id)].map(x => byId.get(x).ctl));
      const floors = tier === "high" ? ctlIds : tier === "mid" ? (Math.min(2, INT.floorsMid + grow) === 2 ? ctlIds : INT.floorsMid + grow >= 1 ? ctlIds.filter(c => litCtl.has(c)) : []) : [];
      const fl = floorLook(tier, pal);
      for (const ctl of floors) if (!taken.includes(ctl)) add(ctl, a, b, look(fl.layers), { bri: fl.bri, ...cs, ...fd });
      cast.push({ at: Math.round(a), end: Math.round(b), tier, mode, focus: focus.slice(), lit: taken.slice(), echo: !!r, floors: floors.filter(c => !taken.includes(c)), lead: f.lead, parts: mine.map(x => x.role) });
      prevFocus = focus; slotNo++;
    });

    // a drum fill: a sweep across the house on every beat
    if (fillAt !== null) {
      add(ALL_LANE, fillAt, s.end, look([{ fx: "sweep", axis: "x", every: 1, style: "forward", width: 26, tail: 55, col: pal.cols.slice(0, 8) },
        ev("snare", "half") ? { fx: "hits", src: ev("snare", "half"), style: "fill", col: [pal.accent], decay: 160, amount: 35 } : null]), csetOf(pal));
      cast.push({ at: Math.round(fillAt), end: Math.round(s.end), tier, mode: "fill", focus: [], lit: [ALL_LANE], echo: !!r });
    }
    // the build: sweeps across the house every 4 → 2 → 1 beats, brighter and brighter; then a beat of dark
    if (buildBars) {
      const npal = palOf(next), stages = [4, 4, 2, 1].slice(4 - buildBars);
      const keyAt = t => Math.round(100 + 155 * (t - buildAt) / Math.max(1, dark - buildAt));
      for (let k = 0; k < stages.length;) {
        let j = k; while (j + 1 < stages.length && stages[j + 1] === stages[k]) j++;
        const a = buildAt + k * BAR, b = Math.min(dark, buildAt + (j + 1) * BAR), every = stages[k];
        if (b - a >= B / 2) add(ALL_LANE, a, b, look([
          { fx: "sweep", axis: "x", every, style: "forward", width: every === 1 ? 30 : 22, tail: 60, col: npal.cols.slice(0, 8) },
          INT.flash ? { fx: "hits", src: every === 1 ? "half" : ev("snare", "half"), style: "fill", col: c1(npal.cols, 1), decay: every === 1 ? 110 : 180, amount: every === 1 ? 45 : 30 } : null,
        ]), { keys: { bri: [[0, keyAt(a)], [Math.round(b - a), keyAt(b)]] }, ...csetOf(npal) });
        k = j + 1;
      }
      cast.push({ at: Math.round(buildAt), end: Math.round(dark), tier, mode: "build", focus: [], lit: [ALL_LANE], echo: !!r });
    }
    // the drop: an impact from the middle of the house out, everything at once
    if (s.drop) {
      add(ALL_LANE, s.at, s.at + 2 * B, look(sig.impact === "out" || !INT.flash || !grid
        ? [INT.flash && grid ? { fx: "hits", src: "bar", style: "fill", col: [impact.col], decay: 700, amount: 100 } : null, { fx: "sweep", axis: "radial", style: "out", every: 2, width: 40, tail: 70, col: pal.cols.slice(0, 8) }]
        : [{ fx: "hits", src: "bar", style: "ripple", axis: "radial", col: [impact.col], decay: 1000, amount: 100 }, { fx: "hits", src: "bar", style: "fill", col: [pal.cols[0]], decay: 450, amount: 100 }]),
      { ...csetOf(INT.flash && grid && impact.set ? { set: impact.set } : pal), _impact: true });
      cast.push({ at: Math.round(s.at), end: Math.round(s.at + 2 * B), tier, mode: "drop", focus: [], lit: [ALL_LANE], echo: !!r });
    }
  });

  // ---- clean-up: within [from, to), no cue shorter than a beat (impacts aside), alike neighbours merged
  const kept = [];
  for (const c of cues) {
    const a = Math.max(c.at, from), b = Math.min(c.at + c.dur, to);
    if (b - a < (c._impact || c.controllerId === ALL_LANE ? TL_LIMITS.minDurMs : B - 1)) continue;
    kept.push(clip(c, a, b));
  }
  const out = mergeCues(kept);
  for (const c of out) {
    delete c._impact;
    c.fadeIn = Math.min(c.fadeIn, Math.floor(c.dur / 2)); c.fadeOut = Math.min(c.fadeOut, Math.floor(c.dur / 2));
  }
  out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  if (out.length > TL_LIMITS.cues) out.length = TL_LIMITS.cues;
  return {
    cues: out,
    sections: secs.map(({ at, end, name, tier, group, drop }) => ({ at: Math.round(at), end: Math.round(end), name, tier, group, drop })),
    cast: cast.filter(x => x.end > from && x.at < to).sort((a, b) => a.at - b.at),
    stage: units.map(({ id, ctl, kind, leds, size, cx, cy, mirror }) => ({ id, controllerId: ctl, kind, leds, size, cx, cy, mirror })),
  };
}

// a cue cut to [a, b): its keys move with its start (the value at the cut is kept)
function clip(c, a, b) {
  if (a === c.at && b === c.at + c.dur) return c;
  const shift = a - c.at, x = { ...c, at: a, dur: b - a };
  if (shift) x.fadeIn = 0;
  if (b < c.at + c.dur) x.fadeOut = 0;
  if (c.keys) {
    x.keys = {};
    for (const [k, list] of Object.entries(c.keys)) {
      const inside = list.filter(p => p[0] > shift && p[0] < shift + x.dur).map(p => [p[0] - shift, p[1]]);
      x.keys[k] = [[0, keyValue(list, shift)], ...inside, [x.dur, keyValue(list, shift + x.dur)]].map(p => [Math.round(p[0]), typeof p[1] === "number" ? Math.round(p[1]) : p[1]]);
    }
  }
  return x;
}

/**
 * The stage: every prop of the show's controllers (tl.props), and each controller without props as one, with
 * where it is (propInfo), its size (0-1: LEDs and extent against the biggest) and its mirror image (similar
 * height and size, the other side of the house: call and response, symmetric moments).
 */
function stageOf(tl, outputs, positions) {
  const leds = new Map(outputs.map(o => [o.controllerId, o.leds]));
  const props = (tl.props || []).filter(p => leds.has(p.controllerId) && Array.isArray(p.ranges) && p.ranges.some(([a, b]) => a < leds.get(p.controllerId) && b > a));
  const withProps = new Set(props.map(p => p.controllerId));
  const lone = outputs.filter(o => !withProps.has(o.controllerId)).map(o => ({ id: o.controllerId, controllerId: o.controllerId, ranges: [[0, o.leds]], kind: "controller" }));
  const all = [...props.map(p => ({ ...p, ranges: p.ranges.map(([a, b]) => [a, Math.min(b, leds.get(p.controllerId))]).filter(([a, b]) => b > a) })), ...lone];
  const info = propInfo(all, positions);
  const AX = clamp(positions?.aspect || 1, 1, 2.5);
  const units = all.map((p, i) => ({ id: p.id, ctl: p.controllerId, kind: p.kind, ranges: p.ranges, leds: info[i].leds, cx: info[i].cx, cy: info[i].cy, ext: Math.hypot(info[i].w * AX, info[i].h), mirror: null }));
  const maxL = Math.max(1, ...units.map(u => u.leds)), maxE = Math.max(0, ...units.map(u => u.ext));
  for (const u of units) u.size = maxE > 0 ? 0.5 * u.leds / maxL + 0.5 * u.ext / maxE : u.leds / maxL;
  // mirrored pairs, best first: similar height, mirrored across the middle, alike in size, not the same LEDs
  const cand = [];
  for (const a of units) for (const b of units) {
    if (a.cx >= 0.45 || b.cx <= 0.55 || (a.ctl === b.ctl && a.ranges.some(([x, y]) => b.ranges.some(([p, q]) => x < q && p < y)))) continue;
    const dy = Math.abs(a.cy - b.cy), dx = Math.abs(a.cx + b.cx - 1), ratio = Math.min(a.size, b.size) / Math.max(a.size, b.size, 1e-6);
    if (dy < 0.15 && dx < 0.2 && ratio > 0.35) cand.push({ a, b, err: dy + dx + 0.3 * (1 - ratio) + (a.kind === b.kind ? 0 : 0.1) });
  }
  cand.sort((x, y) => x.err - y.err);
  for (const { a, b } of cand) if (!a.mirror && !b.mirror) { a.mirror = b.id; b.mirror = a.id; }
  return units;
}

// one cue for neighbours on a lane that look the same (back to back, no fades or keys between them)
function mergeCues(cues) {
  const byLane = new Map();
  for (const c of cues.sort((a, b) => a.at - b.at)) { if (!byLane.has(c.controllerId)) byLane.set(c.controllerId, []); byLane.get(c.controllerId).push(c); }
  const out = [];
  const sig = c => JSON.stringify([c.state, c.bri, c.beat, c.react, c.cset]);
  for (const list of byLane.values()) {
    let cur = null;
    for (const c of list) {
      if (cur && !cur.keys && !c.keys && !cur.fadeOut && !c.fadeIn && c.at === cur.at + cur.dur && sig(c) === sig(cur)) { cur.dur += c.dur; cur.fadeOut = c.fadeOut; continue; }
      cur = c; out.push(c);
    }
  }
  return out;
}

/**
 * Which sections are the same part of the song (the chorus each time): alike in their chords, loudness and which
 * instruments play (and names, when they say so). Sets s.group (0, 1, …) in order of first appearance.
 */
function groupSections(tl, secs, chords, stemSet, hasEnergy) {
  const stems = [...stemSet];
  const feat = s => {
    const h = new Float64Array(24);
    if (chords) for (let i = 0; i < chords.length; i++) {
      const a = Math.max(s.at, chords[i][0]), b = Math.min(s.end, chords[i + 1]?.[0] ?? s.end);
      if (b > a) h[chords[i][1] * 2 + chords[i][2]] += b - a;
    }
    const lv = stems.map(k => { let t = 0, c = 0; for (let x = s.at; x < s.end; x += 250) { t += energyAt(tl, x, LEVEL_OF[k]); c++; } return c ? t / c : 0; });
    return { h, lv, e: s.energy, base: s.name.toLowerCase().replace(/[\d\s]+$/, "").trim() };
  };
  const cos = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? d / Math.sqrt(x * y) : 0; };
  const sim = (a, b) => {
    let w = 0, v = 0;
    if (chords) { w += 0.45; v += 0.45 * cos(a.h, b.h); }
    if (hasEnergy) { w += 0.3; v += 0.3 * Math.max(0, 1 - Math.abs(a.e - b.e) / 0.2); }
    if (a.lv.length) { w += 0.25; v += 0.25 * Math.max(0, 1 - a.lv.reduce((s, x, i) => s + Math.abs(x - b.lv[i]), 0) / a.lv.length * 4); }
    // the names, when they mean something (Chorus 1 / Chorus 2): the only clue when there's nothing else
    const named = a.base && b.base && !/^(section|song|part)$/.test(a.base);
    if (!w) return named && a.base === b.base ? 1 : 0;
    return Math.max(0, Math.min(1, v / w + (named ? (a.base === b.base ? 0.15 : -0.1) : 0)));
  };
  const reps = [];
  for (const s of secs) {
    const f = feat(s);
    let best = -1, bs = 0.8;
    reps.forEach((g, i) => { const x = sim(f, g); if (x >= bs) { bs = x; best = i; } });
    if (best < 0) { reps.push(f); best = reps.length - 1; }
    s.group = best;
  }
}
