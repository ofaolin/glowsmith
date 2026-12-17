// Glowsmith's own effects for timeline shows: drawn by code from the song (its notes, hits, loudness per
// instrument and chords), not by WLED. A show streams finished pixels, so a look can be anything: these
// play the music note by note. Pure functions of the show's time (a seek or a loop looks the same), shared
// by the server's player and the editor's preview (LaneRenderer in show-timeline.js).
//
// A cue's look: state.gs = { fx, src?, col: [[r,g,b], …], axis?, …params } or { fx: "stack", layers: [gs, …] }
//
//   notes    each note of an instrument lights a spot placed by its pitch (low → high), attack, hold, release
//   hits     drum hits (or any instrument's notes, or the beat grid): a fill, sparkles, a ripple or a chase
//   level    a bar that rises with an instrument's loudness (from the start, or from the middle out)
//   sweep    a band crossing the house (or the strip) once every few beats, locked to the beat grid
//   wave     the colors flowing across the house, a cycle every few beats; brighter when the music is louder
//   glow     the colors swelling with an instrument's loudness (pads, the bass as a floor)
//   chord    the colors of the song's chords: each chord its color, changing with the harmony
//   sparkle  twinkles whose number follows an instrument's loudness (hi-hats, strings)
//   stack    layers drawn over each other (the brightest wins): a chord wash under notes, kick flashes on top
//
// axis: where along the lights an effect runs. "strip" (the controller's LEDs in order), "x" / "y" (across /
// up the house, from your layouts: house-map.js), "radial" (out from the middle of the house), "group" (along
// the controllers of a group lane in turn).
//
//   renderMusicFx(gs, { t, tc, leds, pos, member, tl, seed }, out)   → out (Uint8Array leds*3)
//   validateMusicFx(gs) → a clean copy (throws Error with a message)
import { energyAt, lastEvent } from "./show-timeline.js";

export const LEAD_MS = 25;             // events are drawn this much early: the attack peaks on the note, after the lights' latency
const LEVEL_SRC = ["level", "bass", "treble", "vocals", "drums", "bassline", "guitar", "piano", "other"];
const NOTE_SRC = ["vocals", "piano", "guitar", "other", "bass"];
const EVENT_SRC = ["kick", "snare", "hat", "accent", "vocal", "bassnote", "guitar", "piano", "other", "beat", "half", "bar"];
export const AXES = ["strip", "x", "y", "radial", "group"];
const num = (min, max, def, name) => ({ min, max, def, name });

/** the effects and their settings (the editor's inspector and the server's validation use these) */
export const MUSIC_FX = {
  notes: { name: "Notes", hint: "Each note lights a spot placed by its pitch, low to high, with attack and decay", src: NOTE_SRC, srcDef: "vocals",
    params: { width: num(2, 60, 12, "Spot size"), decay: num(50, 3000, 400, "Ring out (ms)"), pitchColor: num(0, 1, 0, "Color by pitch") } },
  hits: { name: "Hits", hint: "Drum hits (or an instrument's notes, or the beat): a fill, sparkles, a ripple or a chase", src: EVENT_SRC, srcDef: "kick",
    styles: ["fill", "sparkle", "ripple", "chase"], params: { decay: num(40, 2000, 260, "Decay (ms)"), amount: num(5, 100, 100, "Amount") } },
  level: { name: "Level", hint: "A bar that rises with an instrument's loudness", src: LEVEL_SRC, srcDef: "level",
    params: { mirror: num(0, 1, 0, "From the middle"), gain: num(50, 300, 130, "Gain") } },
  sweep: { name: "Sweep", hint: "A band crossing the house on the beat", src: null,
    styles: ["forward", "back", "pingpong", "out"], params: { every: num(1, 16, 4, "Every (beats)"), width: num(3, 80, 18, "Width"), tail: num(0, 100, 50, "Tail") } },
  wave: { name: "Wave", hint: "The colors flowing across the house, brighter when the music is louder", src: LEVEL_SRC, srcDef: "level",
    params: { every: num(1, 64, 8, "A cycle every (beats)"), amount: num(0, 100, 60, "Follows the music"), floor: num(0, 100, 35, "Darkest") } },
  glow: { name: "Glow", hint: "The colors swelling with an instrument", src: LEVEL_SRC, srcDef: "level",
    params: { amount: num(0, 100, 80, "Follows the music"), floor: num(0, 100, 15, "Darkest"), release: num(50, 2000, 350, "Release (ms)") } },
  chord: { name: "Chord colors", hint: "Each chord its color: the lights change with the harmony", src: null,
    params: { fade: num(0, 1000, 180, "Change over (ms)"), floor: num(0, 100, 100, "Brightness") } },
  sparkle: { name: "Sparkle", hint: "Twinkles that follow an instrument's loudness", src: LEVEL_SRC, srcDef: "treble",
    params: { density: num(1, 100, 30, "Density"), decay: num(40, 1500, 220, "Twinkle (ms)") } },
  stack: { name: "Layers", hint: "Effects drawn over each other", src: null, params: {} },
};
export const MUSIC_FX_KEYS = Object.keys(MUSIC_FX);

// ---------------------------------------------------------------- helpers
const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
function hash(a, b = 0, c = 0) { let h = (a * 374761393 + b * 668265263 + c * 2246822519) >>> 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }
const WHITE = [255, 255, 255];
const colorsOf = gs => (Array.isArray(gs.col) && gs.col.length ? gs.col : [WHITE]);
function gradient(cols, f) {   // f 0-1 across the colors
  if (cols.length === 1) return cols[0];
  const x = clamp01(f) * (cols.length - 1), i = Math.min(cols.length - 2, Math.floor(x)), k = x - i, a = cols[i], b = cols[i + 1];
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}
function hue(h) {   // 0-1 → a saturated color
  const f = n => { const k = (n + h * 6) % 6; return 255 * (1 - Math.max(0, Math.min(k, 4 - k, 1))); };
  return [f(5), f(3), f(1)];
}
// an LED's place along the effect's axis, 0-1
function coords(axis, ctx) {
  const n = ctx.leds, out = ctx._c?.[axis];
  if (out) return out;
  const c = new Float32Array(n), p = ctx.pos;
  for (let i = 0; i < n; i++) {
    const u = n > 1 ? i / (n - 1) : 0.5;
    if (axis === "x" && p) c[i] = p[i * 2];
    else if (axis === "y" && p) c[i] = 1 - p[i * 2 + 1];
    else if (axis === "radial" && p) c[i] = Math.min(1, Math.hypot(p[i * 2] - 0.5, p[i * 2 + 1] - 0.5) / 0.7071);
    else if (axis === "group" && ctx.member && ctx.member.count > 1) c[i] = (ctx.member.index + u) / ctx.member.count;
    else c[i] = u;
  }
  (ctx._c ||= {})[axis] = c;
  return c;
}
// attack, then an exponential decay (to ~5% after `decay` ms)
const env = (dt, attack, decay) => dt < 0 ? 0 : dt < attack ? dt / attack : Math.exp(-3 * (dt - attack) / Math.max(1, decay));
// a smoothed loudness: rises at once, falls over `release` ms (the last few steps, so it's the same after a seek)
function smoothLevel(tl, t, src, release = 300) {
  let v = 0;
  for (let k = 0; k * 50 <= release * 1.5; k++) v = Math.max(v, energyAt(tl, t - k * 50, src) * Math.exp(-3 * k * 50 / release));
  return v;
}
// the last events at or before t (newest first), up to `max`, within `win` ms
function recentEvents(tl, t, on, win, max = 4) {
  const out = [], last = lastEvent(tl, t, on);
  if (!last) return out;
  const a = ["beat", "half", "bar"].includes(on) ? null : tl.hits?.[on];
  const step = a ? 0 : (on === "half" ? 30000 : on === "bar" ? 240000 : 60000) / tl.bpm;
  for (let k = 0; k < max; k++) {
    const idx = last.index - k, at = a ? a[idx] : last.at - k * step;
    if (idx < 0 || at === undefined || t - at > win) break;
    out.push({ at, index: idx });
  }
  return out;
}
// an instrument's notes ([[at, midi, dur], …] sorted) sounding near t
const noteCache = new WeakMap();
function notesOf(tl, src) {
  const list = tl.notes?.[src];
  if (!Array.isArray(list) || !list.length) return null;
  let d = noteCache.get(list);
  if (!d) {
    let lo = 127, hi = 0;
    for (const n of list) { if (n[1] < lo) lo = n[1]; if (n[1] > hi) hi = n[1]; }
    if (hi - lo < 12) { const m = (hi + lo) / 2; lo = m - 6; hi = m + 6; }
    d = { list, lo, hi, maxDur: Math.max(...list.map(n => n[2] || 0)) };
    noteCache.set(list, d);
  }
  return d;
}
function firstAfter(list, t) { let lo = 0, hi = list.length; while (lo < hi) { const m = (lo + hi) >> 1; if (list[m][0] <= t) lo = m + 1; else hi = m; } return lo; }

function put(out, i, c, v) {   // the brightest wins
  const o = i * 3, r = c[0] * v, g = c[1] * v, b = c[2] * v;
  if (r > out[o]) out[o] = r; if (g > out[o + 1]) out[o + 1] = g; if (b > out[o + 2]) out[o + 2] = b;
}

// ---------------------------------------------------------------- the effects (each draws over `out`, brightest wins)
const P = (gs, k) => gs[k] ?? MUSIC_FX[gs.fx].params[k]?.def;

const DRAW = {
  notes(gs, ctx, out) {
    const d = notesOf(ctx.tl, gs.src || "vocals");
    if (!d) return;
    const t = ctx.t + LEAD_MS, decay = P(gs, "decay"), w = P(gs, "width") / 200, cols = colorsOf(gs), c = coords(gs.axis || "strip", ctx);
    const i1 = firstAfter(d.list, t);
    for (let k = i1 - 1; k >= 0; k--) {
      const [at, midi, dur = 200] = d.list[k], dt = t - at;
      if (dt > d.maxDur + decay * 1.5) break;
      // the attack, settling to a held level while the note sounds, then ringing out
      const v = dt < 0 ? 0 : dt < dur ? Math.max(0.55, env(dt, 12, 250)) : 0.55 * Math.exp(-3 * (dt - dur) / decay);
      if (v < 0.02) continue;
      const p = (midi - d.lo) / Math.max(1, d.hi - d.lo);
      const col = P(gs, "pitchColor") ? (cols.length > 1 ? cols[((midi % 12) + 12) % 12 % cols.length] : hue((midi % 12) / 12)) : cols[k % cols.length];
      for (let i = 0; i < ctx.leds; i++) { const x = Math.abs(c[i] - p) / w; if (x < 1) put(out, i, col, v * (1 - x * x)); }
    }
  },
  hits(gs, ctx, out) {
    const on = gs.src || "kick", decay = P(gs, "decay"), amt = P(gs, "amount") / 100, cols = colorsOf(gs), style = gs.style || "fill";
    const ev = recentEvents(ctx.tl, ctx.t + LEAD_MS, on, decay * 1.6, 4);
    const c = coords(gs.axis || "strip", ctx), n = ctx.leds;
    for (const e of ev) {
      const dt = ctx.t + LEAD_MS - e.at, v = env(dt, 10, decay);
      if (v < 0.02) continue;
      const col = cols[e.index % cols.length];
      if (style === "fill") { for (let i = 0; i < n; i++) put(out, i, col, v * (amt >= 1 ? 1 : hash(i, e.index, 7) < amt ? 1 : 0)); }
      else if (style === "sparkle") { for (let i = 0; i < n; i++) if (hash(i, e.index, ctx.seed) < amt * 0.35) put(out, i, col, v); }
      else if (style === "ripple") {   // a ring going out from the middle (radial axis: of the house)
        const r = clamp01(dt / decay) * 1.1, w = 0.12;
        const cc = gs.axis && gs.axis !== "strip" ? c : coords("strip", ctx).map(u => Math.abs(u - 0.5) * 2);
        for (let i = 0; i < n; i++) { const x = Math.abs(cc[i] - r) / w; if (x < 1) put(out, i, col, (1 - x) * Math.max(0.25, 1 - dt / decay) * amt); }
      } else {   // chase: each hit lights the next part, in turn
        const parts = 4, k = e.index % parts;
        for (let i = 0; i < n; i++) if (Math.min(parts - 1, Math.floor(c[i] * parts)) === k) put(out, i, col, v * amt);
      }
    }
  },
  level(gs, ctx, out) {
    const lv = clamp01(smoothLevel(ctx.tl, ctx.t, gs.src || "level", 250) * P(gs, "gain") / 100), cols = colorsOf(gs), c = coords(gs.axis || "strip", ctx), mirror = P(gs, "mirror");
    for (let i = 0; i < ctx.leds; i++) {
      const u = mirror ? Math.abs(c[i] - 0.5) * 2 : c[i];
      if (u <= lv) put(out, i, gradient(cols, u), 1 - 0.35 * (lv - u));
    }
  },
  sweep(gs, ctx, out) {
    const tl = ctx.tl, beat = tl.bpm > 0 ? 60000 / tl.bpm : 500, per = P(gs, "every") * beat, off = (tl.beatOffsetMs || 0) + (tl.downbeat || 0) * beat;
    const ph = (ctx.t + LEAD_MS - off) / per, k = Math.floor(ph), f = ph - k, style = gs.style || "forward";
    let pos = style === "back" ? 1 - f : style === "pingpong" ? (k % 2 ? 1 - f : f) : f;
    const w = P(gs, "width") / 100, tail = P(gs, "tail") / 100, cols = colorsOf(gs), col = cols[((k % cols.length) + cols.length) % cols.length];
    const dir = style === "back" || (style === "pingpong" && k % 2) ? -1 : 1;
    const c = style === "out" ? coords(gs.axis === "strip" || !gs.axis ? "strip" : "radial", ctx).map((u, i) => gs.axis === "strip" || !gs.axis ? Math.abs(u - 0.5) * 2 : u) : coords(gs.axis || "x", ctx);
    if (style === "out") pos = f;
    pos = pos * (1 + w) - w / 2;
    for (let i = 0; i < ctx.leds; i++) {
      const d = (c[i] - pos) * (style === "out" ? 1 : dir);
      const v = d > 0 ? (d < w / 2 ? 1 - d / (w / 2) * 0.3 : 0) : (tail > 0 ? Math.exp(3 * d / Math.max(0.01, tail)) : (d > -w / 2 ? 1 : 0));
      if (v > 0.02) put(out, i, col, v);
    }
  },
  wave(gs, ctx, out) {
    const tl = ctx.tl, beat = tl.bpm > 0 ? 60000 / tl.bpm : 500, ph = (ctx.t / (P(gs, "every") * beat)) % 1;
    const lv = smoothLevel(tl, ctx.t, gs.src || "level", 400), b = P(gs, "floor") / 100 + (1 - P(gs, "floor") / 100) * (1 - P(gs, "amount") / 100 + P(gs, "amount") / 100 * lv);
    const cols = colorsOf(gs), loop = cols.length > 1 ? [...cols, cols[0]] : cols, c = coords(gs.axis || "x", ctx);
    for (let i = 0; i < ctx.leds; i++) put(out, i, gradient(loop, (c[i] + ph) % 1), b);
  },
  glow(gs, ctx, out) {
    const lv = smoothLevel(ctx.tl, ctx.t, gs.src || "level", P(gs, "release")), fl = P(gs, "floor") / 100, amt = P(gs, "amount") / 100;
    const b = fl + (1 - fl) * (1 - amt + amt * lv), cols = colorsOf(gs), c = coords(gs.axis || "strip", ctx);
    for (let i = 0; i < ctx.leds; i++) put(out, i, gradient(cols, c[i]), b);
  },
  chord(gs, ctx, out) {
    const ch = ctx.tl.chords, cols = colorsOf(gs), b = P(gs, "floor") / 100;
    if (!Array.isArray(ch) || !ch.length) { for (let i = 0; i < ctx.leds; i++) put(out, i, cols[0], b); return; }
    const t = ctx.t + LEAD_MS, k = Math.max(0, firstAfter(ch, t) - 1);
    const colOf = x => { const [, root, q] = x; const a = cols[root % cols.length]; if (!q) return a; const n = cols[(root + 1) % cols.length]; return [a[0] * 0.7 + n[0] * 0.3, a[1] * 0.7 + n[1] * 0.3, a[2] * 0.7 + n[2] * 0.3]; };
    const now = colOf(ch[k]), fade = P(gs, "fade"), dt = t - ch[k][0];
    const col = k > 0 && fade > 0 && dt < fade ? gradient([colOf(ch[k - 1]), now], dt / fade) : now;
    const c = coords(gs.axis || "strip", ctx);
    // a gentle spread across the lights: the chord's color in the middle, its neighbor at the ends
    const side = cols[(ch[k][1] + 2) % cols.length];
    for (let i = 0; i < ctx.leds; i++) put(out, i, cols.length > 2 ? gradient([col, col, side], Math.abs(c[i] - 0.5) * 2) : col, b);
  },
  sparkle(gs, ctx, out) {
    const lv = smoothLevel(ctx.tl, ctx.t, gs.src || "treble", 200), dens = P(gs, "density") / 100 * lv, decay = P(gs, "decay"), slot = Math.floor(ctx.t / (decay / 2)), cols = colorsOf(gs);
    for (let s = slot - 2; s <= slot; s++) {
      const dt = ctx.t - s * decay / 2;
      const v = env(dt, 20, decay);
      if (v < 0.03) continue;
      for (let i = 0; i < ctx.leds; i++) if (hash(i, s, ctx.seed) < dens * 0.25) put(out, i, cols[Math.floor(hash(s, i, 3) * cols.length)], v);
    }
  },
  stack(gs, ctx, out) { for (const l of gs.layers || []) if (l && DRAW[l.fx] && l.fx !== "stack") DRAW[l.fx](l, ctx, out); },
};

/** draw a look at show time ctx.t into `out` (cleared first) */
export function renderMusicFx(gs, ctx, out) {
  out.fill(0);
  const f = DRAW[gs?.fx];
  if (f) { try { f(gs, ctx, out); } catch { /* a broken look: dark */ } }
  return out;
}

/** a look from the browser, checked: → a clean copy, or throws Error("…") */
export function validateMusicFx(gs, depth = 0) {
  const bad = m => { throw new Error(m); };
  if (!gs || typeof gs !== "object" || Array.isArray(gs)) bad("state.gs must be an object");
  const def = MUSIC_FX[gs.fx];
  if (!def) bad(`state.gs.fx must be ${MUSIC_FX_KEYS.join(", ")}`);
  const o = { fx: gs.fx };
  if (gs.fx === "stack") {
    if (depth) bad("layers can't have layers");
    if (!Array.isArray(gs.layers) || !gs.layers.length || gs.layers.length > 4) bad("state.gs.layers must list 1-4 layers");
    o.layers = gs.layers.map(l => validateMusicFx(l, 1));
    return o;
  }
  if (def.src) { const s = gs.src ?? def.srcDef; if (!def.src.includes(s)) bad(`state.gs.src for ${gs.fx} must be ${def.src.join(", ")}`); o.src = s; }
  if (def.styles) { const s = gs.style ?? def.styles[0]; if (!def.styles.includes(s)) bad(`state.gs.style must be ${def.styles.join(", ")}`); o.style = s; }
  if (gs.axis !== undefined) { if (!AXES.includes(gs.axis)) bad(`state.gs.axis must be ${AXES.join(", ")}`); o.axis = gs.axis; }
  if (gs.col !== undefined) {
    if (!Array.isArray(gs.col) || !gs.col.length || gs.col.length > 8 || !gs.col.every(c => Array.isArray(c) && c.length === 3 && c.every(v => Number.isInteger(v) && v >= 0 && v <= 255))) bad("state.gs.col must be 1-8 [r, g, b] colors");
    o.col = gs.col.map(c => c.slice());
  }
  for (const [k, p] of Object.entries(def.params)) {
    if (gs[k] === undefined) continue;
    if (!Number.isFinite(gs[k]) || gs[k] < p.min || gs[k] > p.max) bad(`state.gs.${k} must be ${p.min}-${p.max}`);
    o[k] = Math.round(gs[k]);
  }
  return o;
}

/** a short name for a look, e.g. "Notes · vocals" */
export function musicFxName(gs) {
  if (!gs) return "";
  if (gs.fx === "stack") return (gs.layers || []).map(musicFxName).join(" + ");
  const d = MUSIC_FX[gs.fx];
  return d ? `${d.name}${gs.src ? ` · ${gs.src}` : ""}` : "";
}
