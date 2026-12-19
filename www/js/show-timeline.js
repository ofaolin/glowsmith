// Timeline shows: cues on lanes, rendered with WLED's own effect code (the
// wasm engine). Shared by the server's player (lib/player.js streams these
// frames over DDP) and the timeline editor's preview (timeline.html), so the
// preview shows what the lights do. Plain ES module, no DOM: works in
// browsers and in Node. See docs/ARCHITECTURE.md "Shows" → "Timeline shows".
//
// Lanes: one per controller, one per prop (tl.props: a run or a section of a
// controller's lights, show-props.js), plus group lanes ("all" = every
// controller of the show, or a group from tl.groups). Per LED the most specific
// cue wins: a section's, a run's, the controller's own, a group's, then "all";
// within one kind, the last-starting cue that covers the moment plays.

import { renderMusicFx } from "./music-fx.js";   // Glowsmith's own effects (cue.state.gs)

export const TL_STEP_MS = 25;                 // 40 fps
export const TL_LIMITS = { cues: 2000, minDurMs: 50, maxDurationMs: 30 * 60000, segs: 16, stateBytes: 8192, groups: 16, sections: 200, keys: 64, energyStepMs: 50 };
export const BEAT_LOOKS = ["pulse", "flash", "strobe", "step", "chase"];
// what a beat look follows: the grid (every beat, half beat, bar) or the song's hits (tl.hits, found by the editor)
export const BEAT_ON = ["beat", "half", "bar", "kick", "snare", "hat", "vocal", "bassnote", "guitar", "piano", "other"];
// the song's separated instruments (tl.stems, made by the editor: www/js/stems.js)
export const STEM_NAMES = ["vocals", "drums", "bass", "guitar", "piano", "other"];
// "follow the music": the whole song (level, bass, treble) or one instrument ("bassline" is the bass track)
export const REACT_TO = ["level", "bass", "treble", "vocals", "drums", "bassline", "guitar", "piano", "other"];
const STEM_OF = { vocals: "vocals", drums: "drums", bassline: "bass", guitar: "guitar", piano: "piano", other: "other" };
// "accent" is a hit Glowsmith's own effects follow (music-fx.js); beat looks don't offer it (BEAT_ON)
const HIT_KEYS = new Set(["kick", "snare", "hat", "accent", "vocal", "bassnote", "guitar", "piano", "other"]);
export const KEY_PARAMS = ["bri", "sx", "ix", "col"];
export const ALL_LANE = "all";

/** a single-effect look over the whole lane */
export function effectState({ fx = 0, sx = 128, ix = 128, pal = 0, c1, c2, c3, col = [[255, 160, 60], [0, 0, 0], [0, 0, 0]], rev = false, mi = false } = {}) {
  const seg = { id: 0, fx, sx, ix, pal, col, rev, mi };
  if (c1 !== undefined) seg.c1 = c1;
  if (c2 !== undefined) seg.c2 = c2;
  if (c3 !== undefined) seg.c3 = c3;
  return { seg: [seg] };
}

// ------------------------------------------------------------------ the beat grid
/** beat times (ms) from the grid: bpm + offset, within [fromMs, toMs) */
export function beatGrid(tl, fromMs = 0, toMs = tl.durationMs) {
  if (!(tl.bpm > 0)) return [];
  const step = 60000 / tl.bpm, off = tl.beatOffsetMs || 0;
  const out = [];
  for (let k = Math.max(0, Math.ceil((fromMs - off) / step)), t = off + k * step; t < toMs && out.length < 20000; k++, t = off + k * step) out.push(t);
  return out;
}
/** the last beat at or before t, or null */
export function lastBeat(tl, t) {
  if (!(tl.bpm > 0)) return null;
  const step = 60000 / tl.bpm, off = tl.beatOffsetMs || 0;
  if (t < off) return null;
  return off + Math.floor((t - off) / step) * step;
}
/** which beat t is in (0 = the first beat), or -1 before it / without a grid */
export function beatIndex(tl, t) {
  if (!(tl.bpm > 0)) return -1;
  const off = tl.beatOffsetMs || 0;
  return t < off ? -1 : Math.floor((t - off) / (60000 / tl.bpm));
}
/** nearest beat to t (for snapping), or t when there is no grid */
export function snapToBeat(tl, t, subdiv = 1) {
  if (!(tl.bpm > 0)) return t;
  const step = 60000 / tl.bpm / subdiv, off = tl.beatOffsetMs || 0;
  return Math.max(0, off + Math.round((t - off) / step) * step);
}
/** bar lines (every 4 beats, from the downbeat: tl.downbeat = which beat is a bar's first, 0-3) */
export const barGrid = (tl, fromMs = 0, toMs = tl.durationMs) => beatGrid(tl, fromMs, toMs).filter(t => (((Math.round((t - (tl.beatOffsetMs || 0)) / (60000 / tl.bpm)) - (tl.downbeat || 0)) % 4) + 4) % 4 === 0);
/** is beat number k the first of a bar? */
export const isDownbeat = (tl, k) => (((k - (tl.downbeat || 0)) % 4) + 4) % 4 === 0;

/**
 * The last event at or before t that a beat look follows: { at, index } or null.
 *   beat / half / bar: the grid (bars from tl.downbeat); kick / snare / hat: tl.hits[on] (ms, sorted)
 */
export function lastEvent(tl, t, on = "beat") {
  if (HIT_KEYS.has(on)) {
    const a = tl.hits?.[on];
    if (!a?.length || t < a[0]) return null;
    let lo = 0, hi = a.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (a[mid] <= t) lo = mid; else hi = mid - 1; }
    return { at: a[lo], index: lo };
  }
  if (!(tl.bpm > 0)) return null;
  const beat = 60000 / tl.bpm, step = on === "half" ? beat / 2 : on === "bar" ? beat * 4 : beat;
  const off = (tl.beatOffsetMs || 0) + (on === "bar" ? (tl.downbeat || 0) * beat : 0);
  if (t < off) return null;
  const k = Math.floor((t - off) / step);
  return { at: off + k * step, index: k };
}

// ------------------------------------------------------------------ the song's loudness (tl.energy, made by the editor)
// tl.energy = { stepMs: 50, level: base64 bytes 0-255, bass: base64 bytes 0-255 } — one byte per step
const b64 = s => {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(s, "base64"));
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const energyCache = new WeakMap();
export function energyOf(tl) {
  const e = tl?.energy;
  if (!e || typeof e !== "object") return null;
  let d = energyCache.get(e);
  if (!d) {
    try { d = { stepMs: e.stepMs || TL_LIMITS.energyStepMs, level: b64(e.level || ""), bass: b64(e.bass || ""), high: b64(e.high || "") }; }
    catch { d = { stepMs: 50, level: new Uint8Array(0), bass: new Uint8Array(0), high: new Uint8Array(0) }; }
    energyCache.set(e, d);
  }
  return d;
}
/** the song's loudness ("level") or bass at t, 0-1 (0 without energy data) */
export function energyAt(tl, t, to = "level") {
  const stem = STEM_OF[to];
  const d = stem ? stemsOf(tl) : energyOf(tl);
  const a = stem ? d?.level[stem] : d?.[to === "bass" ? "bass" : to === "treble" ? "high" : "level"];
  if (!a?.length) return 0;
  const x = t / d.stepMs, i = Math.floor(x), f = x - i;
  const v0 = a[Math.min(a.length - 1, Math.max(0, i))], v1 = a[Math.min(a.length - 1, Math.max(0, i + 1))];
  return (v0 + (v1 - v0) * f) / 255;
}

// tl.stems = { stepMs, level: { vocals: base64, ... }, pitch: base64 | null, pitchRange: [lo, hi] }
const stemCache = new WeakMap();
export function stemsOf(tl) {
  const s = tl?.stems;
  if (!s || typeof s !== "object") return null;
  let d = stemCache.get(s);
  if (!d) {
    d = { stepMs: s.stepMs || TL_LIMITS.energyStepMs, level: {}, pitch: null, lo: s.pitchRange?.[0] ?? 48, hi: s.pitchRange?.[1] ?? 72 };
    try { for (const [k, v] of Object.entries(s.level || {})) d.level[k] = b64(v); if (s.pitch) d.pitch = b64(s.pitch); } catch { /* broken data: nothing to follow */ }
    stemCache.set(s, d);
  }
  return d;
}
/** the singer's note at t as 0-1 across the voice's range in the song (held through short gaps), or null */
export function pitchAt(tl, t) {
  const d = stemsOf(tl);
  if (!d?.pitch?.length) return null;
  let i = Math.min(d.pitch.length - 1, Math.max(0, Math.floor(t / d.stepMs)));
  for (let k = 0; k < 10 && i >= 0 && !d.pitch[i]; k++) i--;      // hold the last note ~0.5 s
  if (i < 0 || !d.pitch[i]) return null;
  return Math.min(1, Math.max(0, (d.pitch[i] - d.lo) / Math.max(1, d.hi - d.lo)));
}
/** a color for 0-1: red (low notes) through orange, yellow, green, blue to violet (high notes) */
export function hueColor(u) {
  const h = u * 280, c = 255, x = Math.round(c * (1 - Math.abs(((h / 60) % 2) - 1)));
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : [x, 0, c];
  return [r, g, b];
}

// ------------------------------------------------------------------ cues and lanes
/** the cue in a sorted list at t: the last-starting one that covers t */
export function cueAt(cues, t) {
  let hit = null;
  for (const c of cues) {
    if (c.at > t) break;
    if (t < c.at + c.dur) hit = c;
  }
  return hit;
}
const byStart = (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1);
/** the cues on one lane (a controller, a group or "all"), by start */
export const laneCues = (tl, laneId) => (tl.cues || []).filter(c => c.controllerId === laneId).sort(byStart);
/** the group lanes a controller is in: "all" and every group listing it */
export const groupsOf = (tl, controllerId) => [ALL_LANE, ...(tl.groups || []).filter(g => g.controllerIds.includes(controllerId)).map(g => g.id)];
/**
 * The controllers (and props) a lane plays on (`order`: the show's controller ids): "all" and a group of
 * controllers in the show's order; a group with props in it in the group's own order (its members' place
 * for the chase and the "group" axis); a controller or a prop itself.
 */
export function laneMembers(tl, laneId, order) {
  if (laneId === ALL_LANE) return order.slice();
  const g = (tl.groups || []).find(x => x.id === laneId);
  if (g) {
    const props = tl.props?.length ? new Set(tl.props.map(p => p.id)) : null;
    if (props && g.controllerIds.some(id => props.has(id))) return g.controllerIds.filter(id => props.has(id) || order.includes(id));
    return order.filter(id => g.controllerIds.includes(id));
  }
  return order.includes(laneId) || (tl.props || []).some(p => p.id === laneId) ? [laneId] : [];
}
export const isGroupLane = (tl, laneId) => laneId === ALL_LANE || (tl.groups || []).some(g => g.id === laneId);
/** the prop (tl.props: a run or a section of a controller's lights) a lane is, or null */
export const propOf = (tl, laneId) => (tl.props || []).find(p => p.id === laneId) || null;

/** a keyframed value at time `into` the cue (linear between keys; held before the first and after the last) */
export function keyValue(keys, into) {
  if (!keys?.length) return undefined;
  if (into <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [t1, v1] = keys[i];
    if (into <= t1) {
      const [t0, v0] = keys[i - 1], f = t1 > t0 ? (into - t0) / (t1 - t0) : 1;
      return Array.isArray(v0) ? v0.map((x, j) => Math.round(x + (v1[j] - x) * f)) : v0 + (v1 - v0) * f;
    }
  }
  return keys.at(-1)[1];
}

/**
 * Levels for cue `c` at show time t: { k (brightness factor), flash (white mix),
 * sx, ix (absolute, or undefined = the look's own), col0 (Color 1 or undefined), step (color rotation) }.
 * member: { index, count } — this controller's place in a group cue (for "chase").
 */
export function cueLevels(tl, c, t, member = null) {
  const into = t - c.at, left = c.at + c.dur - t;
  const kb = keyValue(c.keys?.bri, into);
  let k = (kb ?? c.bri ?? 255) / 255, flash = 0, step = 0;
  if (c.fadeIn > 0 && into < c.fadeIn) k *= Math.max(0, into / c.fadeIn);
  if (c.fadeOut > 0 && left < c.fadeOut) k *= Math.max(0, left / c.fadeOut);
  if (c.beat) {
    const ev = lastEvent(tl, t, c.beatOn || "beat");
    const dt = ev ? t - ev.at : Infinity, n = ev ? ev.index : -1;
    const fast = c.beatOn === "half" || c.beatOn === "hat";   // quicker decays for quicker events
    if (c.beat === "pulse") k *= 0.25 + 0.75 * Math.exp(-dt / (fast ? 90 : 180));
    else if (c.beat === "flash") flash = 0.9 * Math.exp(-dt / (fast ? 50 : 90));
    else if (c.beat === "strobe") k *= dt < (fast ? 40 : 70) ? 1 : 0;
    else if (c.beat === "step") step = Math.max(0, n);
    else if (c.beat === "chase") {
      if (member && member.count > 1) k *= n >= 0 && n % member.count === member.index ? 1 : 0.06;
      else k *= 0.25 + 0.75 * Math.exp(-dt / 180);
    }
  }
  let sx = keyValue(c.keys?.sx, into), ix = keyValue(c.keys?.ix, into);
  let col0 = keyValue(c.keys?.col, into);
  const r = c.react;
  const seg0Col = x => (x.state?.seg?.[0]?.col?.[0] || [255, 255, 255]).slice(0, 3);
  if (r && (r.bri || r.sx || r.ix)) {
    const e = energyAt(tl, t, r.to);
    if (r.bri) { const a = r.bri / 100; k *= (1 - a) + a * e; }
    const seg0 = c.state?.seg?.[0] || {};
    if (r.sx) { const a = r.sx / 100, base = sx ?? seg0.sx ?? 128; sx = base * (1 - a) + 255 * e * a; }
    if (r.ix) { const a = r.ix / 100, base = ix ?? seg0.ix ?? 128; ix = base * (1 - a) + 255 * e * a; }
  }
  if (r?.hue) {   // Color 1 follows the singer's notes
    const u = pitchAt(tl, t);
    if (u !== null) {
      const a = r.hue / 100, base = col0 || seg0Col(c), hc = hueColor(u);
      col0 = base.map((v, i) => Math.round(v * (1 - a) + hc[i] * a));
    }
  }
  return { k, flash, sx: sx === undefined ? undefined : Math.round(Math.min(255, Math.max(0, sx))), ix: ix === undefined ? undefined : Math.round(Math.min(255, Math.max(0, ix))), col0, step };
}

const hash = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

/** the cue in a list sorted by start at t (as cueAt), by binary search: maxDur = the list's longest cue */
export function cueAtSorted(cues, t, maxDur) {
  let lo = 0, hi = cues.length - 1, i = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (cues[mid].at <= t) { i = mid; lo = mid + 1; } else hi = mid - 1; }
  for (; i >= 0 && cues[i].at + maxDur > t; i--) if (t < cues[i].at + cues[i].dur) return cues[i];
  return null;
}
const maxDurOf = cues => cues.reduce((m, c) => Math.max(m, c.dur), 0);
/** is a WLED look (not one of Glowsmith's own) due on these cues (sorted by start) in (from, to]? */
function wledStartsIn(cues, from, to) {
  let lo = 0, hi = cues.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cues[mid].at <= from) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < cues.length && cues[i].at <= to; i++) if (!cues[i].state?.gs) return true;
  return false;
}

// Props' WLED engines, shared by every lane on the page (or server). Each is a
// wasm instance with its own memory, and browsers allow only so many per page
// (Chromium ~124: past that new ones fail, the effect picker's included), so a
// prop gets one only while a WLED look of its plays or is about to (aheadMs),
// gives it back after idleMs without one, and in a browser at most `cap` live
// at once (the least recently used idle one makes room; while none is free the
// prop shows what's under it). The server keeps them lazy but uncapped.
const wall = () => globalThis.performance?.now?.() ?? Date.now();
export const PROP_ENGINES = {
  cap: typeof document !== "undefined" ? 24 : Infinity,
  aheadMs: 1500,    // made this long before a WLED look starts (making one takes a few ms to tens of ms)
  idleMs: 4000,     // kept this long after its last use (scrubbing back and forth doesn't remake it)
  busyMs: 250,      // used within this: in use, never taken for another prop
  slots: new Set(), // props holding an engine or making one
};
function dropEngine(s) {
  s.eng?.destroy();
  s.eng = null; s.engP = null; s.cur = null;
  PROP_ENGINES.slots.delete(s);
}
function evictIdle(now) {
  let old = null;
  for (const s of PROP_ENGINES.slots) if (s.eng && now - s.usedAt > PROP_ENGINES.busyMs && (!old || s.usedAt < old.usedAt)) old = s;
  if (!old) return false;
  dropEngine(old);
  return true;
}

// A WLED look on an engine: `slot` is { eng, leds, cur, curSig, segs, dyn } (the controller itself, or a prop)
function applyCue(slot, c) {
  const e = slot.eng;
  e.seed(hash(c.id));
  // every segment back to "off" and Solid first: changing the effect resets WLED's segment state, so a cue always starts the same way
  const clear = [];
  for (let id = 1; id < TL_LIMITS.segs; id++) clear.push({ id, stop: 0 });
  e.setState({ on: true, bri: 255, transition: 0, seg: [{ id: 0, start: 0, stop: slot.leds, fx: 0, frz: false }, ...clear] });
  const segs = (c.state?.seg || []).map((s, i) => {
    const x = { ...s, id: s.id ?? i };
    if (x.start === undefined) x.start = 0;
    if (x.stop === undefined || x.stop > slot.leds) x.stop = slot.leds;
    return x;
  });
  e.setState({ on: true, bri: 255, transition: 0, ...c.state, seg: segs });
  slot.cur = c; slot.curSig = JSON.stringify(c); slot.segs = segs; slot.dyn = "";
}
// speed / intensity / Color 1 that change while the cue plays (keyframes, following the music, color steps)
function dynamicPatch(slot, c, lv) {
  if (lv.sx === undefined && lv.ix === undefined && !lv.col0 && !(c.beat === "step")) return;
  const segs = slot.segs || [];
  const patch = segs.map(s => {
    const p = { id: s.id };
    if (lv.sx !== undefined) p.sx = lv.sx;
    if (lv.ix !== undefined) p.ix = lv.ix;
    let col = s.col ? s.col.map(x => x) : null;
    if (lv.col0) { col = col || [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; col[0] = lv.col0; }
    if (c.beat === "step" && col) {
      const lit = col.filter(x => Array.isArray(x) && (x[0] || x[1] || x[2]));
      if (lit.length > 1) { const n = lv.step % lit.length; col = [...lit.slice(n), ...lit.slice(0, n)].concat(col.slice(lit.length)); }
    }
    if (col) p.col = col;
    return p;
  });
  const sig = JSON.stringify(patch);
  if (sig === slot.dyn) return;
  slot.dyn = sig;
  slot.eng.setState({ seg: patch });
}
// a cue under the playhead that was changed restarts with its new look
const stale = (tl, slot) => { if (!slot.cur) return; const now = (tl.cues || []).find(c => c.id === slot.cur.id); if (!now || JSON.stringify(now) !== slot.curSig) slot.cur = null; };

/**
 * One controller: renders the cues on its lane, its group lanes and its props' lanes.
 *   const lane = await LaneRenderer.create({ createEngine, leds, timeline, controllerId, order, positions });
 *   const rgb = lane.render(tShowMs, clockMs);   // Uint8Array(leds*3), reused
 * order: the show's controller ids (for "all" and the chase across a group).
 * clockMs must never go backwards (WLED's effects run on it); tShowMs may
 * (loops, seeks): a cue (re)starts whenever the cue under t changes or t jumps back.
 *
 * Per LED the most specific cue wins: a section prop's > a run prop's > the controller's own > a group's > "all".
 * Props come from tl.props (show-props.js); a prop's look is drawn for its LEDs only, in order across its
 * ranges: Glowsmith's looks with the prop's LED count and positions, WLED's on an engine of the prop's
 * size (made shortly before a WLED look of the prop plays and given back when idle: PROP_ENGINES; until
 * it's ready the prop shows what's under it).
 * `ready`: a promise for the engines being made; `onEngine`: called when one is ready (the editor redraws).
 * `at`: where playing starts: the props' engines needed there are made before create() resolves.
 */
export class LaneRenderer {
  // positions: this controller's LEDs in the house (house-map.js), for Glowsmith's own effects that cross it
  static async create({ createEngine, leds, timeline, controllerId, matrix = null, order = null, positions = null, at = 0 }) {
    const eng = await createEngine({ ledCount: leds, seed: 1, matrix: matrix || undefined });
    const r = new LaneRenderer(eng, leds, timeline, controllerId, order, positions, createEngine);
    await r.prime(at);
    return r;
  }
  constructor(eng, leds, timeline, controllerId, order = null, positions = null, createEngine = null) {
    this.eng = eng; this.leds = leds; this.controllerId = controllerId; this.createEngine = createEngine;
    this.positions = positions; this.fxBuf = new Uint8Array(leds * 3); this.fxCtx = null;
    this.order = order || [controllerId];
    this.out = new Uint8Array(leds * 3);
    this.cur = null; this.lastT = -Infinity; this.lastClock = 0; this.dyn = "";
    this.props = new Map();   // prop id → its state (see #prop)
    this.active = [];         // the props with cues, runs before sections (drawn in this order: the last wins)
    this.ready = Promise.resolve(); this.onEngine = null;
    this.pending = new Set(); this.swept = 0;
    this.setTimeline(timeline);
  }
  setTimeline(tl) {
    this.tl = tl;
    this.own = laneCues(tl, this.controllerId);
    const groups = new Set(groupsOf(tl, this.controllerId));
    // a group's cues beat "all"'s: the more specific lane wins
    this.groupCues = (tl.cues || []).filter(c => c.controllerId !== ALL_LANE && groups.has(c.controllerId)).sort(byStart);
    this.allCues = laneCues(tl, ALL_LANE);
    this.ownMax = maxDurOf(this.own); this.groupMax = maxDurOf(this.groupCues); this.allMax = maxDurOf(this.allCues);
    this.members = new Map();
    for (const g of groups) {
      const m = laneMembers(tl, g, this.order);
      this.members.set(g, { index: m.indexOf(this.controllerId), count: m.length });
    }
    stale(tl, this);
    this.#setProps(tl);
    this.prime(Number.isFinite(this.lastT) ? this.lastT : 0);
  }
  // this controller's props: their LEDs, positions and cues (state kept for props that stay the same)
  #setProps(tl) {
    const mine = (tl.props || []).filter(p => p.controllerId === this.controllerId && Array.isArray(p.ranges));
    const next = new Map();
    for (const p of mine) {
      const sig = JSON.stringify(p.ranges.map(([a, b]) => [Math.max(0, a), Math.min(this.leds, b)]).filter(([a, b]) => b > a));
      let s = this.props.get(p.id);
      if (s && s.sig !== sig) { s.dead = true; dropEngine(s); s = null; }
      if (!s) s = this.#prop(p, sig);
      s.prop = p;
      next.set(p.id, s);
    }
    for (const [id, s] of this.props) if (next.get(id) !== s) { s.dead = true; dropEngine(s); }
    this.props = next;
    const byLane = new Map();   // lane id → [state, …]: a prop's own lane and the groups it's in
    for (const s of next.values()) { s.own = []; s.grp = []; s.members = new Map(); if (s.n) byLane.set(s.prop.id, [s]); }
    for (const g of tl.groups || []) {
      const ss = g.controllerIds.map(id => next.get(id)).filter(s => s?.n);
      if (!ss.length) continue;
      byLane.set(g.id, ss);
      const m = laneMembers(tl, g.id, this.order);
      for (const s of ss) s.members.set(g.id, { index: m.indexOf(s.prop.id), count: m.length });
    }
    for (const c of tl.cues || []) for (const s of byLane.get(c.controllerId) || []) (c.controllerId === s.prop.id ? s.own : s.grp).push(c);
    this.active = [];
    for (const s of next.values()) {
      if (!s.own.length && !s.grp.length) { dropEngine(s); continue; }
      s.own.sort(byStart); s.grp.sort(byStart);
      s.ownMax = maxDurOf(s.own); s.grpMax = maxDurOf(s.grp);
      stale(tl, s);
      this.active.push(s);
    }
    this.active.sort((a, b) => (a.prop.kind === "section") - (b.prop.kind === "section"));   // stable: tl.props order within a kind
  }
  /** Makes the engines of props with a WLED look at or just after t; → this.ready (them being made). */
  prime(t) {
    const now = wall();
    for (const s of this.active) if (this.#wledNear(s, t)) this.#want(s, now);
    return this.ready;
  }
  // does prop `s` play a WLED look at t or start one within PROP_ENGINES.aheadMs (past the end: from the start, for loops)?
  #wledNear(s, t) {
    const c = cueAtSorted(s.own, t, s.ownMax || 0) || cueAtSorted(s.grp, t, s.grpMax || 0);
    if (c) return !c.state?.gs;
    const to = t + PROP_ENGINES.aheadMs, dur = this.tl.durationMs || Infinity;
    if (wledStartsIn(s.own, t, to) || wledStartsIn(s.grp, t, to)) return true;
    return to >= dur && (wledStartsIn(s.own, -1, to - dur) || wledStartsIn(s.grp, -1, to - dur));
  }
  // an engine for prop `s`, made in the background (never waited for by a frame)
  #want(s, now) {
    if (s.eng || s.engP || s.failed || s.dead || !this.createEngine) return;
    if (PROP_ENGINES.slots.size >= PROP_ENGINES.cap && !evictIdle(now)) return;   // all in use: try again on a later frame
    s.usedAt = now;
    PROP_ENGINES.slots.add(s);
    let made;
    try { made = Promise.resolve(this.createEngine({ ledCount: s.n, seed: 1 })); } catch (e) { made = Promise.reject(e); }
    const p = s.engP = made.then(e => {
      if (s.dead || s.engP !== p) { e.destroy(); return; }
      s.engP = null; s.eng = e; s.cur = null; s.usedAt = wall();
      this.onEngine?.();
    }, () => { if (s.engP === p) { s.engP = null; s.failed = true; PROP_ENGINES.slots.delete(s); } });
    this.pending.add(p);
    p.then(() => this.pending.delete(p));
    this.ready = Promise.all([...this.pending]);
  }
  // engines of props with no WLED look near t, unused for idleMs, go back
  #sweep(t, now) {
    for (const s of this.props.values()) {
      if (!s.eng) continue;
      if (this.#wledNear(s, t)) s.usedAt = now;
      else if (now - s.usedAt > PROP_ENGINES.idleMs) dropEngine(s);
    }
  }
  #prop(p, sig) {
    const ranges = JSON.parse(sig), n = ranges.reduce((k, [a, b]) => k + b - a, 0), idx = new Uint32Array(n);
    let j = 0;
    for (const [a, b] of ranges) for (let i = a; i < b; i++) idx[j++] = i;
    const s = { prop: p, sig, idx, n, leds: n, buf: new Uint8Array(n * 3), pos: null, fxCtx: null, eng: null, engP: null, usedAt: 0, failed: false, cur: null, curSig: "", segs: null, dyn: "", dead: false };
    this.#propPos(s);
    return s;
  }
  // a prop's LEDs in the house: the subset of this controller's positions, so x / y / radial stay in house coordinates
  #propPos(s) {
    s.fxCtx = null;
    const p = this.positions;
    if (!p) { s.pos = null; return; }
    s.pos = new Float32Array(s.n * 2);
    for (let j = 0; j < s.n; j++) { const i = s.idx[j]; s.pos[j * 2] = p[i * 2] ?? 0; s.pos[j * 2 + 1] = p[i * 2 + 1] ?? 0; }
  }
  /** this controller's LEDs in the house (house-map.js), when they're known */
  setPositions(p) { this.positions = p || null; this.fxCtx = null; for (const s of this.props.values()) this.#propPos(s); }
  /** the cue playing on this controller as a whole at t (not its props') */
  cueAt(t) { return cueAtSorted(this.own, t, this.ownMax) || cueAtSorted(this.groupCues, t, this.groupMax) || cueAtSorted(this.allCues, t, this.allMax); }
  /** the cue playing on a prop at t, or null */
  propCueAt(propId, t) { const s = this.props.get(propId); return s ? cueAtSorted(s.own, t, s.ownMax || 0) || cueAtSorted(s.grp, t, s.grpMax || 0) : null; }
  render(t, clock = t) {
    const out = this.out;
    const c = this.cueAt(t);
    const back = t < this.lastT;
    if (back) this.cur = null;   // jumped back: start the cue again
    this.lastT = t;
    if (clock < this.lastClock) clock = this.lastClock;
    this.lastClock = clock;
    if (!c) { out.fill(0); this.cur = null; }
    else {
      const member = c.controllerId === this.controllerId ? null : this.members.get(c.controllerId);
      const lv = cueLevels(this.tl, c, t, member);
      let rgb;
      if (c.state?.gs) {   // Glowsmith's own effects (music-fx.js): drawn from the song at show time t
        this.cur = c;
        if (!this.fxCtx || this.fxCtx.member !== member) this.fxCtx = { leds: this.leds, pos: this.positions, member, _c: null };
        Object.assign(this.fxCtx, { t, tc: t - c.at, tl: this.tl, seed: hash(c.id) % 9973 });
        rgb = renderMusicFx(c.state.gs, this.fxCtx, this.fxBuf);
      } else {
        if (this.cur !== c && this.cur?.id !== c.id) applyCue(this, c);
        else if (this.cur !== c) { this.cur = c; }
        dynamicPatch(this, c, lv);
        rgb = this.eng.render(clock);
      }
      const { k, flash } = lv;
      const n = Math.min(out.length, rgb.length);
      if (k >= 0.999 && flash <= 0.001) out.set(rgb.subarray(0, n));
      else for (let i = 0; i < n; i++) { const v = rgb[i] * k; out[i] = v + (255 - v) * flash; }
      if (n < out.length) out.fill(0, n);
    }
    const now = wall();
    for (const s of this.active) this.#renderProp(s, t, clock, back, now);
    if (now - this.swept > 500) { this.swept = now; this.#sweep(t, now); }
    return out;
  }
  // a prop's cue drawn over the controller's pixels, on the prop's LEDs only
  #renderProp(s, t, clock, back, now) {
    if (back) s.cur = null;
    const c = cueAtSorted(s.own, t, s.ownMax) || cueAtSorted(s.grp, t, s.grpMax);
    if (!s.eng && !s.engP && (c ? !c.state?.gs : this.#wledNear(s, t))) this.#want(s, now);   // a WLED look now or soon
    if (!c) { s.cur = null; return; }
    const member = c.controllerId === s.prop.id ? null : s.members.get(c.controllerId) || null;
    if (!c.state?.gs && !s.eng) return;   // its engine isn't ready yet: what's under it shows
    const lv = cueLevels(this.tl, c, t, member);
    let rgb;
    if (c.state?.gs) {
      s.cur = c;
      if (!s.fxCtx || s.fxCtx.member !== member) s.fxCtx = { leds: s.n, pos: s.pos, member, _c: null };
      Object.assign(s.fxCtx, { t, tc: t - c.at, tl: this.tl, seed: hash(c.id) % 9973 });
      rgb = renderMusicFx(c.state.gs, s.fxCtx, s.buf);
    } else {
      if (s.cur !== c && s.cur?.id !== c.id) applyCue(s, c);
      else if (s.cur !== c) s.cur = c;
      dynamicPatch(s, c, lv);
      s.usedAt = now;
      rgb = s.eng.render(clock);
    }
    const { k, flash } = lv, out = this.out, idx = s.idx, n = Math.min(s.n, (rgb.length / 3) | 0);
    if (k >= 0.999 && flash <= 0.001) for (let j = 0; j < n; j++) { const o = idx[j] * 3, i = j * 3; out[o] = rgb[i]; out[o + 1] = rgb[i + 1]; out[o + 2] = rgb[i + 2]; }
    else for (let j = 0; j < n; j++) {
      const o = idx[j] * 3, i = j * 3;
      for (let ch = 0; ch < 3; ch++) { const v = rgb[i + ch] * k; out[o + ch] = v + (255 - v) * flash; }
    }
    for (let j = n; j < s.n; j++) { const o = idx[j] * 3; out[o] = out[o + 1] = out[o + 2] = 0; }
  }
  destroy() {
    this.eng?.destroy(); this.eng = null;
    for (const s of this.props.values()) { s.dead = true; dropEngine(s); }
    this.props.clear(); this.active = [];
  }
}
