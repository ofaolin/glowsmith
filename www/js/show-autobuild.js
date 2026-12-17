// Auto-build: a first draft of a timeline show from the song (its sections,
// loudness and beats) in a style. Pure (no DOM): the editor calls it and
// adds the cues as one undoable change. Deterministic for a given seed, so
// "Try another" (seed + 1) gives a different draft of the same style.
//
//   const { cues } = autoBuild({ tl, lanes: [controllerId, ...], fxNames, fxData, palNames, style: "classic", feel: "synced", seed: 1, sets });
//
// sets: color sets to stick to ([{ name, colors: ["#rrggbb", …] }], the Forge's): the show uses only their
// colors (in place of the style's), the sections taking turns through them; palette effects get a palette
// made of them, effects with built-in colors are left out, and each cue keeps its set (cue.cset).
//
// Two feels. "synced" (needs the beat grid; see syncBuild below) puts cues on the song's bars, beats and
// drum hits like a hand-made sequence. "relaxed", per section (tl.sections; the whole song if there are none):
//   quiet  → one calm look per lane for the whole section (fading in at the start of the song, out at the end)
//   middle → a look per 8 bars, the same effect on every lane in turn-taking colors, a pulse on the beat
//   loud   → a look per 4 bars: flashes, color steps, and a chase across the controllers on the "all" lane;
//            brightness follows the bass
//   a Build (just before a loud section) speeds up and brightens over its length (keyframes)
import { ALL_LANE, energyAt, effectState, TL_LIMITS } from "./show-timeline.js";
import "./fx-meta.js";
const FXM = globalThis.GLOWSMITH_FX;

export const FEELS = {
  band: { name: "Band", hint: "Each set of lights plays an instrument: one sings with the vocals, one pulses with the bass, one hits with the drums… Needs the instruments separated." },
  synced: { name: "Synced", hint: "On the music: looks change on the bars, wipes on the beats, flashes on the drums, an impact on every drop. Needs the song's beat." },
  relaxed: { name: "Relaxed", hint: "Long looks that change with the song's parts, with a pulse on the beat. Calmer, and works for songs without a clear beat." },
};

export const STYLES = {
  classic: { name: "Classic", hint: "Twinkles, chases and sparkles. Its own colors: red, green and warm white." },
  calm: { name: "Calm", hint: "Slow, soft looks. No flashing. Its own colors: cool and warm whites." },
  party: { name: "Party", hint: "Rainbows and big moves, strobes on the loudest parts." },
  chase: { name: "Chase", hint: "Lights run from controller to controller on the beat." },
};

const RED = [255, 0, 0], GREEN = [0, 200, 40], WARM = [255, 170, 80], WHITE = [255, 255, 255], GOLD = [255, 140, 0], ICE = [90, 140, 255], BLACK = [0, 0, 0];
const PLAN = {
  classic: {
    colors: [[RED, GREEN, WARM], [GREEN, RED, WARM], [WARM, RED, GREEN], [RED, WHITE, GREEN], [GOLD, RED, GREEN]],
    pals: ["Jul", "C9", "C9 2", "Red Reaf"],
    low: ["Twinklefox", "Fairytwinkle", "Breathe", "Candle Multi", "Twinkle"],
    mid: ["Running", "Theater", "Chase 2", "Colorwaves", "Tri Fade", "Sinelon Dual"],
    high: ["Sparkle+", "Chase Flash", "Fireworks", "Theater", "Glitter", "Popcorn"],
    beats: { mid: ["pulse", null], high: ["flash", "step", "chase", "pulse"] },
  },
  calm: {
    colors: [[WARM, ICE, BLACK], [ICE, WHITE, BLACK], [WARM, GOLD, BLACK], [WHITE, ICE, WARM]],
    pals: ["Ocean", "Aurora", "Cloud", "Breeze", "Atlantica"],
    low: ["Breathe", "Twinklefox", "Fade", "Candle Multi", "Pacifica"],
    mid: ["Colorwaves", "Pacifica", "Aurora", "Twinkle", "Lake"],
    high: ["Colortwinkles", "Glitter", "Flow", "Sinelon Dual", "Colorwaves"],
    beats: { mid: [null], high: ["pulse", null] },
  },
  party: {
    colors: [[RED, GREEN, ICE], [GOLD, ICE, RED], [WHITE, RED, GREEN]],
    pals: ["Party", "Rainbow", "Retro Clown", "Candy", "Rainbow Bands"],
    low: ["Colorwaves", "Pride 2015", "Plasma", "Noise 1"],
    mid: ["Rainbow", "Juggle", "Theater Rainbow", "Chase Rainbow", "Ripple Rainbow"],
    high: ["Fireworks Starburst", "Strobe Rainbow", "Popcorn", "Ripple Rainbow", "Chase Rainbow", "Sparkle+"],
    beats: { mid: ["pulse", "step"], high: ["flash", "strobe", "chase", "step"] },
  },
  chase: {
    colors: [[RED, GREEN, WARM], [WARM, ICE, BLACK], [GREEN, RED, WHITE]],
    pals: ["Jul", "C9", "Party"],
    low: ["Breathe", "Twinklefox", "Fade"],
    mid: ["Running", "Scanner", "Chase 2", "Scanner Dual", "Running Dual"],
    high: ["Solid", "Theater", "Meteor", "Chase", "Solid"],
    beats: { mid: ["pulse"], high: ["chase", "chase", "flash"] },
  },
};

function rng(seed) {   // mulberry32
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** → { cues, sections: [{ at, end, name, tier }] } */
/** → { cues, sections: [{ at, end, name, tier }], feel } */
export function autoBuild(opts) {
  const stems = Object.keys(opts.tl.stems?.level || {});
  const feel = opts.feel === "band" && stems.length && opts.tl.bpm > 0 ? "band" : opts.feel === "relaxed" || !(opts.tl.bpm > 0) ? "relaxed" : "synced";
  const sets = (opts.sets || []).map(x => ({ name: String(x.name || "Colors").slice(0, 80), colors: (x.colors || []).map(c => String(c).toLowerCase()).filter(c => /^#[0-9a-f]{6}$/.test(c)).slice(0, 12) })).filter(x => x.colors.length);
  const o = sets.length ? { ...opts, plan: setsPlan(opts.style, sets, opts), impactColor: brightest(sets), keepColors: true } : opts;
  const r = feel === "band" ? bandBuild(o) : feel === "synced" ? syncBuild(o) : relaxedBuild(o);
  if (sets.length) stickTo(r.cues, sets, opts);
  return { ...r, feel };
}

const hexRgb = h => { const v = parseInt(h.slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255]; };
const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
// the drops' impact flash: the set's brightest color (white when it has white)
const brightest = sets => sets.flatMap(x => x.colors.map(hexRgb)).sort((a, b) => lum(b) - lum(a))[0] || WHITE;
// the style, with the sets' colors: three-color turns of each set, the sets interleaved (one per section in turn),
// palettes made of the colors, and no effects with built-in colors
function setsPlan(style, sets, { fxNames = [], fxData = [] }) {
  const base = PLAN[style] || PLAN.classic;
  const turns = sets.map(x => { const cs = x.colors.map(hexRgb); return cs.length === 1 ? [[cs[0], BLACK, BLACK]] : Array.from({ length: Math.min(3, cs.length) }, (_, r) => [0, 1, 2].map(i => cs[(r + i) % cs.length])); });
  const colors = [];
  for (let r = 0; r < 3; r++) for (const t of turns) if (t[r]) colors.push(t[r]);
  const ok = n => { const i = fxNames.indexOf(n); return i >= 0 && FXM.colorMode(fxData[i]) !== "fixed"; };
  const keep = list => { const l = list.filter(ok); return l.length ? l : list; };
  return { ...base, colors, pals: ["* Colors Only", "* Color Gradient"], low: keep(base.low), mid: keep(base.mid), high: keep(base.high), sparkle: keep(SPARKLE[style] || SPARKLE.classic) };
}
// every cue on the sets' colors: a palette effect on a palette made of them; each cue keeps the set its first color is from
function stickTo(cues, sets, { fxData = [], palNames = [] }) {
  const id = n => palNames.indexOf(n), mine = FXM.MY_PALS.map(id).filter(i => i > 0);
  const setOf = c => { const h = "#" + c.map(v => v.toString(16).padStart(2, "0")).join(""); return sets.find(x => x.colors.includes(h)); };
  for (const c of cues) {
    const seg = c.state?.seg?.[0];
    if (!seg || c.state.seg.length !== 1) continue;
    const mode = FXM.colorMode(fxData[seg.fx ?? 0]);
    if (mode === "palette" && !mine.includes(seg.pal)) { const black = x => !x || !(x[0] | x[1] | x[2]); const p = id(black(seg.col?.[1]) ? "* Color 1" : black(seg.col?.[2]) ? "* Colors 1&2" : "* Colors Only"); if (p > 0) seg.pal = p; }
    else if (mode === "yours" && seg.pal && !mine.includes(seg.pal)) seg.pal = 0;
    const set = seg.col?.[0] && setOf(seg.col[0]);
    if (set) c.cset = { name: set.name, colors: set.colors.slice() };
  }
}

/**
 * Which instrument each controller plays (Band), suggested: the biggest prop sings (vocals), then the melody
 * (the loudest of guitar / piano / other), the bass, the drums; more controllers take turns again from the drums.
 * lanes: [{ id, leds }] → { controllerId: "vocals" | "drums" | "bass" | "guitar" | "piano" | "other" | "song" }
 */
export function suggestParts(tl, lanes, { assume = null } = {}) {
  const have = Object.keys(tl.stems?.level || {}).length ? Object.keys(tl.stems.level) : assume || [];   // assume: before the song is separated
  if (!have.length) return Object.fromEntries(lanes.map(l => [l.id, "song"]));
  const loud = n => { const v = tl.stems?.level?.[n]; if (!v) return { other: 3, guitar: 2, piano: 1 }[n] || 0; const s = typeof Buffer !== "undefined" ? Buffer.from(v, "base64") : Uint8Array.from(atob(v), c => c.charCodeAt(0)); let t = 0; for (const x of s) t += x; return t / Math.max(1, s.length); };
  const melody = ["guitar", "piano", "other"].filter(n => have.includes(n)).sort((a, b) => loud(b) - loud(a));
  const order = [...(have.includes("vocals") ? ["vocals"] : []), ...melody.slice(0, 1), ...(have.includes("bass") ? ["bass"] : []), ...(have.includes("drums") ? ["drums"] : []), ...melody.slice(1)];
  if (!order.length) order.push("song");
  const bySize = lanes.slice().sort((a, b) => (b.leds || 0) - (a.leds || 0));
  const out = {};
  bySize.forEach((l, i) => { out[l.id] = i < order.length ? order[i] : order[(i - order.length) % Math.max(1, order.length - 1) + (order.length > 1 ? 1 : 0)]; });
  return out;
}

function relaxedBuild({ tl, lanes, fxNames, palNames = [], style = "classic", seed = 1, from = 0, to = tl.durationMs, plan: planIn = null, impactColor = WHITE }) {
  const plan = planIn || PLAN[style] || PLAN.classic;
  const rand = rng(seed * 7919 + style.length);
  const pick = list => list[Math.floor(rand() * list.length)];
  const fxIndex = new Map(fxNames.map((n, i) => [n, i]));
  const fx = names => names.map(n => fxIndex.get(n)).filter(i => i !== undefined);
  const pools = { low: fx(plan.low), mid: fx(plan.mid), high: fx(plan.high) };
  for (const k of Object.keys(pools)) if (!pools[k].length) pools[k] = [0];
  const pals = plan.pals.map(n => palNames.indexOf(n)).filter(i => i > 0);
  const beat = tl.bpm > 0 ? 60000 / tl.bpm : 500, bar = beat * 4;
  const hasEnergy = !!tl.energy;
  let n = 0;
  const id = () => "q_" + (seed % 1296).toString(36) + (n++).toString(36) + Math.floor(rand() * 1e6).toString(36);

  // sections → tiers by loudness compared with the rest of the song
  const marks = (tl.sections?.length ? tl.sections : [{ at: 0, name: "Song" }]).filter(s => s.at < tl.durationMs);
  const secs = marks.map((s, i) => ({ at: s.at, end: marks[i + 1]?.at ?? tl.durationMs, name: s.name || "" }))
    .map(s => ({ ...s, at: Math.max(s.at, from), end: Math.min(s.end, to) })).filter(s => s.end - s.at >= TL_LIMITS.minDurMs);
  for (const s of secs) {
    let sum = 0, c = 0;
    for (let t = s.at; t < s.end; t += 250) { sum += energyAt(tl, t, "level"); c++; }
    s.energy = hasEnergy && c ? sum / c : 0.5;
  }
  const sorted = secs.map(s => s.energy).sort((a, b) => a - b);
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0.5;
  const hi = q(0.67), lo = q(0.34);
  for (const s of secs) {
    const nm = s.name.toLowerCase();
    s.tier = /chorus|drop/.test(nm) ? "high" : /intro|outro|break/.test(nm) ? "low" : /build/.test(nm) ? "mid"
      : !hasEnergy || secs.length < 3 ? "mid" : s.energy >= hi ? "high" : s.energy <= lo ? "low" : "mid";
    s.build = /build/.test(nm);
  }

  const cues = [];
  const look = (fxi, colors, palIdx) => {
    const st = effectState({ fx: fxi, col: colors.map(c => c.slice()), pal: palIdx ?? 0, sx: 128, ix: 128 });
    return st;
  };
  const rot = (cols, k) => cols.map((_, i) => cols[(i + k) % cols.length]);
  const add = (lane, at, end, state, extra = {}) => {
    at = Math.round(at); end = Math.round(Math.min(end, tl.durationMs));
    if (end - at < TL_LIMITS.minDurMs) return;
    cues.push({ id: id(), controllerId: lane, at, dur: end - at, state, bri: 255, beat: null, fadeIn: 0, fadeOut: 0, ...extra });
  };

  secs.forEach((s, si) => {
    const first = si === 0 && s.at <= from + 1, last = si === secs.length - 1 && s.end >= tl.durationMs - 1;
    const colors = plan.colors[si % plan.colors.length];
    const palIdx = rand() < 0.4 && pals.length ? pick(pals) : 0;
    if (s.tier === "low") {
      const fxi = pick(pools.low);
      lanes.forEach((lane, li) => add(lane, s.at, s.end, look(fxi, rot(colors, li), palIdx), {
        fadeIn: first ? Math.min(Math.round(bar * 2), Math.round((s.end - s.at) / 2)) : 0,
        fadeOut: last ? Math.min(Math.round(bar * 4), Math.round((s.end - s.at) / 2)) : 0,
        bri: 200,
      }));
      return;
    }
    const phrase = s.tier === "high" ? bar * 4 : bar * 8;
    let k = 0;
    for (let t = s.at; t < s.end - TL_LIMITS.minDurMs; t += phrase, k++) {
      const end = Math.min(s.end, t + phrase);
      const fxi = pools[s.tier][(k + Math.floor(rand() * pools[s.tier].length)) % pools[s.tier].length];
      const beatLook = tl.bpm > 0 ? pick(plan.beats[s.tier]) : null;
      const react = hasEnergy && s.tier === "high" ? { to: "bass", bri: 35, sx: 0, ix: 0 } : undefined;
      const extra = { beat: beatLook, ...(react ? { react } : {}) };
      if (s.build) {   // speeds up and brightens into what comes next
        const len = Math.round(end - t);
        extra.keys = { sx: [[0, 70], [len, 230]], bri: [[0, 110], [len, 255]] };
      }
      if (beatLook === "chase" && lanes.length > 1) {
        add(ALL_LANE, t, end, look(fxi, colors, palIdx), extra);   // one cue, running across the controllers
      } else {
        const ex = beatLook === "chase" ? { ...extra, beat: "pulse" } : extra;
        lanes.forEach((lane, li) => add(lane, t, end, look(fxi, rot(colors, li + k), palIdx), ex));
      }
    }
  });
  return { cues, sections: secs.map(({ at, end, name, tier }) => ({ at, end, name, tier })) };
}

// ------------------------------------------------------------------ synced: on the bars, beats and drum hits
// More effects for the synced feel, by style: [quiet, middle, loud] pools are the relaxed ones; these add the
// "sparkle on the hi-hats" looks (intensity follows the treble) and colors for the beat-exact wipes.
const SPARKLE = { classic: ["Sparkle+", "Glitter", "Twinklefox"], calm: ["Twinklefox", "Glitter", "Colortwinkles"], party: ["Sparkle+", "Glitter", "Popcorn"], chase: ["Sparkle+", "Glitter"] };

/**
 * Bar by bar, per section by loudness:
 *   quiet  a calm look per phrase (4 bars); twinkles follow the hi-hats (treble)
 *   middle phrases take turns: call and response (two halves of the controllers trade every bar, pulsing on the kick),
 *          beat-exact wipes (WLED's Percent, keyframed: it fills on every beat, mirrored, a new color each beat),
 *          a chase across the controllers on the snare
 *   build  the 4 bars before a loud part: a chase per beat, then per half beat, then a fill that rises over the bar
 *   drop   the first beat of a loud part: a white impact on every controller, fading over the beat
 *   loud   flashes on the kick (brightness follows the bass), half-beat wipes, a chase on the kick, sparkles on the
 *          hi-hats with flashes on the snare; the last bar of each phrase is a fast fill
 *   accent the song's big accents (tl.hits.accent): a white flash on every controller
 * Kick / snare / hi-hat follow the song's hits when the editor found them (tl.hits), else the beats.
 */
function syncBuild({ tl, lanes, fxNames, palNames = [], style = "classic", seed = 1, from = 0, to = tl.durationMs, plan: planIn = null, impactColor = WHITE }) {
  const plan = planIn || PLAN[style] || PLAN.classic;
  const rand = rng(seed * 104729 + style.length * 31);
  const pick = list => list[Math.floor(rand() * list.length)];
  const fxIndex = new Map(fxNames.map((n, i) => [n, i]));
  const fx = names => names.map(n => fxIndex.get(n)).filter(i => i !== undefined);
  const pools = { low: fx(plan.low), mid: fx(plan.mid), high: fx(plan.high), sparkle: fx(plan.sparkle || SPARKLE[style] || SPARKLE.classic) };
  for (const k of Object.keys(pools)) if (!pools[k].length) pools[k] = [0];
  const PCT = fxIndex.get("Percent") ?? 98, SOLID = 0;
  const pals = plan.pals.map(n => palNames.indexOf(n)).filter(i => i > 0);
  const B = 60000 / tl.bpm, BAR = 4 * B;
  const n = lanes.length, many = n > 8;                    // many controllers: group-lane cues, fewer of them
  const hits = tl.hits || {};
  const on = band => (hits[band]?.length ? band : "beat");   // follow the drums when we know them
  const hasEnergy = !!tl.energy;
  let seq = 0;
  const id = () => "q_" + (seed % 1296).toString(36) + "s" + (seq++).toString(36) + Math.floor(rand() * 1e5).toString(36);
  const cues = [];
  const add = (lane, at, end, state, extra = {}) => {
    at = Math.round(Math.max(at, from)); end = Math.round(Math.min(end, to, tl.durationMs));
    if (end - at < TL_LIMITS.minDurMs) return null;
    const c = { id: id(), controllerId: lane, at, dur: end - at, state, bri: 255, beat: null, fadeIn: 0, fadeOut: 0, ...extra };
    c.fadeIn = Math.min(c.fadeIn || 0, Math.round(c.dur / 2)); c.fadeOut = Math.min(c.fadeOut || 0, Math.round(c.dur / 2));
    if (c.beatOn === undefined) delete c.beatOn;
    if (c.keys) for (const k of Object.keys(c.keys)) c.keys[k] = c.keys[k].filter(p => p[0] >= 0 && p[0] <= c.dur);
    cues.push(c);
    return c;
  };
  const look = (fxi, cols, extra = {}) => effectState({ fx: fxi, col: cols.map(c => c.slice()), sx: 128, ix: 128, ...extra });

  // sections → tiers (as the relaxed feel), and where their bars start (snapped to the bar grid)
  const bar0 = (tl.beatOffsetMs || 0) + (tl.downbeat || 0) * B;
  const snapBar = t => Math.max(0, bar0 + Math.round((t - bar0) / BAR) * BAR);
  const marks = (tl.sections?.length ? tl.sections : [{ at: 0, name: "Song" }]).filter(s => s.at < tl.durationMs);
  const secs = marks.map((s, i) => ({ at: i ? snapBar(s.at) : 0, end: i < marks.length - 1 ? snapBar(marks[i + 1].at) : tl.durationMs, name: s.name || "" })).filter(s => s.end > s.at);
  for (const s of secs) { let sum = 0, c = 0; for (let t = s.at; t < s.end; t += 250) { sum += energyAt(tl, t, "level"); c++; } s.energy = hasEnergy && c ? sum / c : 0.5; }
  const sorted = secs.map(s => s.energy).sort((a, b) => a - b);
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0.5;
  const hi = q(0.67), lo = q(0.34);
  for (const s of secs) {
    const nm = s.name.toLowerCase();
    s.tier = /chorus|drop/.test(nm) ? "high" : /intro|outro|break/.test(nm) ? "low" : /build/.test(nm) ? "mid"
      : !hasEnergy || secs.length < 3 ? "mid" : s.energy >= hi ? "high" : s.energy <= lo ? "low" : "mid";
  }
  secs.forEach((s, i) => { s.drop = s.tier === "high" && (i === 0 || secs[i - 1].tier !== "high"); s.buildFrom = s.drop && i > 0 ? Math.max(secs[i - 1].at, s.at - 4 * BAR) : null; });

  // the lanes' two halves (call and response); directions alternate lane by lane (mirrored wipes)
  const half = [lanes.slice(0, Math.ceil(n / 2)), lanes.slice(Math.ceil(n / 2))];
  const perLane = (fn) => { if (many) fn(ALL_LANE, 0); else lanes.forEach((ln, li) => fn(ln, li)); };

  // keyframes: Percent fills on each step (beat or half beat) and empties before the next; a new Color 1 each step
  const wipeKeys = (len, step, colors, k0 = 0) => {
    const ix = [], col = [];
    for (let t = 0, k = k0; t < len - 10; t += step, k++) {
      const c = colors[k % colors.length];
      ix.push([t, 0], [t + step * 0.45, 100], [Math.min(len, t + step * 0.92), 200], [Math.min(len, t + step), 200]);
      col.push([t, c], [Math.min(len, t + step), c]);
    }
    return { ix: ix.map(p => [Math.round(p[0]), p[1]]), col: col.map(p => [Math.round(p[0]), p[1].slice()]) };
  };
  const impact = (at, len) => perLane(ln => add(ln, at, at + len, look(SOLID, [impactColor, BLACK, BLACK]), { fadeOut: Math.round(len * 0.85) }));

  secs.forEach((s, si) => {
    if (s.end <= from || s.at >= to) return;
    const colors = plan.colors[si % plan.colors.length];
    const lit = colors.filter(c => c[0] || c[1] || c[2]);
    const last = si === secs.length - 1;
    // before the first downbeat (a pickup): a soft look
    let a = s.at;
    if (si === 0 && bar0 > 200) { const fxi = pick(pools.low); perLane((ln, li) => add(ln, 0, Math.min(bar0, s.end), look(fxi, rot(colors, li)), { bri: 180, fadeIn: Math.min(Math.round(bar0 / 2), 2000) })); a = Math.min(bar0, s.end); }
    const end = s.end;
    // the build before the next drop: the last (up to) 4 bars of this section
    const next = secs[si + 1];
    const buildStart = next?.drop && next.buildFrom !== null && next.buildFrom >= a ? next.buildFrom : Infinity;
    if (s.tier === "low") {
      const calmEnd = Math.min(end, buildStart);
      for (let p = a, k = 0; p < calmEnd - TL_LIMITS.minDurMs; p += 4 * BAR, k++) {
        const pe = Math.min(calmEnd, p + 4 * BAR);
        const sparkle = (hits.hat?.length || 0) > 0 && k % 2 === 1;
        const fxi = sparkle ? pick(pools.sparkle) : pick(pools.low);
        const palIdx = rand() < 0.3 && pals.length ? pick(pals) : 0;
        perLane((ln, li) => add(ln, p, pe, look(fxi, rot(colors, li + k), { pal: palIdx }), {
          bri: 190,
          ...(sparkle && hasEnergy ? { react: { to: "treble", bri: 0, sx: 0, ix: 60 } } : {}),
          fadeIn: si === 0 && p === a ? Math.min(Math.round(BAR * 2), Math.round((pe - p) / 2)) : 0,
          fadeOut: last && pe >= s.end - 1 ? Math.min(Math.round(BAR * 4), Math.round((pe - p) / 2)) : 0,
        }));
      }
      if (buildStart >= end) return;
      a = buildStart;                     // a quiet part that leads into a drop: it builds up too
    }
    let barIdx = 0;
    for (let t = a; t < end - TL_LIMITS.minDurMs; t += BAR, barIdx++) {
      const e = Math.min(end, t + BAR), phrase = Math.floor(barIdx / 4), inPhrase = barIdx % 4;
      if (t >= buildStart) {
        const b = Math.round((t - buildStart) / BAR), total = Math.max(1, Math.round((s.end - buildStart) / BAR));
        const stage = total - b;           // 4, 3, 2, 1 bars to the drop
        if (stage >= 3) add(ALL_LANE, t, e, look(SOLID, [lit[b % lit.length], BLACK, BLACK]), { beat: n > 1 ? "chase" : "pulse", keys: { bri: [[0, 130], [Math.round(e - t), 200]] } });
        else if (stage === 2) add(ALL_LANE, t, e, look(SOLID, [lit[(b + 1) % lit.length], BLACK, BLACK]), { beat: n > 1 ? "chase" : "pulse", beatOn: "half", keys: { bri: [[0, 180], [Math.round(e - t), 255]] } });
        else perLane((ln, li) => add(ln, t, e, look(PCT, [lit[0], BLACK, BLACK], { sx: 255, ix: 0, rev: li % 2 === 1 }), { beat: "flash", beatOn: "half", keys: { ix: [[0, 0], [Math.round(e - t), 100]] } }));
        continue;
      }
      if (s.tier === "mid") {
        const pattern = (phrase + seed) % 3;
        if (pattern === 0 && n > 1 && !many) {          // call and response
          const fxi = pools.mid[(phrase + seed) % pools.mid.length];
          half.forEach((grp, gi) => grp.forEach(ln => add(ln, t, e, look(fxi, rot(colors, gi + phrase)), (barIdx % 2) === gi ? { beat: "pulse", beatOn: on("kick") } : { bri: 70 })));
        } else if (pattern === 1) {                      // beat-exact wipes
          const k = wipeKeys(e - t, B, lit, barIdx * 4);
          perLane((ln, li) => add(ln, t, e, look(PCT, [lit[0], BLACK, BLACK], { sx: 255, ix: 0, rev: li % 2 === 1 }), { keys: { ix: k.ix, col: k.col } }));
        } else {                                         // a chase on the snare (or a pulse with one controller)
          const fxi = pools.mid[(phrase + 1 + seed) % pools.mid.length];
          add(ALL_LANE, t, e, look(fxi, rot(colors, barIdx)), n > 1 ? { beat: "chase", beatOn: on("snare") } : { beat: "pulse", beatOn: on("snare") });
        }
        continue;
      }
      // loud
      let tt = t;
      if (s.drop && barIdx === 0) { impact(t, B); tt = t + B; }   // the drop: an impact on the first beat
      const fill = inPhrase === 3;
      const pattern = fill ? 1 : (phrase * 2 + inPhrase + seed) % 4;
      const cols = rot(colors, barIdx);
      if (pattern === 0) {                               // flashes on the kick, brightness on the bass
        const fxi = pools.high[(phrase + seed) % pools.high.length];
        perLane((ln, li) => add(ln, tt, e, look(fxi, rot(cols, li)), { beat: "flash", beatOn: on("kick"), ...(hasEnergy ? { react: { to: "bass", bri: 30, sx: 0, ix: 0 } } : {}) }));
      } else if (pattern === 1) {                        // half-beat wipes (also the fill at a phrase's end)
        const k = wipeKeys(e - tt, B / 2, lit, barIdx * 8);
        perLane((ln, li) => add(ln, tt, e, look(PCT, [lit[0], BLACK, BLACK], { sx: 255, ix: 0, rev: li % 2 === 1 }), { keys: { ix: k.ix, col: k.col } }));
      } else if (pattern === 2) {                        // a chase across the controllers on the kick
        add(ALL_LANE, tt, e, look(SOLID, [cols[0], BLACK, BLACK]), n > 1 ? { beat: "chase", beatOn: on("kick") } : { beat: "flash", beatOn: on("kick") });
      } else {                                           // sparkles on the hi-hats, flashes on the snare
        const fxi = pick(pools.sparkle);
        perLane((ln, li) => add(ln, tt, e, look(fxi, rot(cols, li), { ix: 160 }), { beat: "flash", beatOn: on("snare"), ...(hasEnergy ? { react: { to: "treble", bri: 25, sx: 0, ix: 70 } } : {}) }));
      }
    }
  });

  // the song's big accents: a white flash on every controller (cutting the cues it lands in)
  const accents = (hits.accent || []).filter(t => t >= from && t < to);
  for (const t0 of accents) {
    const sec = secs.find(s => t0 >= s.at && t0 < s.end);
    if (!sec || sec.tier === "low" || (sec.drop && t0 - sec.at < BAR)) continue;   // calm parts, and drops (they have their impact)
    const t = Math.round((tl.beatOffsetMs || 0) + Math.round((t0 - (tl.beatOffsetMs || 0)) / B) * B), len = Math.round(B * 0.75);
    if (cues.some(c => c.state.seg[0].fx === SOLID && c.fadeOut && Math.abs(c.at - t) < B)) continue;   // an impact is already there
    for (const c of cues.slice()) {
      if (c.controllerId === ALL_LANE || c.at >= t + len || c.at + c.dur <= t) continue;
      splitAround(c, t, t + len, cues, id);
    }
    impact(t, len);
  }
  cues.sort((a, b) => a.at - b.at);
  return { cues, sections: secs.map(({ at, end, name, tier }) => ({ at: Math.round(at), end: Math.round(end), name, tier })) };
}

const rot = (cols, k) => cols.map((_, i) => cols[(i + k) % cols.length]);

// cut a cue around [a, b): what's before stays, what's after becomes a new cue (its keys shifted)
function splitAround(c, a, b, cues, id) {
  a = Math.round(a); b = Math.round(b);
  const end = c.at + c.dur;
  if (b < end - TL_LIMITS.minDurMs) {
    const shift = b - c.at;
    const tail = { ...structuredClone(c), id: id(), at: b, dur: end - b, fadeIn: 0 };
    if (tail.keys) for (const k of Object.keys(tail.keys)) {
      const before = tail.keys[k].filter(p => p[0] <= shift).at(-1);
      tail.keys[k] = [...(before ? [[0, before[1]]] : []), ...tail.keys[k].filter(p => p[0] > shift).map(p => [p[0] - shift, p[1]])].filter(p => p[0] <= tail.dur);
    }
    tail.fadeOut = Math.min(tail.fadeOut || 0, tail.dur);
    cues.push(tail);
  }
  if (a - c.at >= TL_LIMITS.minDurMs) {
    c.dur = a - c.at; c.fadeOut = 0;
    if (c.keys) for (const k of Object.keys(c.keys)) c.keys[k] = c.keys[k].filter(p => p[0] <= c.dur);
  } else cues.splice(cues.indexOf(c), 1);
}

// ------------------------------------------------------------------ band: each set of lights plays an instrument
const REACT_OF = { vocals: "vocals", drums: "drums", bass: "bassline", guitar: "guitar", piano: "piano", other: "other", song: "level" };
const NOTES_OF = { vocals: "vocal", bass: "bassnote", guitar: "guitar", piano: "piano", other: "other" };

/**
 * parts: { controllerId: instrument } (suggestParts). Per section and lane, phrase by phrase:
 *   vocals  sings: brightness follows the voice, Color 1 follows its notes (low red … high violet); loud parts flash on sung notes
 *   bass    pulses on its notes, a color per bar; brightness follows the bass line
 *   guitar / piano / other  an effect whose brightness and speed follow the instrument; loud parts flash on its notes
 *   drums   flashes on the kick, beat-exact wipes, flashes on the snare (as the synced feel)
 *   song    the whole song's loudness (no instrument for it)
 * All of them together: the build before a drop (a chase), the white impact on it, the song's accents.
 */
function bandBuild({ tl, lanes, parts = {}, fxNames, palNames = [], style = "classic", seed = 1, from = 0, to = tl.durationMs, plan: planIn = null, impactColor = WHITE, keepColors = false }) {
  const plan = planIn || PLAN[style] || PLAN.classic;
  const rand = rng(seed * 15485863 + style.length * 7);
  const pick = list => list[Math.floor(rand() * list.length)];
  const fxIndex = new Map(fxNames.map((n, i) => [n, i]));
  const fx = names => names.map(n => fxIndex.get(n)).filter(i => i !== undefined);
  const pools = { low: fx(plan.low), mid: fx(plan.mid), high: fx(plan.high), sparkle: fx(plan.sparkle || SPARKLE[style] || SPARKLE.classic) };
  for (const k of Object.keys(pools)) if (!pools[k].length) pools[k] = [0];
  const PCT = fxIndex.get("Percent") ?? 98, SOLID = 0;
  const have = new Set(Object.keys(tl.stems?.level || {}));
  const hits = tl.hits || {};
  const on = band => (hits[band]?.length ? band : "beat");
  const B = 60000 / tl.bpm, BAR = 4 * B, n = lanes.length;
  let seq = 0;
  const id = () => "q_" + (seed % 1296).toString(36) + "b" + (seq++).toString(36) + Math.floor(rand() * 1e5).toString(36);
  const cues = [];
  const add = (lane, at, end, state, extra = {}) => {
    at = Math.round(Math.max(at, from)); end = Math.round(Math.min(end, to, tl.durationMs));
    if (end - at < TL_LIMITS.minDurMs) return null;
    const c = { id: id(), controllerId: lane, at, dur: end - at, state, bri: 255, beat: null, fadeIn: 0, fadeOut: 0, ...extra };
    c.fadeIn = Math.min(c.fadeIn || 0, Math.round(c.dur / 2)); c.fadeOut = Math.min(c.fadeOut || 0, Math.round(c.dur / 2));
    if (c.beatOn === undefined) delete c.beatOn;
    if (c.keys) for (const k of Object.keys(c.keys)) c.keys[k] = c.keys[k].filter(p => p[0] >= 0 && p[0] <= c.dur);
    cues.push(c);
    return c;
  };
  const look = (fxi, cols, extra = {}) => effectState({ fx: fxi, col: cols.map(c => c.slice()), sx: 128, ix: 128, ...extra });
  const part = l => { const p = parts[l] || "song"; return p === "song" || have.has(p) ? p : "song"; };

  // sections and their tiers (as the synced feel)
  const bar0 = (tl.beatOffsetMs || 0) + (tl.downbeat || 0) * B;
  const snapBar = t => Math.max(0, bar0 + Math.round((t - bar0) / BAR) * BAR);
  const marks = (tl.sections?.length ? tl.sections : [{ at: 0, name: "Song" }]).filter(s => s.at < tl.durationMs);
  const secs = marks.map((s, i) => ({ at: i ? snapBar(s.at) : 0, end: i < marks.length - 1 ? snapBar(marks[i + 1].at) : tl.durationMs, name: s.name || "" })).filter(s => s.end > s.at);
  const hasEnergy = !!tl.energy;
  for (const s of secs) { let sum = 0, c = 0; for (let t = s.at; t < s.end; t += 250) { sum += energyAt(tl, t, "level"); c++; } s.energy = hasEnergy && c ? sum / c : 0.5; }
  const sorted = secs.map(s => s.energy).sort((a, b) => a - b);
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0.5;
  const hi = q(0.67), lo = q(0.34);
  for (const s of secs) {
    const nm = s.name.toLowerCase();
    s.tier = /chorus|drop/.test(nm) ? "high" : /intro|outro|break/.test(nm) ? "low" : /build/.test(nm) ? "mid" : !hasEnergy || secs.length < 3 ? "mid" : s.energy >= hi ? "high" : s.energy <= lo ? "low" : "mid";
  }
  secs.forEach((s, i) => { s.drop = s.tier === "high" && i > 0 && secs[i - 1].tier !== "high"; });

  secs.forEach((s, si) => {
    if (s.end <= from || s.at >= to) return;
    const colors = plan.colors[si % plan.colors.length], lit = colors.filter(c => c[0] || c[1] || c[2]);
    const first = si === 0, last = si === secs.length - 1;
    const next = secs[si + 1];
    const buildAt = next?.drop ? Math.max(s.at, s.end - 4 * BAR) : Infinity;     // the 4 bars into a drop: together
    const playEnd = Math.min(s.end, buildAt);
    lanes.forEach((lane, li) => {
      const p = part(lane), react = REACT_OF[p], notes = NOTES_OF[p], cols = rot(colors, li + si);
      for (let a0 = s.at, ph = 0; a0 < playEnd - TL_LIMITS.minDurMs; a0 += 4 * BAR, ph++) {
        const e = Math.min(playEnd, a0 + 4 * BAR);
        const a = s.drop && a0 === s.at ? s.at + B : a0;                          // after the drop's impact
        if (a >= e) continue;
        const fadeIn = first && a <= s.at + 1 ? Math.min(Math.round(BAR * 2), Math.round((e - a) / 2)) : 0;
        const fadeOut = last && e >= s.end - 1 ? Math.min(Math.round(BAR * 4), Math.round((e - a) / 2)) : 0;
        const base = { fadeIn, fadeOut };
        if (p === "vocals") {
          add(lane, a, e, look(SOLID, [cols[0], BLACK, BLACK]), { ...base, react: { to: "vocals", bri: s.tier === "low" ? 75 : 90, sx: 0, ix: 0, ...(tl.stems?.pitch && !keepColors ? { hue: 80 } : {}) },
            ...(s.tier === "high" ? { beat: "flash", beatOn: on("vocal") } : {}) });
        } else if (p === "bass") {
          for (let b0 = a0, k = 0; b0 < e - TL_LIMITS.minDurMs; b0 += BAR, k++) {
            const b = Math.max(b0, a);
            add(lane, b, Math.min(e, b0 + BAR), look(SOLID, [lit[(k + ph) % lit.length], BLACK, BLACK]), { fadeIn: b0 === a0 ? fadeIn : 0, fadeOut: Math.min(e, b0 + BAR) >= e ? fadeOut : 0,
              beat: "pulse", beatOn: on("bassnote"), react: { to: "bassline", bri: s.tier === "low" ? 40 : 30, sx: 0, ix: 0 } });
          }
        } else if (p === "drums") {
          if (s.tier === "low") { add(lane, a, e, look(pick(pools.sparkle), cols), { ...base, react: { to: "drums", bri: 50, sx: 0, ix: 60 } }); continue; }
          for (let b0 = a0, k = 0; b0 < e - TL_LIMITS.minDurMs; b0 += BAR, k++) {
            const b = Math.max(b0, a), be = Math.min(e, b0 + BAR), pat = (k + ph + seed) % 3;
            if (be - b < TL_LIMITS.minDurMs) continue;
            if (pat === 1) {
              const kk = wipeKeysAt(be - b, s.tier === "high" ? B / 2 : B, lit, k * 4);
              add(lane, b, be, look(PCT, [lit[0], BLACK, BLACK], { sx: 255, ix: 0, rev: li % 2 === 1 }), { keys: kk });
            } else add(lane, b, be, look(pat === 0 ? SOLID : pools.high[(k + seed) % pools.high.length], rot(cols, k)), { beat: "flash", beatOn: on(pat === 0 ? "kick" : "snare"), react: { to: "drums", bri: 35, sx: 0, ix: 0 } });
          }
        } else if (p === "song") {
          add(lane, a, e, look(pick(pools[s.tier]), cols), { ...base, beat: s.tier === "low" ? null : "pulse", beatOn: s.tier === "low" ? undefined : on("kick"), react: { to: "level", bri: 40, sx: 0, ix: 0 } });
        } else {   // guitar, piano, other: the melody
          const fxi = s.tier === "low" ? pick(pools.low) : pools[s.tier][(ph + li + seed) % pools[s.tier].length];
          add(lane, a, e, look(fxi, cols), { ...base, react: { to: react, bri: s.tier === "low" ? 55 : 45, sx: 40, ix: 0 }, ...(s.tier === "high" && notes ? { beat: "flash", beatOn: on(notes) } : {}) });
        }
      }
    });
    // the build into the next drop: every controller together
    if (buildAt < s.end) {
      for (let t = buildAt, b = 0; t < s.end - TL_LIMITS.minDurMs; t += BAR, b++) {
        const e = Math.min(s.end, t + BAR), stage = Math.round((s.end - t) / BAR);
        if (stage >= 2) add(ALL_LANE, t, e, look(SOLID, [lit[b % lit.length], BLACK, BLACK]), { beat: n > 1 ? "chase" : "pulse", beatOn: stage === 2 ? "half" : "beat", keys: { bri: [[0, 140], [Math.round(e - t), 230]] } });
        else lanes.forEach((ln, li) => add(ln, t, e, look(PCT, [lit[0], BLACK, BLACK], { sx: 255, ix: 0, rev: li % 2 === 1 }), { beat: "flash", beatOn: "half", keys: { ix: [[0, 0], [Math.round(e - t), 100]] } }));
      }
    }
    // the drop: a white impact on every controller
    if (s.drop) lanes.forEach(ln => add(ln, s.at, s.at + B, look(SOLID, [impactColor, BLACK, BLACK]), { fadeOut: Math.round(B * 0.85) }));
  });

  // the song's big accents: a white flash on every controller
  for (const t0 of (hits.accent || []).filter(t => t >= from && t < to)) {
    const sec = secs.find(s => t0 >= s.at && t0 < s.end);
    if (!sec || sec.tier === "low" || (sec.drop && t0 - sec.at < BAR)) continue;
    const t = Math.round((tl.beatOffsetMs || 0) + Math.round((t0 - (tl.beatOffsetMs || 0)) / B) * B), len = Math.round(B * 0.75);
    if (cues.some(c => c.state.seg[0].fx === SOLID && c.fadeOut && Math.abs(c.at - t) < B && c.dur <= B + 1)) continue;
    for (const c of cues.slice()) if (c.controllerId !== ALL_LANE && c.at < t + len && c.at + c.dur > t) splitAround(c, t, t + len, cues, id);
    lanes.forEach(ln => add(ln, t, t + len, look(SOLID, [impactColor, BLACK, BLACK]), { fadeOut: Math.round(len * 0.85) }));
  }
  cues.sort((a, b) => a.at - b.at);
  return { cues, sections: secs.map(({ at, end, name, tier }) => ({ at: Math.round(at), end: Math.round(end), name, tier })), parts: Object.fromEntries(lanes.map(l => [l, part(l)])) };
}

// keyframes: Percent fills on each step and empties before the next; a new Color 1 each step (equal-time keys jump)
function wipeKeysAt(len, step, colors, k0 = 0) {
  const ix = [], col = [];
  for (let t = 0, k = k0; t < len - 10; t += step, k++) {
    const c = colors[k % colors.length];
    ix.push([t, 0], [t + step * 0.45, 100], [Math.min(len, t + step * 0.92), 200], [Math.min(len, t + step), 200]);
    col.push([t, c], [Math.min(len, t + step), c]);
  }
  return { ix: ix.map(p => [Math.round(p[0]), p[1]]), col: col.map(p => [Math.round(p[0]), p[1].slice()]) };
}
