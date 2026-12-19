// The timeline editor's effect picker and color sets: the Forge's (www/js/studio/editor.js
// #fxdlg, pattern.js's color-set picker), as dialogs.
//
//   effectDialog({ createEngine, FX, FXDATA, PAL, seg, gs, colors, scene, musicOnly, controllerIds, title, onFx, onMusic, onLook, onSaveLook })
//     the effect groups of the Forge (js/fx-meta.js) on the left, a search and "Hide 🔒 fixed-color
//     effects" on top; each effect with a picture of how it moves (a strip of LEDs, time running down:
//     drawn by WLED's own effect code with the cue's colors and palette), 🔒 for effects with their own
//     colors, ★ favorites (yours, and the Forge's on the show's controllers), and Saved looks (an effect
//     with its colors, palette and sliders, or a scene; kept in this browser). Picking one applies it at
//     once; the dialog stays open to try others.
//     Music effects (first): Glowsmith's own (music-fx.js), drawn from the song; their pictures play a
//     short made-up song (DEMO_SONG) in `colors`. musicOnly: just those (a layer's effect).
//   musicLook(fx, colors, prev)   a Glowsmith effect's look (state.gs) with sensible settings
//   drawMusicPicture(canvas, gs)  its picture (PICTURE size)
//   colorSetDialog({ PAL, paletteEngine, controllerIds, title, group, value, onSet, onPalette, multi, chosen, onChange })
//     the Forge's color sets: Everyday, the holidays and teams chosen in Settings → Color sets,
//     ★ My sets (the Forge's, on the show's controllers) and WLED's palettes. multi: pick several
//     (chosen: [{ name, colors }]; each click adds or removes one, onChange(list)), e.g. for auto-build.
//   lookSwatch(state, paletteEngine), paletteCss(pal, paletteEngine)   CSS backgrounds (a music effect: its colors)
//   musicColors(gs)   a music effect's colors (a stack: its layers')
//   drawPicture(canvas, createEngine, fx, seg)   an effect's picture
//   stripEffect(fxdata)   an effect a show can use (not 2D-only, not sound-reactive)
//   savedLooks(), saveLook(name, state, source)
import { icon, esc, openDialog, h } from "./ui.js";
import { api } from "./api.js";
import "./fx-meta.js";
import { EVERYDAY, studioGroups } from "./colorsets/index.js";
import { MUSIC_FX, renderMusicFx } from "./music-fx.js";

const M = globalThis.GLOWSMITH_FX;
const LEDS = 30, ROWS = 22, FRAME_MS = 70;
const FAV_KEY = "glowsmith:fxFavorites", UNFAV_KEY = "glowsmith:fxUnfavorites", LOOKS_KEY = "glowsmith:looks";
const CAT_KEY = "glowsmith:fxCat", HIDE_KEY = "glowsmith:fxHideFixed", SETGROUP_KEY = "glowsmith:setGroup";
const lsGet = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
export const savedLooks = () => lsGet(LOOKS_KEY, []);
export function saveLook(name, state, source = null) {
  const list = savedLooks().filter(l => l.name !== name);
  list.unshift({ id: "l" + Date.now().toString(36), name, state, ...(source ? { source } : {}) });
  lsSet(LOOKS_KEY, list.slice(0, 100));
}
const removeLook = id => lsSet(LOOKS_KEY, savedLooks().filter(l => l.id !== id));
// scroll `el` into view inside its scrolling box only (scrollIntoView would move the page too)
function reveal(box, el) {
  if (!box || !el) return;
  const b = box.getBoundingClientRect(), r = el.getBoundingClientRect();
  if (r.top < b.top) box.scrollTop += r.top - b.top - 4;
  else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom + 4;
}
const hex = c => "#" + (Array.isArray(c) ? c : [0, 0, 0]).slice(0, 3).map(v => (v | 0).toString(16).padStart(2, "0")).join("");
export const colorStrip = cs => `<span class="tle-cstrip" aria-hidden="true">${cs.map(c => `<i style="background:${esc(c)}"></i>`).join("")}</span>`;

// effects a show can't use on a strip: 2D-only ones (a matrix), and sound-reactive ones (they listen to a
// microphone on the controller; a show streams finished frames instead: use "Follow the music")
export const stripEffect = fxdata => !M.isAudio(fxdata) && !M.is2D(fxdata);

// ---------- the Forge's shared file on the show's controllers (/glowsmith.json): favorite effects, My sets
const forgeFiles = new Map();   // controller id → Promise<{ favFx, mySets }>
// a controller without the file: remembered for this tab (10 min), so the two 404s aren't asked on every load
const NONE_KEY = "glowsmith:forgeNone", NONE_MS = 10 * 60000;
const noneAt = id => { try { return JSON.parse(sessionStorage.getItem(NONE_KEY) || "{}")[id] || 0; } catch { return 0; } };
const rememberNone = id => { try { const m = JSON.parse(sessionStorage.getItem(NONE_KEY) || "{}"); m[id] = Date.now(); sessionStorage.setItem(NONE_KEY, JSON.stringify(m)); } catch {} };
function forgeStore(ids = []) {
  const one = id => {
    if (!forgeFiles.has(id)) forgeFiles.set(id, (async () => {
      if (Date.now() - noneAt(id) < NONE_MS) return { favFx: [], mySets: [] };
      let missing = 0;
      for (const f of ["/glowsmith.json", "/wled-studio.json"]) {
        try {
          const r = await fetch(`/c/${encodeURIComponent(id)}${f}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
          if (r.ok) { const d = await r.json(); return { favFx: Array.isArray(d?.favFx) ? d.favFx : [], mySets: Array.isArray(d?.mySets) ? d.mySets : [] }; }
          if (r.status === 404) missing++;
        } catch {}
      }
      if (missing === 2) rememberNone(id);
      return { favFx: [], mySets: [] };
    })());
    return forgeFiles.get(id);
  };
  return Promise.all(ids.slice(0, 12).map(one)).then(list => {
    const favFx = new Set(list.flatMap(x => x.favFx).filter(Number.isInteger)), mySets = new Map();
    for (const x of list) for (const s of x.mySets) {
      if (!s || typeof s.name !== "string" || !Array.isArray(s.colors) || mySets.has(s.name)) continue;
      const cs = s.colors.map(String).filter(c => /^#?[0-9a-f]{6}$/i.test(c)).map(c => c.startsWith("#") ? c : "#" + c);
      if (cs.length) mySets.set(s.name, cs);
    }
    return { favFx, mySets: Object.fromEntries(mySets) };
  });
}
// your favorites: the Forge's (on the show's controllers) and the ones you starred here, less the ones you un-starred here
const favorites = forge => { const s = new Set([...forge, ...lsGet(FAV_KEY, [])]); for (const i of lsGet(UNFAV_KEY, [])) s.delete(i); return s; };
function setFavorite(i, on) {
  const add = new Set(lsGet(FAV_KEY, [])), rm = new Set(lsGet(UNFAV_KEY, []));
  if (on) { add.add(i); rm.delete(i); } else { add.delete(i); rm.add(i); }
  lsSet(FAV_KEY, [...add]); lsSet(UNFAV_KEY, [...rm]);
}

// ---------- the pictures: one small engine draws every one, a few at a time between frames
let enginePromise = null;
const pictures = new Map();        // "fx|colors|pal" → ImageData
const queue = [];
let pumping = false;
function pump(createEngine) {
  if (pumping) return;
  pumping = true;
  enginePromise ||= createEngine({ ledCount: LEDS, seed: 7 });
  enginePromise.then(eng => {
    const step = () => {
      const t0 = performance.now();
      while (queue.length && performance.now() - t0 < 10) {
        const job = queue.shift();
        if (!job.canvas.isConnected) continue;
        let img = pictures.get(job.key);
        if (!img) {
          img = new ImageData(LEDS, ROWS);
          try {
            eng.setState({ on: true, bri: 255, transition: 0, seg: [{ id: 0, start: 0, stop: LEDS, fx: 0 }] });
            eng.setState({ on: true, bri: 255, transition: 0, seg: [{ id: 0, start: 0, stop: LEDS, ...job.seg, fx: job.fx }] });
            for (let r = 0, t = 1000; r < ROWS; r++, t += FRAME_MS) {
              const rgb = eng.render(t);
              for (let i = 0; i < LEDS; i++) { const o = (r * LEDS + i) * 4; img.data[o] = rgb[i * 3]; img.data[o + 1] = rgb[i * 3 + 1]; img.data[o + 2] = rgb[i * 3 + 2]; img.data[o + 3] = 255; }
            }
          } catch { /* an effect the engine can't draw on a strip: leave it dark */ }
          pictures.set(job.key, img);
        }
        job.canvas.getContext("2d").putImageData(img, 0, 0);
      }
      if (queue.length) requestAnimationFrame(step); else pumping = false;
    };
    step();
  }).catch(() => { pumping = false; });
}
/** draw an effect's picture into a canvas (PICTURE.width × PICTURE.height) with a look's colors and palette */
export function drawPicture(canvas, createEngine, fx, seg = {}) {
  const key = `${fx}|${JSON.stringify(seg.col || [])}|${seg.pal ?? 0}`, img = pictures.get(key);
  if (img) { canvas.getContext("2d").putImageData(img, 0, 0); return; }
  queue.push({ canvas, fx, key, seg: { col: seg.col, pal: seg.pal ?? 0, sx: 128, ix: 128 } });
  pump(createEngine);
}
export const PICTURE = { width: LEDS, height: ROWS };

// ---------- Glowsmith's own effects (music-fx.js): their pictures play a short made-up song
export const MUSIC_GROUP = "Music effects";
export const MUSIC_KEYS = Object.keys(MUSIC_FX).filter(k => k !== "stack");
const DEFAULT_COLS = [[255, 120, 20], [255, 40, 140], [40, 120, 255]];
const WHEEL = [[255, 40, 40], [255, 150, 0], [240, 230, 40], [40, 220, 90], [40, 140, 255], [170, 70, 255]];
/** a Glowsmith effect's look with its defaults: the colors given (up to 8), the previous look's instrument and axis where they fit */
export function musicLook(fx, colors, prev = null) {
  const def = MUSIC_FX[fx];
  let col = (colors || []).filter(c => Array.isArray(c) && c.some(Boolean)).slice(0, 8).map(c => c.slice(0, 3).map(v => Math.max(0, Math.min(255, Math.round(v)))));
  if (!col.length) col = DEFAULT_COLS.map(c => c.slice());
  if (fx === "chord" && col.length < 3) col = WHEEL.map(c => c.slice());   // a color per chord: one or two colors wouldn't change
  const g = { fx };
  if (def.src) g.src = prev?.src && def.src.includes(prev.src) ? prev.src : def.srcDef;
  if (def.styles) g.style = def.styles[0];
  if (prev?.axis) g.axis = prev.axis;
  g.col = col;
  return g;
}

// a song of 8 s at 120 BPM: a sung line rising and falling, kick / snare / hats, bass and piano on the chords, a swell
export const DEMO_SONG = (() => {
  const beat = 500, dur = 8000, step = 50, n = dur / step;
  const beats = Array.from({ length: 16 }, (_, i) => i * beat);
  const chords = [[0, 0, 0], [2000, 9, 1], [4000, 5, 0], [6000, 7, 0]];
  const rootAt = t => chords.filter(c => c[0] <= t).at(-1)[1];
  const vocals = [[0, 60, 400], [500, 62, 400], [1000, 64, 400], [1500, 67, 700], [2250, 69, 250], [2500, 72, 900], [3500, 69, 400], [4000, 67, 400],
    [4500, 64, 400], [5000, 62, 700], [5750, 60, 250], [6000, 64, 450], [6500, 67, 450], [7000, 72, 900]];
  const bass = beats.map(t => [t, 36 + rootAt(t), 420]);
  const piano = beats.flatMap(t => [0, 4, 7].map((d, k) => [t + k * 120, 60 + rootAt(t) + d, 300]));
  const guitar = beats.flatMap(t => [[t + 250, 55 + rootAt(t), 200]]);
  const other = chords.map(c => [c[0], 67 + c[1], 1800]);
  const hits = { kick: beats.slice(), snare: beats.filter((_, i) => i % 2), hat: beats.map(t => t + 250), accent: [0, 2000, 4000, 6000] };
  const notes = { vocals, bass, piano, guitar, other };
  hits.vocal = vocals.map(x => x[0]); hits.bassnote = bass.map(x => x[0]); hits.piano = piano.map(x => x[0]); hits.guitar = guitar.map(x => x[0]); hits.other = other.map(x => x[0]);
  // the loudness per 50 ms step (0-255): each instrument from its notes / hits
  const curve = fn => { const a = new Uint8Array(n); for (let i = 0; i < n; i++) a[i] = Math.max(0, Math.min(255, Math.round(255 * fn(i * step)))); return btoa(String.fromCharCode(...a)); };
  const fromHits = (list, decay) => t => { let v = 0; for (const h of list) if (t >= h) v = Math.max(v, Math.exp(-(t - h) / decay)); return v; };
  const fromNotes = list => t => { let v = 0; for (const [at, , d] of list) if (t >= at) v = Math.max(v, t < at + d ? 0.9 : 0.9 * Math.exp(-(t - at - d) / 150)); return v; };
  const swell = t => 0.45 + 0.4 * Math.sin(Math.PI * t / dur);
  const kick = fromHits(hits.kick, 120), hat = fromHits(hits.hat, 60);
  return {
    durationMs: dur, bpm: 120, beatOffsetMs: 0, downbeat: 0, hits, notes, chords,
    energy: { stepMs: step, level: curve(t => swell(t) * (0.7 + 0.3 * kick(t))), bass: curve(t => 0.2 + 0.8 * kick(t)), high: curve(t => 0.15 + 0.85 * hat(t)) },
    stems: { stepMs: step, level: { vocals: curve(fromNotes(vocals)), drums: curve(t => Math.max(kick(t), 0.6 * hat(t))), bass: curve(fromNotes(bass)),
      guitar: curve(fromNotes(guitar)), piano: curve(fromNotes(piano)), other: curve(fromNotes(other)) } },
  };
})();
const musicPictures = new Map();   // look (JSON) → ImageData
const MUSIC_T0 = 1800, MUSIC_ROW_MS = 110;
/** draw a Glowsmith effect's picture (time running down, as the WLED ones) over the made-up song */
export function drawMusicPicture(canvas, gs) {
  const key = JSON.stringify(gs);
  let img = musicPictures.get(key);
  if (!img) {
    img = new ImageData(LEDS, ROWS);
    const out = new Uint8Array(LEDS * 3), ctx = { t: 0, leds: LEDS, pos: null, member: null, tl: DEMO_SONG, seed: 7, _c: null };
    for (let r = 0; r < ROWS; r++) {
      ctx.t = MUSIC_T0 + r * MUSIC_ROW_MS;
      renderMusicFx(gs, ctx, out);
      for (let i = 0; i < LEDS; i++) { const o = (r * LEDS + i) * 4; img.data[o] = out[i * 3]; img.data[o + 1] = out[i * 3 + 1]; img.data[o + 2] = out[i * 3 + 2]; img.data[o + 3] = 255; }
    }
    if (musicPictures.size > 300) musicPictures.clear();
    musicPictures.set(key, img);
  }
  canvas.getContext("2d").putImageData(img, 0, 0);
}

// ---------- the effect dialog
export function effectDialog({ createEngine, FX, FXDATA = [], paletteEngine, seg, gs = null, colors = null, scene = false, musicOnly = false, controllerIds = [], title = "Choose an effect", onFx, onMusic, onLook, onSaveLook, onClose }) {
  let cur = seg || {}, cat = musicOnly ? "music" : lsGet(CAT_KEY, "all"), q = "", hide = !!lsGet(HIDE_KEY, false), forgeFav = new Set();
  const all = musicOnly ? [] : FX.map((n, i) => [i, n]).filter(([i, n]) => n && n !== "RSVD" && n !== "-" && (stripEffect(FXDATA[i]) || i === (seg?.fx ?? 0)))
    .sort((a, b) => a[0] === 0 ? -1 : b[0] === 0 ? 1 : a[1].localeCompare(b[1]));
  const catOf = i => M.category(FX[i], FXDATA[i]), fixed = i => M.colorMode(FXDATA[i]) === "fixed";
  // the Forge's groups, less the ones a show can't use (music-reactive, 2D), plus your saved looks; Glowsmith's own first
  const CATS = musicOnly ? [["music", MUSIC_GROUP]] : [["music", MUSIC_GROUP], M.CATS[0], ["looks", "Saved looks"], ...M.CATS.slice(1).filter(([c]) => c !== "audio" && c !== "2d")];
  if (!CATS.some(([c]) => c === cat)) cat = "all";
  // the music effects: their pictures in the cue's colors; favorites as "gs:<fx>" next to WLED's effect numbers
  const musicSel = () => gs && gs.fx !== "stack" ? gs.fx : null;
  const musicPic = k => musicLook(k, colors, musicSel() === k ? gs : null);
  const musicIn = (c, favs) => c === "music" || c === "all" ? MUSIC_KEYS : c === "fav" ? MUSIC_KEYS.filter(k => favs.has("gs:" + k)) : [];
  const musicFind = s => MUSIC_KEYS.filter(k => `${MUSIC_FX[k].name} ${MUSIC_FX[k].hint} music`.toLowerCase().includes(s));
  const d = h("dialog", { class: "dialog wide tle-pickdlg", "aria-labelledby": "fxd-t" });
  d.innerHTML = `
    <div class="dialog-head"><h2 id="fxd-t">${esc(title)}</h2><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body tle-pick">
      <div class="row wrap tle-pick-top"><div class="search-input grow">${icon("search")}<input class="input" type="search" placeholder="Search effects" data-q aria-label="Search effects" autocomplete="off" spellcheck="false"></div>
        ${musicOnly ? "" : `<label class="check small" data-tip="Hide effects marked 🔒: they use their own built-in colors instead of yours"><input type="checkbox" data-hide ${hide ? "checked" : ""}> Hide 🔒 fixed-color effects</label>`}</div>
      <div class="tle-pick-cols">
        <div class="tle-pick-groups" role="group" aria-label="Groups" data-cats></div>
        <div class="tle-pick-list" role="listbox" aria-label="Effect" data-list></div>
      </div>
    </div>
    <div class="dialog-foot"><span class="small dim grow" data-cur></span><button class="btn btn-primary" type="button" data-close>Done</button></div>`;
  document.body.append(d);
  const list = d.querySelector("[data-list]");
  // a row is only its shell (its name and 🔒, the same height) until it scrolls into view: then its star, picture
  // and swatch are made and the picture drawn (the first few at once, before the dialog shows)
  let favs = new Set();
  const fill = row => {
    delete row.dataset.lazy;
    if (row.dataset.gs) {
      const k = row.dataset.gs;
      row.innerHTML = `<button type="button" class="tle-pick-star" data-star="gs:${k}" aria-pressed="${favs.has("gs:" + k)}" aria-label="Favorite ${esc(MUSIC_FX[k].name)}">${icon(favs.has("gs:" + k) ? "star-filled" : "star", { size: 12 })}</button>
        <canvas width="${LEDS}" height="${ROWS}" data-gspic="${k}" aria-hidden="true"></canvas>
        <span class="nm"><span class="truncate">${esc(MUSIC_FX[k].name)}</span><span class="tle-pick-hint truncate">${esc(MUSIC_FX[k].hint)}</span></span>
        <span class="tle-pick-tag tle-pick-music" data-tip="Glowsmith's own: drawn from the song's notes, drums and loudness">${icon("music", { size: 12 })}</span>`;
      drawMusicPicture(row.querySelector("canvas"), musicPic(k));
    } else {
      const i = +row.dataset.fx, n = FX[i];
      row.innerHTML = `<button type="button" class="tle-pick-star" data-star="${i}" aria-pressed="${favs.has(i)}" aria-label="Favorite ${esc(n)}">${icon(favs.has(i) ? "star-filled" : "star", { size: 12 })}</button>
        <canvas width="${LEDS}" height="${ROWS}" data-pic="${i}" aria-hidden="true"></canvas>
        <span class="nm truncate">${esc(n)}</span>
        ${fixed(i) ? `<span class="tle-pick-tag" data-tip="${esc(M.MODE_TIP.fixed)}">🔒</span><span class="tle-pick-fixed" style="background:${M.fixedCss(n)}" aria-hidden="true"></span>` : ""}`;
      drawPicture(row.querySelector("canvas"), createEngine, i, cur);
    }
  };
  const io = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); if (e.target.dataset.lazy) fill(e.target); }
  }, { root: list, rootMargin: "600px" });   // about a screen ahead
  const EAGER = 12;   // rows made before the dialog shows: more than fit its list (a search: every match)
  const inCat = (c, favs) => all.filter(([i]) => c === "all" || (c === "fav" ? favs.has(i) : catOf(i) === c));
  const render = () => {
    favs = favorites(forgeFav);
    d.querySelector("[data-cats]").innerHTML = CATS.map(([c, n]) => {
      const k = c === "looks" ? savedLooks().length : inCat(c, favs).length + musicIn(c, favs).length;
      return k || c === "fav" || c === "looks" || c === "music" ? `<button type="button" class="tle-pick-g" data-cat="${c}" aria-pressed="${c === cat && !q}">${esc(n)}<span class="n">${k}</span></button>` : "";
    }).join("");
    d.querySelector("[data-cur]").textContent = musicOnly ? (musicSel() ? `Now: ${MUSIC_FX[musicSel()].name}` : "Pick the layer's effect")
      : gs ? `Now: ${gs.fx === "stack" ? "Layers of music effects" : MUSIC_FX[gs.fx]?.name || ""} (a music effect)` : scene ? "A scene: pick an effect to replace it" : `Now: ${FX[cur.fx ?? 0] || ""}`;
    io.disconnect();
    if (cat === "looks" && !q) {
      const looks = savedLooks();
      list.setAttribute("aria-label", "Saved looks");
      list.innerHTML = (onSaveLook ? `<button type="button" class="tle-pick-row tle-pick-save" data-save data-tip="Kept in this browser, for every show">${icon("plus")}<span>Save this cue's look</span></button>` : "")
        + (looks.length ? looks.map(l => `<div class="tle-pick-row" role="option" aria-selected="false" tabindex="0" data-look="${esc(l.id)}" aria-label="${esc(l.name)}">
            <span class="tle-pick-sw" style="background:${lookSwatch(l.state, paletteEngine)}"></span><span class="nm truncate">${esc(l.name)}</span>
            <button type="button" class="icon-btn icon-btn-sm btn-ghost" data-unlook="${esc(l.id)}" aria-label="Forget ${esc(l.name)}" data-tip="Forget">${icon("x", { size: 12 })}</button></div>`).join("")
          : `<p class="small dim tle-pick-none">No saved looks yet.</p>`);
      return;
    }
    list.setAttribute("aria-label", "Effect");
    let shown = q ? all.filter(([, n]) => n.toLowerCase().includes(q)) : inCat(cat === "looks" ? "all" : cat, favs);
    if (hide) shown = shown.filter(([i]) => !fixed(i) || i === cur.fx);
    const music = q ? musicFind(q) : musicIn(cat, favs);
    const musicRows = music.map(k => `<div class="tle-pick-row tle-pick-gs" role="option" tabindex="0" data-gs="${k}" data-lazy aria-selected="${musicSel() === k}" aria-label="${esc(MUSIC_FX[k].name)}" aria-description="${esc(MUSIC_FX[k].hint)}">
        <span class="nm"><span class="truncate">${esc(MUSIC_FX[k].name)}</span><span class="tle-pick-hint truncate">${esc(MUSIC_FX[k].hint)}</span></span></div>`).join("");
    list.innerHTML = musicRows + (shown.length ? shown.map(([i, n]) => `<div class="tle-pick-row" role="option" tabindex="0" data-fx="${i}" data-lazy aria-selected="${!scene && !gs && i === (cur.fx ?? 0)}" aria-label="${esc(n)}">
        <span class="nm truncate">${esc(n)}</span>${fixed(i) ? `<span class="tle-pick-tag">🔒</span>` : ""}</div>`).join("")
      : music.length || cat === "music" ? "" : `<p class="small dim tle-pick-none">${cat === "fav" && !q ? "No favorites yet: ★ an effect." : "No effect by that name."}</p>`);
    if (musicOnly && !music.length) list.innerHTML = `<p class="small dim tle-pick-none">No effect by that name.</p>`;
    list.querySelectorAll("[data-lazy]").forEach((row, k) => (q || k < EAGER ? fill(row) : io.observe(row)));
    reveal(list, list.querySelector('[aria-selected="true"]'));
  };
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => { io.disconnect(); d.remove(); onClose?.(); });
  d.querySelector("[data-q]").oninput = e => { q = e.target.value.trim().toLowerCase(); render(); };
  if (!musicOnly) d.querySelector("[data-hide]").onchange = e => { hide = e.target.checked; lsSet(HIDE_KEY, hide); render(); };
  d.querySelector("[data-cats]").onclick = e => { const b = e.target.closest("[data-cat]"); if (!b) return; cat = b.dataset.cat; lsSet(CAT_KEY, cat); q = ""; d.querySelector("[data-q]").value = ""; render(); };
  const choose = e => {
    const star = e.target.closest("[data-star]");
    if (star) { const i = star.dataset.star.startsWith("gs:") ? star.dataset.star : +star.dataset.star; setFavorite(i, !favorites(forgeFav).has(i)); render(); return; }
    const un = e.target.closest("[data-unlook]");
    if (un) { removeLook(un.dataset.unlook); render(); return; }
    if (e.target.closest("[data-save]")) { onSaveLook?.(() => render()); return; }
    const lk = e.target.closest("[data-look]");
    if (lk) { const l = savedLooks().find(x => x.id === lk.dataset.look); if (l) onLook?.(l); return; }
    const g = e.target.closest("[data-gs]");
    if (g) { gs = musicLook(g.dataset.gs, colors, musicSel() ? gs : null); scene = false; onMusic?.(g.dataset.gs); render(); return; }
    const b = e.target.closest("[data-fx]");
    if (b) { const fx = +b.dataset.fx; cur = { ...cur, fx }; scene = false; gs = null; onFx?.(fx); render(); }
  };
  list.onclick = choose;
  list.addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches(".tle-pick-row")) { e.preventDefault(); choose(e); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...list.querySelectorAll(".tle-pick-row")], i = rows.indexOf(document.activeElement);
    if (i < 0) return;
    const to = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
    e.preventDefault(); if (to?.dataset.lazy) fill(to); to?.focus();
  });
  render();
  openDialog(d);
  if (!matchMedia("(pointer: coarse)").matches) d.querySelector("[data-q]").focus();
  forgeStore(controllerIds).then(f => { forgeFav = f.favFx; if (d.isConnected) render(); });
  return {
    /** the cue's look changed (its colors / palette): redraw the pictures */
    setSeg(s, isScene = scene) { cur = s || {}; scene = isScene; gs = null; if (d.isConnected) render(); },
    /** the same for any look: WLED's segment, or a music effect (gs) and the colors its pictures use */
    setLook({ seg: s = {}, gs: g = null, colors: cs = colors, scene: isScene = false }) { cur = s; gs = g; colors = cs; scene = isScene; if (d.isConnected) render(); },
    close() { d.close(); },
  };
}

// ---------- color sets
const PALS_GROUP = "WLED palettes", MINE = "★ My sets";
let colorSetsSetting;   // settings.colorSets (which holidays and teams), loaded once
const colorSetChoice = () => colorSetsSetting === undefined
  ? api.settings.get().then(s => (colorSetsSetting = s?.colorSets ?? null)).catch(() => null)
  : Promise.resolve(colorSetsSetting);
export function colorSetDialog({ PAL, paletteEngine, controllerIds = [], title = "Color sets", group = null, value = null, onSet, onPalette, onClose, multi = false, chosen = [], onChange }) {
  let groups = [["Everyday", { ...EVERYDAY }]], mine = {};
  let sel = group || lsGet(SETGROUP_KEY, "Everyday");
  let picked = chosen.map(x => ({ name: x.name, colors: x.colors.map(c => c.toLowerCase()) }));
  const key = (n, cs) => `${n}|${cs.map(c => c.toLowerCase()).join()}`;
  const isPicked = (n, cs) => picked.some(x => key(x.name, x.colors) === key(n, cs));
  const d = h("dialog", { class: "dialog wide tle-pickdlg", "aria-labelledby": "csd-t" });
  d.innerHTML = `
    <div class="dialog-head"><h2 id="csd-t">${esc(title)}</h2><a class="small tle-pick-more" href="settings.html#colorsets" data-tip="Which holidays and teams show here">More sets</a><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body tle-pick">
      <div class="tle-pick-cols">
        <div class="tle-pick-groups" role="group" aria-label="Groups" data-groups></div>
        <div class="tle-pick-list" role="listbox" aria-label="Color sets" ${multi ? `aria-multiselectable="true"` : ""} data-sets></div>
      </div>
    </div>
    <div class="dialog-foot"><span class="grow small dim" data-npicked aria-live="polite"></span><button class="btn btn-primary" type="button" data-close>Done</button></div>`;
  document.body.append(d);
  const all = () => [...groups, [MINE, mine], ...(onPalette ? [[PALS_GROUP, null]] : [])];
  const render = () => {
    const gs = all();
    if (!gs.some(([g]) => g === sel)) sel = "Everyday";
    d.querySelector("[data-groups]").innerHTML = gs.map(([g, sets]) => `<button type="button" class="tle-pick-g" data-g="${esc(g)}" aria-pressed="${g === sel}">${esc(g)}<span class="n">${g === PALS_GROUP ? PAL.length : Object.keys(sets).length}</span></button>`).join("");
    const box = d.querySelector("[data-sets]");
    if (sel === PALS_GROUP) {
      box.setAttribute("aria-label", "Palettes");
      box.innerHTML = PAL.map((n, i) => `<div class="tle-pick-row" role="option" tabindex="0" data-pal="${i}" aria-selected="${value?.pal === i}" aria-label="${esc(n)}"><span class="tle-pick-sw" style="background:${paletteCss(i, paletteEngine)}"></span><span class="nm truncate">${esc(n.replace(/^\* /, ""))}</span></div>`).join("");
    } else {
      const sets = Object.entries(gs.find(([g]) => g === sel)?.[1] || {});
      box.setAttribute("aria-label", "Color sets");
      box.innerHTML = sets.length ? sets.map(([n, cs]) => { const on = multi ? isPicked(n, cs) : value?.cset === n;
        return `<div class="tle-pick-row${multi ? " tle-pick-multi" : ""}" role="option" tabindex="0" data-set="${esc(n)}" aria-selected="${on}" aria-label="${esc(n)}">${multi ? `<span class="tle-pick-check" aria-hidden="true">${on ? icon("check", { size: 12 }) : ""}</span>` : ""}${colorStrip(cs)}<span class="nm truncate">${esc(n)}</span></div>`; }).join("")
        : `<p class="small dim tle-pick-none">${sel === MINE ? "★ a set in the Forge to see it here." : "No sets."}</p>`;
    }
    if (multi) d.querySelector("[data-npicked]").textContent = picked.length ? `${picked.length} picked: ${picked.map(x => x.name).join(", ")}` : "Pick one or more";
    reveal(box, box.querySelector('[aria-selected="true"]'));
  };
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => { d.remove(); onClose?.(); });
  d.querySelector("[data-groups]").onclick = e => { const b = e.target.closest("[data-g]"); if (!b) return; sel = b.dataset.g; lsSet(SETGROUP_KEY, sel); render(); };
  const choose = e => {
    const p = e.target.closest("[data-pal]");
    if (p) { value = { pal: +p.dataset.pal }; onPalette?.(+p.dataset.pal); render(); return; }
    const s = e.target.closest("[data-set]");
    const colors = s && (all().find(([g]) => g === sel)?.[1] || {})[s.dataset.set];
    if (colors && multi) {
      picked = isPicked(s.dataset.set, colors) ? picked.filter(x => key(x.name, x.colors) !== key(s.dataset.set, colors)) : [...picked, { name: s.dataset.set, colors: colors.slice(0, 12).map(c => c.toLowerCase()) }];
      onChange?.(picked.slice()); render();
      d.querySelector(`[data-set="${CSS.escape(s.dataset.set)}"]`)?.focus();
    } else if (colors) { value = { cset: s.dataset.set }; onSet?.({ name: s.dataset.set, colors: colors.slice(0, 12) }); render(); }
  };
  d.querySelector("[data-sets]").onclick = choose;
  d.querySelector("[data-sets]").addEventListener("keydown", e => { if ((e.key === "Enter" || e.key === " ") && e.target.matches(".tle-pick-row")) { e.preventDefault(); choose(e); } });
  render();
  openDialog(d);
  // the holidays and teams chosen in Settings, and the Forge's own sets
  colorSetChoice().then(cs => { groups = [["Everyday", { ...EVERYDAY }], ...studioGroups(cs, new Date())]; if (d.isConnected) render(); });
  forgeStore(controllerIds).then(f => { mine = f.mySets; if (d.isConnected) render(); });
  return { close() { d.close(); } };
}

/** a music effect's colors (a stack: its layers', each color once) */
export function musicColors(gs) {
  const list = gs?.fx === "stack" ? (gs.layers || []).flatMap(l => l?.col || []) : gs?.col || [];
  const seen = new Set();
  return list.filter(c => Array.isArray(c) && !seen.has(c.join()) && seen.add(c.join()));
}

/** a CSS gradient of a WLED palette */
export function paletteCss(pal, paletteEngine) {
  try { return `linear-gradient(90deg, ${paletteEngine.paletteColors(pal, 8).map(hex).join(", ")})`; } catch { return "var(--panel-2)"; }
}

/** a CSS background for a look (its palette or colors) */
export function lookSwatch(state, paletteEngine) {
  if (state?.gs) { const cs = musicColors(state.gs).slice(0, 6).map(hex); return cs.length > 1 ? `linear-gradient(90deg, ${cs.join(", ")})` : cs[0] || "#444"; }
  const segs = state?.seg || [];
  if (segs.length > 1) return `linear-gradient(90deg, ${segs.slice(0, 6).map(x => hex(x.col?.[0])).join(", ")})`;
  const s = segs[0] || {};
  if (s.pal && paletteEngine) return paletteCss(s.pal, paletteEngine);
  const cols = (s.col || []).map(hex).filter(x => x !== "#000000");
  return cols.length > 1 ? `linear-gradient(90deg, ${cols.join(", ")})` : cols[0] || "#444";
}
