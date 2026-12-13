// WLED Studio — studio page: custom (frame-by-frame) effects
// Classic script: the studio files share one global scope and load in order
// (see studio.html and docs/STUDIO-V3.md).
//
// WLED can't run new effect code, so a custom effect is a flip-book: every
// frame is one repeating block pattern. Effects live in the studio's library
// (server: /api/effects), not on the controller, so they don't use up its
// storage. A controller only gets an effect's frames when:
//   - a build with a "custom" layer is sent (frames of the whole build go into
//     a reserved, reused set of "⟳ Studio draft" presets plus a looping playlist);
//   - a scene with a custom layer is saved (its own named frames + playlist);
//   - the effect is installed to "play on the lights by itself" (frame presets
//     on the whole strip + a playlist; recorded in the effect's `installs`).
// Those presets are hidden from the Scenes and Playlists lists.
// Direct mode (?host=, no server): the library is the controller's studio file
// (store.effects, v2), and saving installs the effect on the controller.
"use strict";
const MOTIONS = [
  ["center", "Grow from center", "Each new color grows out from the middle of every block"],
  ["ends", "Close in from ends", "Each new color comes in from both ends of every block and meets in the middle"],
  ["right", "Wipe →", "Each new color wipes across every block, left to right"],
  ["left", "Wipe ←", "Each new color wipes across every block, right to left"],
  ["pingpong", "Back & forth", "Colors wipe across, alternating direction each time"],
  ["sparkle", "Sparkle in", "Each new color appears a few random LEDs at a time"],
  ["chase", "Chase", "The colors march along the block in a loop"],
  ["flash", "Flash", "Every block switches to the next color all at once"],
];
const MAXF = 64;
const r1 = v => Math.round(v * 10) / 10;
const EFF_KEYS = ["name", "motion", "colors", "block", "gap", "step", "time", "pause", "smooth", "edited", "frames"];
const effDefault = () => ({ id: null, updatedAt: null, name: "", motion: "center", colors: ["#ff0000", "#00ff00", "#ffffff"], block: 12, gap: 0, step: 1, time: 0.3, pause: 1, smooth: false, edited: false, frames: [] });
let eff = effDefault(), effPaint = 0, effLayerId = null;
const effHex = (e, c) => c < 0 || c == null || !e.colors[c] || e.colors[c] === "off" ? null : e.colors[c];

// rank[i]: in which step LED i of a block takes the new color (lower = sooner)
function rankFor(motion, N, j) {
  const idx = [...Array(N).keys()];
  if (motion === "center" || motion === "ends") {
    const d = idx.map(i => Math.abs(i - (N - 1) / 2)), rings = [...new Set(d)].sort((a, b) => a - b), r = d.map(x => rings.indexOf(x));
    return motion === "center" ? r : r.map(x => rings.length - 1 - x);
  }
  if (motion === "sparkle") {        // a fixed shuffle per color change: looks random, saves the same every time
    let sd = 1234567 + j * 7919; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647;
    const order = idx.slice(); for (let i = N - 1; i > 0; i--) { const k = Math.floor(rnd() * (i + 1)); [order[i], order[k]] = [order[k], order[i]]; }
    const r = Array(N); order.forEach((pos, k) => r[pos] = k); return r;
  }
  const rightward = motion === "right" || (motion === "pingpong" && j % 2 === 0);
  return rightward ? idx : idx.map(i => N - 1 - i);
}
// The frames a motion makes. cells hold an index into colors (-1 = off).
function genFrames(e, N = e.block) {
  let cols = e.colors.map((_, i) => i);
  if (cols.length === 1) cols = [0, -1];            // one color: it grows in from dark, then back out
  const C = cols.length, step = Math.max(1, e.step), out = [], full = c => Array(N).fill(c);
  if (e.motion === "flash") return cols.map(c => ({ cells: full(c), hold: r1(e.time + e.pause) }));
  if (e.motion === "chase") {
    const w = Math.max(1, Math.round(N / C)), base = [...Array(N).keys()].map(i => cols[Math.floor(i / w) % C]);
    for (let sh = 0; sh < N; sh += step) out.push({ cells: base.map((_, i) => base[((i - sh) % N + N) % N]), hold: e.time });
    return out;
  }
  for (let j = 0; j < C; j++) {
    const a = cols[j], b = cols[(j + 1) % C], rank = rankFor(e.motion, N, j), T = Math.ceil((Math.max(...rank) + 1) / step);
    for (let t = 1; t <= T; t++) out.push({ cells: rank.map(r => r < t * step ? b : a), hold: t === T ? r1(e.time + e.pause) : e.time });
  }
  return out;
}
function effRuns(e, cells) {
  const out = []; let i = 0;
  while (i < cells.length) {
    let j = i; const h = effHex(e, cells[i]);
    while (j + 1 < cells.length && effHex(e, cells[j + 1]) === h) j++;
    if (h) out.push({ h, pos: i, w: j - i + 1 });
    i = j + 1;
  }
  return out;
}
const effMaxRuns = e => Math.max(1, ...e.frames.map(f => effRuns(e, f.cells).length));
const effLoop = e => r1(e.frames.reduce((a, f) => a + f.hold, 0));
const effFull = e => { const x = { ...effDefault(), ...structuredClone(e) }; if (!x.frames.length) x.frames = genFrames(x); return x; };

// ---------- frames as WLED segments ----------
const BLACK = [0, 0, 0];
const solidSeg = (start, stop, col, bri = 255) => ({ start, stop, grp: 1, spc: 0, of: 0, on: true, bri, fx: 0, sx: 128, ix: 128, pal: 0, rev: false, mi: false, col: [col, BLACK, BLACK] });
// One frame of effect `e` on LED ranges [[a, b), ...]: the block restarts at the
// start of every range. Every frame of an effect gives the same number of
// segments on the same ranges (padded with copies), so the segments of the
// rest of a build keep their ids from frame to frame.
function effFrameSegsFor(e, ranges, fi, bri = 255) {
  const P = e.block + e.gap, n = e.frames.length;
  const one = f => {
    const out = [];
    for (const [a, b] of ranges) {
      if (b <= a) continue;
      const runs = effRuns(e, f.cells);
      if (!runs.length) { out.push(solidSeg(a, b, BLACK, bri)); continue; }
      for (const x of runs) if (a + x.pos < b) out.push({ ...solidSeg(a + x.pos, b, rgb(x.h), bri), grp: x.w, spc: P - x.w });
    }
    return out;
  };
  if (!n) return [];
  const want = Math.max(...e.frames.map(f => one(f).length)), segs = one(e.frames[((fi % n) + n) % n]);
  while (segs.length && segs.length < want) segs.push({ ...segs[segs.length - 1] });
  return segs;
}
// Pick only the fields WLED takes for a segment (compiled segments may carry studio-only keys)
const SEG_KEYS = ["start", "stop", "grp", "spc", "of", "on", "bri", "col", "fx", "sx", "ix", "c1", "c2", "c3", "pal", "rev", "mi", "o1", "o2", "o3", "i", "n", "frz", "cct"];
function fxSeg(s, id) {
  const o = { id };
  if (typeof wledSeg === "function") Object.assign(o, wledSeg(s), { id });
  else for (const k of SEG_KEYS) if (s[k] !== undefined) o[k] = s[k];
  if (o.i) o.frz = false;        // WLED freezes a segment by itself when it gets "i"
  else if (o.frz === undefined) o.frz = false;
  if (o.n === undefined) o.n = "";
  return o;
}
// Segments with ids, the controller's remaining ones emptied (only on the first frame / a scene)
function fxSegList(segs, clearTo = 0) {
  const seg = segs.map((s, i) => fxSeg(s, i));
  if (seg[0]) seg[0].sel = true;
  for (let k = seg.length; k < clearTo; k++) seg.push({ id: k, stop: 0 });
  return seg;
}

// ---------- the library ----------
// Server mode: EFFECTS_LIB holds the studio's effects (GET /api/effects, kept
// fresh by the "effects" server event). Direct mode: the controller's own
// v2 effects (store.effects), as { id: "pl:<n>", legacy: true, ... }.
let EFFECTS_LIB = [], effLibLoaded = false;
const LEGACY_ID = pl => "pl:" + pl;
const legacyAsLib = x => ({ ...effDefault(), ...structuredClone(x.def || {}), id: LEGACY_ID(x.pl), name: x.name, legacy: true, installs: { [CID || "_direct"]: { pl: x.pl, frames: x.frames } } });
function effById(id) {
  if (!id) return null;
  if (String(id).startsWith("pl:")) { const x = (store.effects || []).find(e => LEGACY_ID(e.pl) === id); return x ? legacyAsLib(x) : null; }
  return EFFECTS_LIB.find(e => e.id === id) || null;
}
async function loadEffectsLib() {
  if (!SERVER_MODE) { EFFECTS_LIB = (store.effects || []).map(legacyAsLib); effLibLoaded = true; callIf("renderEffects"); return; }
  try {
    const r = await fetch("/api/effects", { headers: { Accept: "application/json" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    EFFECTS_LIB = (await r.json()).effects || []; effLibLoaded = true;
    cacheSet("effectsLib", EFFECTS_LIB);
  } catch (e) { if (!effLibLoaded) status("Couldn't load the effects library (" + e.message + ")", true); }
  callIf("renderEffects");          // library.js (loaded after this file) may not have run yet when this first fires
  if (typeof drawBuild === "function") drawBuild();
}
if (cache.effectsLib && SERVER_MODE) EFFECTS_LIB = cache.effectsLib;
setTimeout(loadEffectsLib, 0);
if (SERVER_MODE) import(new URL("js/sse.js", location.href).href).then(({ subscribe }) => subscribe("effects", () => loadEffectsLib())).catch(() => {});
const libBody = e => { const o = {}; for (const k of EFF_KEYS) o[k] = structuredClone(e[k]); o.installs = structuredClone(e.installs || {}); return o; };
// Save an effect to the studio library (new when it has no id). If-Match: a change made on another device meanwhile isn't overwritten.
async function libSave(e) {
  const isNew = !e.id || e.legacy;
  const r = await fetch(isNew ? "/api/effects" : "/api/effects/" + encodeURIComponent(e.id), {
    method: isNew ? "POST" : "PUT",
    headers: { "Content-Type": "application/json", ...(!isNew && e.updatedAt ? { "If-Match": `"${e.updatedAt}"` } : {}) },
    body: JSON.stringify(libBody(e)),
  });
  const d = await r.json().catch(() => ({}));
  if (r.status === 409) { await loadEffectsLib(); throw new Error("this effect was changed on another device. Its latest version is loaded; make your change again"); }
  if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
  const i = EFFECTS_LIB.findIndex(x => x.id === d.id);
  if (i >= 0) EFFECTS_LIB[i] = d; else EFFECTS_LIB.push(d);
  cacheSet("effectsLib", EFFECTS_LIB); renderEffects();
  return d;
}
async function libDelete(id) {
  const r = await fetch("/api/effects/" + encodeURIComponent(id), { method: "DELETE" });
  if (!r.ok && r.status !== 404) throw new Error((await r.json().catch(() => ({}))).error || "HTTP " + r.status);
  EFFECTS_LIB = EFFECTS_LIB.filter(x => x.id !== id); cacheSet("effectsLib", EFFECTS_LIB); renderEffects();
}

// ---------- custom layers (kind "custom"): preview and sending ----------
// The effect plays in every block along the layer's target; the block restarts
// at the start of every LED range of the target (as it does on the lights).
const customEff = layer => { const e = effById(layer?.custom?.effectId); return e ? effFull(e) : null; };
const customCache = new Map();      // effectId|updatedAt → full effect (frames generated once)
function customEffCached(layer) {
  const id = layer?.custom?.effectId, e = id && effById(id); if (!e) return null;
  const k = id + "|" + (e.updatedAt || "") + "|" + (e.frames?.length || 0);
  // a few entries (not one): two custom layers in a build would otherwise rebuild each other's frames for every LED
  let x = customCache.get(k); if (!x) { x = effFull(e); if (customCache.size >= 16) customCache.delete(customCache.keys().next().value); customCache.set(k, x); }
  return x;
}
// The layer's ranges, cached per target (the preview asks for every LED of every frame)
let rangeCache = { k: "", rs: [] };
function layerRanges(layer) {
  if (typeof resolveTarget !== "function") return COUNT ? [[0, COUNT]] : [];
  // same layer, target, lights and build version as the last call (every LED of a frame asks): no re-keying
  const bv = typeof buildVer === "undefined" ? -1 : buildVer;
  if (rangeCache.layer === layer && rangeCache.target === layer.target && rangeCache.bv === bv && rangeCache.lights === (typeof LIGHTS === "undefined" ? null : LIGHTS) && rangeCache.count === COUNT) return rangeCache.rs;
  const lights = typeof LIGHTS === "undefined" ? null : LIGHTS, k = layer.id + "|" + JSON.stringify(layer.target || []) + "|" + COUNT + "|" + (lights?.__v ?? (lights ? lights.layouts?.length + ":" + (lights.used || []).length : 0));
  if (rangeCache.k !== k || rangeCache.lights !== lights) rangeCache = { k, lights, rs: resolveTarget(layer, lights, COUNT) };
  Object.assign(rangeCache, { layer, target: layer.target, bv, count: COUNT });
  return rangeCache.rs;
}
/**
 * Color of a custom layer (null = see-through: an off cell).
 * pos = the LED's position counted along the layer's target (its ranges one
 * after another, as model.js passes it). On the lights the block restarts at
 * the start of every range, so the position is turned into one within its range.
 */
function customColorAt(layer, pos, tSec) {
  const e = customEffCached(layer); if (!e || !e.frames.length || pos < 0) return null;
  let q = pos;
  const rs = layerRanges(layer);
  if (rs.length > 1) for (const [a, b] of rs) { if (q < b - a) break; q -= b - a; }
  const P = e.block + e.gap; q = ((q % P) + P) % P;
  return seeMixer(e, tSec == null ? 0 : tSec)(q);
}
// one mixer per effect and moment: a frame asks it for every LED
let seeMix = { e: null, t: NaN, fn: null };
function seeMixer(e, t) {
  if (seeMix.e !== e || seeMix.t !== t) seeMix = { e, t, fn: effMixer(e, t, true)[2] };
  return seeMix.fn;
}
/** Same, for an LED index and the layer's resolved ranges. */
function customColorAtLed(layer, led, ranges, tSec) {
  const e = customEffCached(layer); if (!e || !e.frames.length) return null;
  for (const [a, b] of ranges) if (led >= a && led < b) { const P = e.block + e.gap; return seeMixer(e, tSec == null ? 0 : tSec)((led - a) % P); }
  return null;
}
/** Segments of frame `frameIdx` of a custom layer on `ranges` (every frame has the same count). */
function customFrameSegs(layer, ranges, frameIdx = 0) {
  const e = customEffCached(layer); if (!e || !e.frames.length) return [];
  return effFrameSegsFor(e, ranges, frameIdx, layer.bri ?? 255);
}
const customLoopSec = layer => { const e = customEffCached(layer); return e ? effLoop(e) : 0; };

// The frames of a whole build with one custom layer: every other layer's
// segments stay as compiled, the custom layer's are swapped per frame.
function buildFrames(compiled) {
  const owners = compiled.owners || [], segs = compiled.segs || [];
  const ids = [...new Set(owners)].filter(id => { const l = typeof layerById === "function" && layerById(id); return l && l.on && l.kind === "custom"; });
  if (!ids.length) return null;
  if (ids.length > 1) throw new Error("only one custom-effect layer can play on the lights at a time. Turn the others off, or combine them into one layer");
  const layer = layerById(ids[0]), e = customEffCached(layer);
  if (!e || !e.frames.length) throw new Error(`the custom effect of “${layerLabel(layer)}” isn't in the library any more`);
  const ranges = resolveTarget(layer, typeof LIGHTS === "undefined" ? null : LIGHTS, COUNT);
  const first = owners.indexOf(layer.id), last = owners.lastIndexOf(layer.id);
  const frames = e.frames.map((f, fi) => [...segs.slice(0, first), ...customFrameSegs(layer, ranges, fi), ...segs.slice(last + 1)]);
  const n = Math.max(...frames.map(x => x.length));
  if (n > MAXSEG) throw new Error(`with its custom effect the build needs ${n} segments; this controller allows ${MAXSEG}`);
  return { layer, e, frames, holds: e.frames.map(f => f.hold) };
}
const DRAFT_TAG = "⟳ Studio draft";
const isDraftPreset = p => p && typeof p.n === "string" && p.n.startsWith(DRAFT_TAG);
// The playlist object that loops frame presets
const loopPl = (ids, holds, smooth, time) => ({ ps: ids, dur: holds.map(h => Math.max(1, Math.round(h * 10))), transition: holds.map(() => smooth ? Math.round(time * 10) : 0), repeat: 0, end: 0 });
/** Send a build that contains a custom layer: its frames go into the reused "Studio draft" presets, and their playlist starts. */
async function sendCustom(compiled) {
  const bf = buildFrames(compiled);
  if (!bf) { await sendCompiled(compiled); return; }
  if (!presetsOk) await loadPresets();
  const bri = +($("#bri")?.value) || 128;
  const bodies = bf.frames.map((segs, i) => ({ n: `${DRAFT_TAG} · ${String(i + 1).padStart(2, "0")}`, on: true, bri, mainseg: 0, seg: fxSegList(segs, i === 0 ? MAXSEG : 0) }));
  const plBody = { n: DRAFT_TAG, on: true, playlist: loopPl([], bf.holds, bf.e.smooth, bf.e.time) };
  // nothing changed since the last send: just start it again
  const old = Object.keys(presets).map(Number).filter(i => isDraftPreset(presets[i]));
  const oldPl = old.find(i => presets[i].playlist), oldFr = oldPl ? presets[oldPl].playlist.ps || [] : [];
  const same = oldPl && oldFr.length === bodies.length && oldFr.every((id, i) => JSON.stringify(presets[id]) === JSON.stringify(bodies[i]))
    && JSON.stringify(presets[oldPl].playlist.dur) === JSON.stringify(loopPl([], bf.holds).dur);
  let pl = oldPl;
  if (!same) {
    pl = await rewritePresets(file => {
      const reuse = Object.keys(file).map(Number).filter(i => isDraftPreset(file[i])).sort((a, b) => a - b), taken = new Set();
      for (const i of reuse) delete file[i];
      const next = () => { while (reuse.length) { const id = reuse.shift(); if (!taken.has(id)) { taken.add(id); return id; } } return freeIn(file, taken); };
      const ids = bodies.map(() => next()), plId = next();
      if (!plId || ids.includes(null)) throw new Error(`not enough free preset slots on the controller for the ${bodies.length} frames of the custom effect`);
      ids.forEach((id, i) => { file[id] = bodies[i]; });
      file[plId] = { ...plBody, playlist: { ...plBody.playlist, ps: ids } };
      return plId;
    }, "Sending your build");
  }
  // WLED keeps per-LED colors only on segments that exist already: put frame 0 up
  // first (segments, then painted colors), so the presets' "i" lands from the start
  await sendCompiled({ ...compiled, segs: bf.frames[0], owners: frameOwners(compiled, bf) });
  await api("/json/state", { on: true, ps: pl });
  setPlaying(pl);
}
// owners for a frame's segments (the custom layer's block swapped in)
function frameOwners(compiled, bf) {
  const o = compiled.owners || [], first = o.indexOf(bf.layer.id), last = o.lastIndexOf(bf.layer.id);
  const n = bf.frames[0].length - (o.length - (last - first + 1));
  return [...o.slice(0, first), ...Array(n).fill(bf.layer.id), ...o.slice(last + 1)];
}
/** After a preset was applied: put back the per-LED colors of its paint layers (WLED drops "i" on segments a preset creates). */
async function restorePaint(p) {
  const layers = p?.studio?.v === 3 && Array.isArray(p.studio.layers) ? p.studio.layers : null;
  if (!layers || !layers.some(l => l.on !== false && l.kind === "paint") || typeof compileBuild !== "function") return;
  const comp = compileBuild(layers.map(l => typeof normLayer === "function" ? normLayer(l) : l), { count: COUNT, maxseg: MAXSEG, lights: typeof LIGHTS === "undefined" ? null : LIGHTS });
  const painted = comp.segs.map((s, i) => (s.i ? { id: i, i: s.i } : null)).filter(Boolean);
  if (painted.length) await api("/json/state", { seg: painted });
}

// ---------- the editor dialog (#effdlg) ----------
// Built here (the markup is this file's), so the page's HTML only needs an
// empty <dialog id="effdlg"> (an old one is replaced).
function effDlgEl() {
  let d = $("#effdlg");
  if (!d) { d = document.createElement("dialog"); d.id = "effdlg"; document.body.append(d); }
  d.className = "dlg effdlg";
  d.innerHTML = `
  <div class="dlghead"><h2 id="efftitle">Custom effect</h2><span id="efffor" class="chip efffor" hidden></span><span class="grow"></span>
    <button id="effclose" class="mini" title="Close (Esc). Unsaved work stays here until you start another effect" autofocus>✕</button>
    <div class="effprev">
      <canvas id="cvEff" title="Preview on the layer's lights (or the whole strip)"></canvas>
      <canvas id="cvEffBlock" title="One block, close up"></canvas>
      <div class="inl"><button id="effplay" class="mini" title="Pause or play the preview">⏸ Pause</button><span id="efffr" class="muted"></span>
        <span class="grow"></span><span id="effinfo" class="muted"></span></div>
    </div>
  </div>
  <div class="dlgbody">
    <h3 title="How the colors change">1 · Motion</h3>
    <div class="motions" id="effmotions"></div>
    <h3 title="The colors it cycles through, in order">2 · Colors <span class="muted">in the order they take turns</span></h3>
    <div class="effcols" id="effcols"></div>
    <div class="inl" style="margin-top:6px"><button id="effsetbtn" title="Choose from all the color sets">🎨 Color sets…</button></div>
    <h3>3 · Size &amp; timing</h3>
    <div class="qfill effnums">
      <div class="stepper" title="How many LEDs each repeating block has. The effect plays in every block along the layer"><span class="sl1">Block</span><button data-es="block" data-d="-1">−</button><input id="e-block" type="number" min="1" max="64"><button data-es="block" data-d="1">+</button><span class="sl2">LEDs</span></div>
      <div class="stepper" title="Dark LEDs between blocks"><span class="sl1">Gap</span><button data-es="gap" data-d="-1">−</button><input id="e-gap" type="number" min="0" max="32"><button data-es="gap" data-d="1">+</button><span class="sl2">dark</span></div>
      <div class="stepper" title="How many LEDs change color with each step. More = fewer frames and a faster, chunkier motion"><span class="sl1">Each step</span><button data-es="step" data-d="-1">−</button><input id="e-step" type="number" min="1" max="32"><button data-es="step" data-d="1">+</button><span class="sl2">LEDs</span></div>
      <div class="stepper" title="Seconds per step (how fast it moves)"><span class="sl1">Step time</span><button data-es="time" data-d="-0.1">−</button><input id="e-time" type="number" min="0.1" max="10" step="0.1"><button data-es="time" data-d="0.1">+</button><span class="sl2">s</span></div>
      <div class="stepper" title="Extra seconds to rest once a color has filled the block"><span class="sl1">Pause on full</span><button data-es="pause" data-d="-0.5">−</button><input id="e-pause" type="number" min="0" max="60" step="0.5"><button data-es="pause" data-d="0.5">+</button><span class="sl2">s</span></div>
    </div>
    <label class="inl" style="margin-top:8px" title="Fade from one step into the next instead of switching instantly"><input type="checkbox" id="effsmooth"> Smooth (fade between steps)</label>
    <h3 title="Every step of the animation. Tap or drag across boxes to repaint them with the selected color">4 · Frames <span class="muted" id="effcount"></span></h3>
    <p class="muted" style="margin:0 0 6px">Fine-tune any frame: pick a color above (or the eraser), then tap or drag across a frame's boxes. Times are seconds.</p>
    <div id="effframes"></div>
    <div class="btns">
      <button id="effaddfr" class="mini" title="Add a copy of the last frame at the end">+ Frame</button>
      <button id="effregen" class="mini" title="Throw away hand edits and redraw the frames from the motion settings">Redraw from motion</button>
    </div>
    <div id="effmsg" class="effmsg"></div>
    <div class="efffoot">
      <div class="inl">
        <input id="effname" type="text" placeholder="Effect name" class="grow" maxlength="60" title="Name for this effect in the library">
        <label id="effuselbl" class="inl" hidden title="After saving, the layer plays this effect"><input type="checkbox" id="effuse" checked> <span id="effusetxt">Use on the layer</span></label>
      </div>
      <div class="inl">
        <button id="efftry" title="Play it on the real lights from this page (stops when you close this window)">▶ Try on lights</button>
        <span class="grow"></span>
        <button id="effsavenew" hidden title="Save as a separate new effect, leaving the original as it was">Save as new</button>
        <button id="effsave" class="primary" title="Save it in the studio's effects library">Save to library</button>
      </div>
    </div>
  </div>`;
  return d;
}
function setDlgEl() {
  let d = $("#setdlg");
  if (!d) { d = document.createElement("dialog"); d.id = "setdlg"; document.body.append(d); }
  d.className = "dlg";
  d.innerHTML = `<div class="dlghead"><h2>Color sets</h2><span class="grow"></span>
    <button id="esetsave" class="mini" title="Save the effect's current colors as one of your own sets (shown under ★ My sets)">Save current as my set…</button>
    <button id="esetclose" class="mini" title="Close without changing colors (Esc)" autofocus>✕</button></div>
  <div class="dlgbody">
    <p class="muted" style="margin:0 0 8px">Pick a set to use its colors for the effect, in the order shown.</p>
    <div class="twocol"><div class="colL" id="esetgroups" title="Groups of color sets"></div><div class="colR" id="esetlist"></div></div>
  </div>`;
  return d;
}
effDlgEl(); setDlgEl();
if (typeof dlgObserver !== "undefined") for (const id of ["#effdlg", "#setdlg"]) dlgObserver.observe($(id), { attributes: true, attributeFilter: ["open"] });

function miniHtml(m) {     // three moments of the motion, drawn with red → green on 7 LEDs
  const fr = genFrames({ ...effDefault(), motion: m, colors: ["#e02020", "#20c040"], block: 7, step: 1 }), T = m === "flash" ? 2 : m === "chase" ? 7 : 4;
  const pick = m === "flash" ? [0, 1, 0] : [0, Math.floor(T / 2) - (m === "chase" ? 1 : 0), T - 1].map(i => Math.min(i, fr.length - 1));
  return `<span class="mini3">${pick.map(i => `<div>${fr[i].cells.map(c => `<i style="${c >= 0 ? "background:" + ["#e02020", "#20c040"][c] : ""}"></i>`).join("")}</div>`).join("")}</span>`;
}
const ERASER_SVG = () => typeof ERASER === "string" ? ERASER : "⌫";
function renderEffCols() {
  $("#effcols").innerHTML = eff.colors.map((c, i) => `<div class="pw">
      <button class="paint${c === "off" ? " dark" : ""}${i === effPaint ? " sel" : ""}" data-ep="${i}" style="${c === "off" ? "" : "background:" + c}"
        title="${c === "off" ? "Dark: the lights go off for this part of the cycle" : i === effPaint ? "Selected: tap again to change this color" : "Select this color (for painting frames); tap again to change it"}">${c === "off" ? "off" : ""}</button>
      ${i === effPaint && c !== "off" ? `<input type="color" class="pick" value="${c}" title="Change this color">` : ""}
      ${eff.colors.length > 1 ? `<span class="px" data-edel="${i}" title="Remove this color">×</span>` : ""}</div>`).join("") +
    `<div class="pw"><button class="paint add" data-eadd="color" title="Add a color (opens the color picker)">+</button></div>
     <button class="mini" data-eadd="off" title="Add a dark turn: the block goes off for that part of the cycle">+ Dark</button>
     <div class="pw"><button class="paint offc${effPaint === -1 ? " sel" : ""}" data-ep="-1" title="Eraser: paint frame boxes off">${ERASER_SVG()}</button></div>`;
}
function renderEffFrames() {
  $("#effframes").innerHTML = eff.frames.map((f, i) => `<div class="efr${i === effCur ? " now" : ""}" data-f="${i}"><span class="n">${i + 1}</span>
    <div class="ecells">${f.cells.map((c, k) => { const h = effHex(eff, c); return `<i class="ec${h ? "" : " offc"}" data-k="${k}"${h ? ` style="background:${h}"` : ""}></i>`; }).join("")}</div>
    <input type="number" class="ehold" min="0.1" max="60" step="0.1" value="${f.hold}" title="Seconds to show this frame">
    <button class="mini" data-fa="dup" title="Duplicate this frame">⧉</button><button class="mini danger" data-fa="del" title="Delete this frame">×</button></div>`).join("");
}
const effLayer = () => effLayerId && typeof layerById === "function" ? layerById(effLayerId) : null;
// The LED ranges the preview plays on: the layer's, else the whole strip
function effRanges() {
  const l = effLayer();
  if (l && typeof resolveTarget === "function") { const r = resolveTarget(l, typeof LIGHTS === "undefined" ? null : LIGHTS, COUNT); if (r.length) return r; }
  return COUNT ? [[0, COUNT]] : [];
}
// Counts, warnings and the save button state
function renderEffInfo() {
  const n = eff.frames.length, own = eff.id && !eff.legacy ? effById(eff.id) : null, rs = effRanges(), P = eff.block + eff.gap;
  const blocks = rs.reduce((t, [a, b]) => t + Math.ceil((b - a) / P), 0), segs = effMaxRuns(eff) * Math.max(1, rs.length);
  const l = effLayer();
  $("#effcount").textContent = `· ${n} frame${n === 1 ? "" : "s"} · ${effLoop(eff)} s per loop`;
  $("#effinfo").textContent = `${COUNT ? blocks : "?"} block${blocks === 1 ? "" : "s"}${l ? " on " + layerLabel(l) : ""} · ${segs} segment${segs === 1 ? "" : "s"}`;
  const msgs = [];
  if (eff.edited) msgs.push("Frames have hand edits, so changing the motion, colors or sizes above won't redraw them. Press Redraw from motion to start over.");
  if (n > MAXF) msgs.push(`That's ${n} frames; the most is ${MAXF}. Use a bigger step, a smaller block or fewer colors.`);
  if (segs > MAXSEG) msgs.push(`A frame needs ${segs} segments${l ? " on this layer" : ""}; this controller allows ${MAXSEG}. Use fewer colors per frame${l && rs.length > 1 ? ", or a layer with fewer separate pieces" : ""}.`);
  if (!n) msgs.push("Add at least one frame.");
  $("#effmsg").innerHTML = msgs.map(esc).join("<br>");
  const bad = n > MAXF || !n;
  $("#effsave").disabled = bad; $("#effsavenew").disabled = bad; $("#efftry").disabled = !n || segs > MAXSEG;
  $("#effsave").textContent = own ? "Save changes" : "Save to library"; $("#effsavenew").hidden = !own;
  $("#efftitle").textContent = own ? "Edit " + own.name : eff.legacy ? "Edit " + eff.name : "New custom effect";
  $("#efffor").hidden = !l; if (l) $("#efffor").textContent = "For " + layerLabel(l);
  $("#effuselbl").hidden = !l; if (l) $("#effusetxt").textContent = "Use on " + layerLabel(l);
  if (!eff.id) cacheSet("eff", eff.edited || eff.name ? eff : null);       // an unsaved effect survives a reload
}
const layerLabel = l => typeof layerName === "function" ? layerName(l, L.indexOf(l)) : (l.n || "the layer");
function renderEff() {
  $("#effmotions").innerHTML = MOTIONS.map(([k, n, tip]) => `<button class="motion${eff.motion === k ? " on" : ""}" data-m="${k}" title="${esc(tip)}">${miniHtml(k)}<span>${esc(n)}</span></button>`).join("");
  renderEffCols();
  for (const k of ["block", "gap", "step", "time", "pause"]) $("#e-" + k).value = eff[k];
  $("#effsmooth").checked = eff.smooth; $("#effname").value = eff.name;
  renderEffFrames(); renderEffInfo();
}
// A setting changed: redraw the frames from the motion unless they've been hand-edited
function effChanged() {
  if (!eff.edited) eff.frames = genFrames(eff);
  else eff.frames.forEach(f => { f.cells = f.cells.slice(0, eff.block).map(c => c < eff.colors.length ? c : -1); while (f.cells.length < eff.block) f.cells.push(-1); });
  effPaint = clamp(effPaint, -1, eff.colors.length - 1);
  renderEff();
}
/** Open the editor: a library effect (effectId), and/or for a layer (layerId: preview on its lights, and "Use on the layer" after saving). */
function openEffectEditor({ effectId = null, layerId = null, use = null } = {}) {
  effLayerId = layerId || null;
  const lay = effLayer();
  if (!effectId && lay?.kind === "custom") effectId = lay.custom?.effectId || null;
  const src = effectId ? effById(effectId) : null;
  if (src) eff = { ...effDefault(), ...structuredClone(src) };
  else if (eff.id) eff = effDefault();                // a saved one was open: start a new one
  else if (!eff.frames.length && cache.eff?.frames?.length && !cache.eff.id) eff = { ...effDefault(), ...structuredClone(cache.eff) };
  if (!eff.frames.length) eff.frames = genFrames(eff);
  effPaint = 0; effT = 0; effCur = -1;
  // from a layer's Custom tab: use it there (on); from the library: only if you tick it, or the layer already plays custom effects
  $("#effuse").checked = use ?? (lay?.kind === "custom");
  const d = $("#effdlg"); if (!d.open) d.showModal();
  renderEff();
  if (!effRaf) effRaf = requestAnimationFrame(effTick);
}
// v2 name, kept for older callers
const openEff = entry => openEffectEditor({ effectId: entry?.id || (entry?.pl ? LEGACY_ID(entry.pl) : null) });
// Redrawing from a motion or color set replaces the frames: ask first if they have hand edits
function okToRedraw(what) { return !eff.edited || confirm(`${what} redraws every frame, which erases the edits you made to the frames. Continue?`); }
$("#effclose").onclick = () => $("#effdlg").close();
$("#effdlg").addEventListener("close", () => stopTry());
$("#effdlg").addEventListener("click", e => { if (e.target.id === "effdlg") $("#effdlg").close(); });

$("#effmotions").addEventListener("click", e => {
  const b = e.target.closest("[data-m]"); if (!b) return;
  if (!okToRedraw(`Switching to “${MOTIONS.find(m => m[0] === b.dataset.m)[1]}”`)) return;
  eff.motion = b.dataset.m; eff.edited = false; effChanged();
});
// color sets (the pattern builder's catalog: groupsHtml / setsHtml / groupSets / setGroup from pattern.js)
function renderEffSets() {
  if (typeof groupsHtml !== "function") { $("#esetlist").innerHTML = `<p class="muted">Loading color sets…</p>`; return; }
  if (typeof WLED_PALS !== "undefined" && setGroup === WLED_PALS) setGroup = "Everyday";   // palettes are for WLED effects, not custom ones
  $("#esetgroups").innerHTML = groupsHtml();
  $("#esetlist").innerHTML = setsHtml((n, cs) => cs.length === eff.colors.length && cs.every((c, i) => c.toLowerCase() === String(eff.colors[i]).toLowerCase()),
    "No sets of your own yet. Use Save current as my set… to keep the effect's colors as one.");
}
$("#effsetbtn").onclick = () => {
  renderEffSets(); $("#setdlg").showModal();
  $("#esetgroups .gi.sel")?.scrollIntoView({ block: "nearest", inline: "center" });   // on phones the groups are a sideways row
};
$("#esetgroups").addEventListener("click", e => {
  const b = e.target.closest("[data-g]"); if (!b) return;
  setGroup = ui.setGroup = b.dataset.g; saveUi(); renderEffSets();
  if (typeof renderSetGroups === "function") { try { renderSetGroups(); renderSetList(); } catch {} }
});
$("#esetclose").onclick = () => $("#setdlg").close();
$("#setdlg").addEventListener("click", e => { if (e.target.id === "setdlg") $("#setdlg").close(); });
$("#esetlist").addEventListener("click", e => {
  const del = e.target.closest("[data-delset]");
  if (del) { const n = del.dataset.delset; if (confirm(`Delete your set “${n}”?`)) updateStore(st => { st.mySets = st.mySets.filter(x => x.name !== n); }); return; }
  const b = e.target.closest("[data-set]"); if (!b) return;
  const n = b.dataset.set, cs = groupSets(setGroup)[n]; if (!cs) return;
  if (!okToRedraw(`Using the “${n}” colors`)) return;
  eff.colors = cs.slice(); effPaint = 0; eff.edited = false; effChanged();
  $("#setdlg").close();
  status(`Using the ${n} colors`);
});
$("#esetsave").onclick = () => {
  const name = (prompt("Name for this color set:", eff.name || "") || "").trim(); if (!name) return;
  const cs = eff.colors.filter(c => c !== "off"); if (!cs.length) return status("Add a color first", true);
  updateStore(st => { st.mySets = st.mySets.filter(x => x.name !== name); st.mySets.push({ name, colors: cs }); });
  setGroup = ui.setGroup = "★ My sets"; saveUi(); renderEffSets();
};
$("#effcols").addEventListener("click", e => {
  const del = e.target.closest("[data-edel]");
  if (del) {
    const k = +del.dataset.edel; eff.colors.splice(k, 1);
    eff.frames.forEach(f => f.cells = f.cells.map(c => c === k ? -1 : c > k ? c - 1 : c));
    if (effPaint >= k) effPaint = Math.max(0, effPaint - 1);
    return effChanged();
  }
  const add = e.target.closest("[data-eadd]");
  if (add) {
    const dark = add.dataset.eadd === "off";
    eff.colors.push(dark ? "off" : "#ffffff"); effPaint = eff.colors.length - 1; effChanged();
    if (!dark) { const pk = $("#effcols .pick"); try { pk.showPicker(); } catch { pk.click(); } }
    return;
  }
  const b = e.target.closest("[data-ep]"); if (b && +b.dataset.ep !== effPaint) { effPaint = +b.dataset.ep; renderEffCols(); }
});
$("#effcols").addEventListener("input", e => {
  if (!e.target.classList.contains("pick")) return;
  eff.colors[effPaint] = e.target.value; e.target.previousElementSibling.style.background = e.target.value; renderEffFrames(); renderEffInfo();
});
const ES_LIM = { block: [1, 64], gap: [0, 32], step: [1, 32], time: [0.1, 10], pause: [0, 60] };
function setEffNum(k, v) {
  const [lo, hi] = ES_LIM[k], old = eff[k];
  v = clamp(k === "time" || k === "pause" ? r1(+v || 0) : Math.round(+v || 0), lo, hi);
  eff[k] = v;
  if (eff.edited && (k === "time" || k === "pause")) {        // keep hand-edited frames, but retime the ones that used the old values
    const was = k === "time" ? [old, r1(old + eff.pause)] : [eff.time, r1(eff.time + old)], now = [eff.time, r1(eff.time + eff.pause)];
    eff.frames.forEach(f => { if (f.hold === was[1]) f.hold = now[1]; else if (f.hold === was[0]) f.hold = now[0]; });
  }
  if (k === "gap") { $("#e-gap").value = v; renderEffInfo(); } else effChanged();
}
$("#effdlg .effnums").addEventListener("click", e => { const b = e.target.closest("[data-es]"); if (b) setEffNum(b.dataset.es, eff[b.dataset.es] + +b.dataset.d); });
for (const k of Object.keys(ES_LIM)) $("#e-" + k).addEventListener("change", e => setEffNum(k, e.target.value));
$("#effsmooth").onchange = e => { eff.smooth = e.target.checked; renderEffInfo(); };
$("#effname").oninput = e => { eff.name = e.target.value; renderEffInfo(); };
$("#effregen").onclick = () => { if (!okToRedraw("Redrawing from the motion")) return; eff.edited = false; effChanged(); };
$("#effaddfr").onclick = () => { const last = eff.frames[eff.frames.length - 1]; eff.frames.push(last ? structuredClone(last) : { cells: Array(eff.block).fill(-1), hold: eff.time }); eff.edited = true; renderEffFrames(); renderEffInfo(); };
$("#effframes").addEventListener("click", e => {
  const a = e.target.dataset.fa; if (!a) return;
  const i = +e.target.closest(".efr").dataset.f;
  if (a === "dup") eff.frames.splice(i + 1, 0, structuredClone(eff.frames[i]));
  if (a === "del") eff.frames.splice(i, 1);
  eff.edited = true; renderEffFrames(); renderEffInfo();
});
$("#effframes").addEventListener("change", e => {
  if (!e.target.classList.contains("ehold")) return;
  const f = eff.frames[+e.target.closest(".efr").dataset.f]; f.hold = clamp(r1(+e.target.value || 0.1), 0.1, 60); e.target.value = f.hold; eff.edited = true; renderEffInfo();
});
// painting frame boxes (tap or drag, across frames too)
let effPainting = false;
function paintEc(el) {
  const f = eff.frames[+el.closest(".efr").dataset.f], k = +el.dataset.k;
  if (!f || f.cells[k] === effPaint) return;
  f.cells[k] = effPaint; const h = effHex(eff, effPaint);
  el.className = "ec" + (h ? "" : " offc"); el.style.background = h || "";
  if (!eff.edited) { eff.edited = true; renderEffInfo(); }
}
$("#effframes").addEventListener("pointerdown", e => { const el = e.target.closest(".ec"); if (!el) return; effPainting = true; e.preventDefault(); paintEc(el); });
$("#effframes").addEventListener("pointermove", e => { if (!effPainting) return; const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".ec"); if (el) paintEc(el); });
addEventListener("pointerup", () => { if (effPainting) { effPainting = false; renderEffInfo(); } });

// ---- preview: the layer's lights (or the whole strip) plus one block close up ----
let effRaf = 0, effT = 0, effLast = 0, effCur = -1, effPlaying = true, effDrawn = 0;
$("#effplay").onclick = () => { effPlaying = !effPlaying; $("#effplay").textContent = effPlaying ? "⏸ Pause" : "▶ Play"; };
function effFrameAt(e, t) {
  const total = e.frames.reduce((a, f) => a + f.hold, 0) || 1; t %= total;
  for (let i = 0; i < e.frames.length; i++) { if (t < e.frames[i].hold) return [i, t]; t -= e.frames[i].hold; }
  return [e.frames.length - 1, 0];
}
// An effect at time t: [frame index, seconds into it, q => color of LED q of a block].
// see = true: off cells give null (see-through, as on the lights) instead of black.
function effMixer(e, t, see = false) {
  const n = e.frames.length, [i, into] = effFrameAt(e, t), f = e.frames[i], prev = e.frames[(i - 1 + n) % n];
  const tr = e.smooth ? Math.min(e.time, f.hold) : 0, k = tr ? Math.min(1, into / tr) : 1;
  const dark = fr => !fr.cells.some(c => effHex(e, c));       // an all-off frame is drawn as black on the lights
  const cAt = (fr, q) => { const h = q < e.block ? effHex(e, fr.cells[q]) : null; return h ? rgb(h) : see && !dark(fr) ? null : [0, 0, 0]; };
  return [i, into, q => {
    const b = cAt(f, q); if (k >= 1) return b;
    const a = cAt(prev, q); if (!a && !b) return null;
    const A = a || [0, 0, 0], B = b || [0, 0, 0];
    return A.map((v, c) => v + (B[c] - v) * k);
  }];
}
function effTick(ts) {
  if (!$("#effdlg").open) { effRaf = 0; effLast = 0; return; }
  effRaf = requestAnimationFrame(effTick);
  if (effLast && effPlaying) effT += Math.min(0.25, (ts - effLast) / 1000);
  effLast = ts;
  if (ts - effDrawn < 33 || !COUNT || !eff.frames.length) return;
  effDrawn = ts;
  const n = eff.frames.length, [i, , mix] = effMixer(eff, effT), P = eff.block + eff.gap, rs = effRanges();
  const posOf = p => { for (const [a, b] of rs) if (p >= a && p < b) return p - a; return -1; };
  const [ctx, W] = sizeCanvas($("#cvEff"), 22);
  stripRow(ctx, W, 0, 22, p => { const q = posOf(p); return q < 0 ? null : gam(mix(q % P)); });
  if (rs.length && (rs.length > 1 || rs[0][0] > 0 || rs[0][1] < COUNT)) {      // underline the layer's lights
    const px = W / COUNT; ctx.fillStyle = tok("select"); for (const [a, b] of rs) ctx.fillRect(a * px, 20, Math.max((b - a) * px, 1), 2);
  }
  const [bx, BW] = sizeCanvas($("#cvEffBlock"), 30), cw = Math.min(40, BW / P);
  bx.fillStyle = tok("strip"); bx.fillRect(0, 0, BW, 30);
  for (let q = 0; q < P; q++) { const c = gam(mix(q)); bx.fillStyle = `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`; bx.fillRect(q * cw + 1, 2, cw - 2, 26); }
  if (i !== effCur) {
    effCur = i; $("#efffr").textContent = `frame ${i + 1} of ${n}`;
    document.querySelectorAll("#effframes .efr.now").forEach(x => x.classList.remove("now"));
    $(`#effframes .efr[data-f="${i}"]`)?.classList.add("now");
  }
}

// ---- try it on the lights (streamed from this page while the window is open) ----
let effTry = null;
function stopTry() {
  if (!effTry) return;
  clearTimeout(effTry.timer); effTry = null;
  $("#efftry").textContent = "▶ Try on lights"; $("#efftry").classList.remove("on");
  devSegs = Math.max(devSegs || 0, MAXSEG); dirty = true; sentSnap = null;
  if (typeof renderSendState === "function") renderSendState();
}
function tryStep() {
  if (!effTry || !eff.frames.length) return stopTry();
  const n = eff.frames.length, i = effTry.i % n, f = eff.frames[i];
  if (!effTry.busy) {           // the ESP32 is slow: skip a frame rather than queue them up
    effTry.busy = true;
    api("/json/state", { on: true, tt: eff.smooth ? Math.round(eff.time * 10) : 0, seg: fxSegList(effFrameSegsFor(eff, effRanges(), i), effTry.i === 0 ? MAXSEG : 0) })
      .catch(e => { status("Couldn't send: " + e.message, true); stopTry(); })
      .finally(() => { if (effTry) effTry.busy = false; });
  }
  effT = eff.frames.slice(0, i).reduce((a, x) => a + x.hold, 0) + 0.001;     // keep the preview in step
  effTry.i++; effTry.timer = setTimeout(tryStep, f.hold * 1000);
}
$("#efftry").onclick = () => {
  if (effTry) return stopTry();
  effTry = { i: 0, busy: false }; $("#efftry").textContent = "■ Stop"; $("#efftry").classList.add("on");
  status("Playing your effect on the lights from this page. Only this effect shows while it plays; send your build to get it back"); tryStep();
};

// ---------- presets on the controller: safe rewrites ----------
// Writing many presets: WLED writes each preset that's sent with its own
// content ("o") to flash immediately, from inside the web request, and its
// source warns this "often causes presets.json corruption", especially while a
// playlist is reading the same file. So the studio never does that: it stops any
// running playlist, reads presets.json (refusing to touch a damaged one), keeps a
// backup of it on the controller, and writes the new version in one upload
// (WLED's own "restore presets" route, which also refreshes its preset cache).
const PRESET_BACKUP = "/wled-studio-presets-backup.json";
// returns the playlist that was running (so it can be restarted), or 0
async function stopPlaylist() {
  const st = await api("/json/state");
  if (st.pl < 0) return 0;
  const s0 = (st.seg || []).find(x => x.stop > x.start) || st.seg?.[0];
  if (s0) await api("/json/state", { seg: [{ id: s0.id, fx: s0.fx }] });   // setting an effect by hand ends WLED's playlist; same effect = no visible change
  await sleep(400);
  return st.pl;
}
const freeIn = (file, taken = new Set()) => { for (let i = 1; i <= 250; i++) if (!taken.has(i) && (!file[i] || !Object.keys(file[i]).length)) { taken.add(i); return i; } return null; };
// edit(file): changes the parsed presets object in place; it's handed the
// freshest copy, under the lock, so it should pick any new slots itself
// (freeIn). Whatever it returns is passed back. A playlist that was playing is
// restarted afterwards if it still exists.
function rewritePresets(edit, what) { return withLock(what.toLowerCase(), check => rewritePresetsLocked(edit, what, check)); }
async function rewritePresetsLocked(edit, what, check) {
  status(what + ": reading the controller's presets…");
  let text = await queued(async () => { const r = await timedFetch(BASE + "/presets.json", { cache: "no-store" }, 20000); if (!r.ok) throw new Error("presets.json → HTTP " + r.status); return r.text(); });
  let file;
  try { file = JSON.parse(text); } catch { throw new Error("the controller's presets.json is damaged, so nothing was written. It needs repairing first"); }
  const result = edit(file);
  if (!file["0"]) file["0"] = {};
  status(what + ": pausing anything that's playing…");
  const wasPlaying = await stopPlaylist();   // nothing may read the file while it's rewritten
  await uploadFile(PRESET_BACKUP, text);
  await check();
  status(what + ": writing presets…");
  await uploadFile("/presets.json", JSON.stringify(file));
  await sleep(500);
  const back = await api("/presets.json", undefined, 20000);       // read back: must parse and match
  for (const k of Object.keys(file)) if (JSON.stringify(back[k] || {}) !== JSON.stringify(file[k])) throw new Error("preset " + k + " didn't read back correctly (a backup is in " + PRESET_BACKUP + ")");
  presets = back; presetsOk = true; cacheSet("presets", presets); if (typeof lastPmt !== "undefined") lastPmt = -1;
  renderScenes(); renderPlaylists(); renderPlRows(); renderEffects();
  if (wasPlaying && back[wasPlaying]?.playlist && !isDraftPreset(back[wasPlaying])) await api("/json/state", { ps: wasPlaying });
  status(what + ": done");
  return result;
}

// ---------- installing an effect to play by itself ----------
// One preset per frame on the whole strip plus a looping playlist, recorded in
// the effect's installs[controllerId] (direct mode: the studio file's v2 entry).
const INSTALL_KEY = () => CID || "_direct";
const installOf = e => e?.installs?.[INSTALL_KEY()] || null;
async function installEffect(e, { play = true } = {}) {
  if (!presetsReady()) throw new Error("still loading the controller's presets");
  const x = effFull(e), name = x.name, pad = String(x.frames.length).length, old = installOf(e);
  const { pl, ids } = await rewritePresets(file => {
    const taken = new Set(), reuse = old ? [old.pl, ...old.frames] : [];
    const next = () => { while (reuse.length) { const id = reuse.shift(); if (!taken.has(id)) { taken.add(id); return id; } } return freeIn(file, taken); };
    const pl = next(), ids = x.frames.map(() => next());
    if (!pl || ids.includes(null)) throw new Error("not enough free preset slots on the controller");
    if (old) for (const id of [old.pl, ...old.frames]) if (!taken.has(id)) delete file[id];
    ids.forEach((id, i) => { file[id] = { n: `${name} · ${String(i + 1).padStart(pad, "0")}`, on: true, seg: fxSegList(effFrameSegsFor(x, [[0, COUNT]], i), i === 0 ? MAXSEG : 0) }; });
    file[pl] = { n: name, on: true, playlist: loopPl(ids, x.frames.map(f => f.hold), x.smooth, x.time) };
    return { pl, ids };
  }, "Putting " + name + " on the lights");
  if (SERVER_MODE && !e.legacy) {
    const cur = effById(e.id) || e;
    await libSave({ ...cur, installs: { ...(cur.installs || {}), [INSTALL_KEY()]: { pl, frames: ids, at: new Date().toISOString() } } });
  } else {
    const def = libBody(x); delete def.name; delete def.installs;
    const oldPl = e.legacy ? +String(e.id).slice(3) : 0;
    updateStore(st => { st.effects = st.effects.filter(y => y.pl !== pl && y.pl !== oldPl); st.effects.push({ name, pl, frames: ids, def }); });
  }
  if (play) { await api("/json/state", { on: true, ps: pl }); setPlaying(pl); dirty = true; sentSnap = null; if (typeof renderSendState === "function") renderSendState(); }
  return pl;
}
async function uninstallEffect(e) {
  const inst = installOf(e); if (!inst) return;
  await rewritePresets(file => { for (const id of [inst.pl, ...inst.frames]) delete file[id]; }, "Removing " + e.name + " from the controller");
  if (e.legacy || !SERVER_MODE) updateStore(st => { st.effects = st.effects.filter(y => y.pl !== inst.pl); });
  else { const cur = effById(e.id) || e, ins = { ...(cur.installs || {}) }; delete ins[INSTALL_KEY()]; await libSave({ ...cur, installs: ins }); }
}

// ---------- saving from the editor ----------
async function saveEff(asNew) {
  const name = eff.name.trim(); if (!name) { $("#effname").focus(); return status("Give the effect a name first", true); }
  stopTry();
  const btns = [$("#effsave"), $("#effsavenew")]; btns.forEach(b => b.disabled = true);
  try {
    let saved;
    if (SERVER_MODE) {
      const cur = !asNew && eff.id && !eff.legacy ? effById(eff.id) : null;
      saved = await libSave({ ...eff, name, id: cur ? eff.id : null, updatedAt: cur ? eff.updatedAt : null, installs: cur?.installs || {} });
      // installed on this controller (playing by itself): bring it up to date there too
      if (installOf(saved) && presetsOk) { try { await installEffect(saved, { play: false }); saved = effById(saved.id) || saved; } catch (err) { status("Saved, but couldn't update it on the lights: " + err.message, true); } }
    } else {
      const was = !asNew && eff.legacy ? effById(eff.id) : null;
      await installEffect({ ...eff, name, legacy: !!was, id: was ? eff.id : null, installs: was ? was.installs : {} }, { play: false });
      EFFECTS_LIB = (store.effects || []).map(legacyAsLib);
      const ent = store.effects.find(y => y.name === name); saved = ent ? legacyAsLib(ent) : null;
    }
    if (saved) eff = { ...effDefault(), ...structuredClone(saved) };
    cacheSet("eff", null);
    const lay = effLayer();
    if (lay && saved && $("#effuse").checked) {
      applyEffectToLayers(saved.id, [lay.id]);
      status(`Saved ${name}; ${layerLabel(lay)} plays it`);
    } else status(`Saved ${name} in the effects library`);
    renderEff(); renderEffects();
  } catch (e) { status("Couldn't save the effect: " + e.message, true); }
  finally { renderEffInfo(); }
}
$("#effsave").onclick = () => saveEff(false);
$("#effsavenew").onclick = () => saveEff(true);

/** Make layers play a library effect (kind "custom"). No ids: the selected layers, or a new layer when none. */
function applyEffectToLayers(effectId, ids) {
  const e = effById(effectId); if (!e) return;
  const doIt = () => {
    let list = ids ? ids.map(id => layerById(id)).filter(Boolean) : (typeof selectedLayers === "function" ? selectedLayers() : []);
    if (!list.length && typeof addLayer === "function") { addLayer({ n: e.name, kind: "custom", custom: { effectId } }); return; }
    for (const l of list) { l.kind = "custom"; l.custom = { effectId }; }
  };
  if (typeof edit === "function") edit(doIt); else { doIt(); if (typeof renderAll === "function") renderAll(); if (typeof changed === "function") changed(); }
  const n = L.filter(l => l.on && l.kind === "custom").length;
  if (n > 1) status(`${n} layers now play custom effects. Only one can play on the lights at a time, so the build won't send until just one is on`, true);
}

// ---------- which presets belong to effects (hidden from Scenes / Playlists) ----------
function effOwned() {
  const own = new Set();
  for (const e of store.effects || []) { own.add(e.pl); e.frames.forEach(id => own.add(id)); }
  const k = INSTALL_KEY();
  for (const e of EFFECTS_LIB) { const i = e.installs?.[k]; if (i) { own.add(i.pl); i.frames.forEach(id => own.add(id)); } }
  for (const [id, p] of Object.entries(presets || {})) {
    if (isDraftPreset(p)) own.add(+id);
    if (p?.studio?.frames) p.studio.frames.forEach(f => own.add(f));     // a scene's custom-effect frames
  }
  return own;
}

// The playlist running on the lights (WLED's state.pl, -1 = none), for the Now playing mark
let fxPlayingPl = -1;
function setPlaying(pl) { pl = pl ?? -1; if (pl === fxPlayingPl) return; fxPlayingPl = pl; callIf("renderEffects"); if (typeof renderScenes === "function") renderScenes(); }
// v2: the build strip previewed a saved effect; previews now play in the Effects card
function stopPreview() { if (typeof libFxPrevStop === "function") libFxPrevStop(); }
