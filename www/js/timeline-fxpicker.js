// The timeline editor's effect picker and color sets: the Forge's (www/js/studio/editor.js
// #fxdlg, pattern.js's color-set picker), as dialogs.
//
//   effectDialog({ createEngine, FX, FXDATA, PAL, seg, scene, controllerIds, title, onFx, onLook, onSaveLook })
//     the effect groups of the Forge (js/fx-meta.js) on the left, a search and "Hide 🔒 fixed-color
//     effects" on top; each effect with a picture of how it moves (a strip of LEDs, time running down:
//     drawn by WLED's own effect code with the cue's colors and palette), 🔒 for effects with their own
//     colors, ★ favorites (yours, and the Forge's on the show's controllers), and Saved looks (an effect
//     with its colors, palette and sliders, or a scene; kept in this browser). Picking one applies it at
//     once; the dialog stays open to try others.
//   colorSetDialog({ PAL, paletteEngine, controllerIds, title, group, value, onSet, onPalette })
//     the Forge's color sets: Everyday, the holidays and teams chosen in Settings → Color sets,
//     ★ My sets (the Forge's, on the show's controllers) and WLED's palettes.
//   allColorSets(controllerIds) → [[group, { name: colors }]]   (the auto-builder's choices)
//   lookSwatch(state, paletteEngine), paletteCss(pal, paletteEngine)   CSS backgrounds
//   drawPicture(canvas, createEngine, fx, seg)   an effect's picture
//   stripEffect(fxdata)   an effect a show can use (not 2D-only, not sound-reactive)
//   savedLooks(), saveLook(name, state, source)
import { icon, esc, openDialog, h } from "./ui.js";
import { api } from "./api.js";
import "./fx-meta.js";
import { EVERYDAY, studioGroups } from "./colorsets/index.js";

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
function forgeStore(ids = []) {
  const one = id => {
    if (!forgeFiles.has(id)) forgeFiles.set(id, (async () => {
      for (const f of ["/glowsmith.json", "/wled-studio.json"]) {
        try {
          const r = await fetch(`/c/${encodeURIComponent(id)}${f}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
          if (r.ok) { const d = await r.json(); return { favFx: Array.isArray(d?.favFx) ? d.favFx : [], mySets: Array.isArray(d?.mySets) ? d.mySets : [] }; }
        } catch {}
      }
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

// ---------- the effect dialog
export function effectDialog({ createEngine, FX, FXDATA = [], paletteEngine, seg, scene = false, controllerIds = [], title = "Choose an effect", onFx, onLook, onSaveLook, onClose }) {
  let cur = seg || {}, cat = lsGet(CAT_KEY, "all"), q = "", hide = !!lsGet(HIDE_KEY, false), forgeFav = new Set();
  const all = FX.map((n, i) => [i, n]).filter(([i, n]) => n && n !== "RSVD" && n !== "-" && (stripEffect(FXDATA[i]) || i === (seg?.fx ?? 0)))
    .sort((a, b) => a[0] === 0 ? -1 : b[0] === 0 ? 1 : a[1].localeCompare(b[1]));
  const catOf = i => M.category(FX[i], FXDATA[i]), fixed = i => M.colorMode(FXDATA[i]) === "fixed";
  // the Forge's groups, less the ones a show can't use (music-reactive, 2D), plus your saved looks
  const CATS = [M.CATS[0], ["looks", "Saved looks"], ...M.CATS.slice(1).filter(([c]) => c !== "audio" && c !== "2d")];
  const d = h("dialog", { class: "dialog wide tle-pickdlg", "aria-labelledby": "fxd-t" });
  d.innerHTML = `
    <div class="dialog-head"><h2 id="fxd-t">${esc(title)}</h2><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body tle-pick">
      <div class="row wrap tle-pick-top"><div class="search-input grow">${icon("search")}<input class="input" type="search" placeholder="Search effects" data-q aria-label="Search effects" autocomplete="off" spellcheck="false"></div>
        <label class="check small" data-tip="Hide effects marked 🔒: they use their own built-in colors instead of yours"><input type="checkbox" data-hide ${hide ? "checked" : ""}> Hide 🔒 fixed-color effects</label></div>
      <div class="tle-pick-cols">
        <div class="tle-pick-groups" role="group" aria-label="Groups" data-cats></div>
        <div class="tle-pick-list" role="listbox" aria-label="Effect" data-list></div>
      </div>
    </div>
    <div class="dialog-foot"><span class="small dim grow" data-cur></span><button class="btn btn-primary" type="button" data-close>Done</button></div>`;
  document.body.append(d);
  const list = d.querySelector("[data-list]");
  const io = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); drawPicture(e.target, createEngine, +e.target.dataset.pic, cur); }
  }, { root: list, rootMargin: "120px" });
  const inCat = (c, favs) => all.filter(([i]) => c === "all" || (c === "fav" ? favs.has(i) : catOf(i) === c));
  const render = () => {
    const favs = favorites(forgeFav);
    d.querySelector("[data-cats]").innerHTML = CATS.map(([c, n]) => {
      const k = c === "looks" ? savedLooks().length : inCat(c, favs).length;
      return k || c === "fav" || c === "looks" ? `<button type="button" class="tle-pick-g" data-cat="${c}" aria-pressed="${c === cat && !q}">${esc(n)}<span class="n">${k}</span></button>` : "";
    }).join("");
    d.querySelector("[data-cur]").textContent = scene ? "A scene: pick an effect to replace it" : `Now: ${FX[cur.fx ?? 0] || ""}`;
    io.disconnect();
    if (cat === "looks" && !q) {
      const looks = savedLooks();
      list.setAttribute("aria-label", "Saved looks");
      list.innerHTML = (onSaveLook ? `<button type="button" class="tle-pick-row tle-pick-save" data-save>${icon("plus")}<span>Save this cue's look</span></button>` : "")
        + (looks.length ? looks.map(l => `<div class="tle-pick-row" role="option" aria-selected="false" tabindex="0" data-look="${esc(l.id)}" aria-label="${esc(l.name)}">
            <span class="tle-pick-sw" style="background:${lookSwatch(l.state, paletteEngine)}"></span><span class="nm truncate">${esc(l.name)}</span>
            <button type="button" class="icon-btn icon-btn-sm btn-ghost" data-unlook="${esc(l.id)}" aria-label="Forget ${esc(l.name)}" data-tip="Forget">${icon("x", { size: 12 })}</button></div>`).join("")
          : `<p class="small dim tle-pick-none">No saved looks yet. Make a look you like, then <b>Save this cue's look</b>: it's kept in this browser for every show.</p>`);
      return;
    }
    list.setAttribute("aria-label", "Effect");
    let shown = q ? all.filter(([, n]) => n.toLowerCase().includes(q)) : inCat(cat === "looks" ? "all" : cat, favs);
    if (hide) shown = shown.filter(([i]) => !fixed(i) || i === cur.fx);
    list.innerHTML = shown.length ? shown.map(([i, n]) => `<div class="tle-pick-row" role="option" tabindex="0" data-fx="${i}" aria-selected="${!scene && i === (cur.fx ?? 0)}" aria-label="${esc(n)}">
        <button type="button" class="tle-pick-star" data-star="${i}" aria-pressed="${favs.has(i)}" aria-label="Favorite ${esc(n)}">${icon(favs.has(i) ? "star-filled" : "star", { size: 12 })}</button>
        <canvas width="${LEDS}" height="${ROWS}" data-pic="${i}" aria-hidden="true"></canvas>
        <span class="nm truncate">${esc(n)}</span>
        ${fixed(i) ? `<span class="tle-pick-tag" data-tip="${esc(M.MODE_TIP.fixed)}">🔒</span><span class="tle-pick-fixed" style="background:${M.fixedCss(n)}" aria-hidden="true"></span>` : ""}</div>`).join("")
      : `<p class="small dim tle-pick-none">${cat === "fav" && !q ? "No favorites yet: star the effects you use most (the Forge's favorites show here too)." : "No effect by that name."}</p>`;
    list.querySelectorAll("canvas[data-pic]").forEach(cv => io.observe(cv));
    reveal(list, list.querySelector('[aria-selected="true"]'));
  };
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => { io.disconnect(); d.remove(); onClose?.(); });
  d.querySelector("[data-q]").oninput = e => { q = e.target.value.trim().toLowerCase(); render(); };
  d.querySelector("[data-hide]").onchange = e => { hide = e.target.checked; lsSet(HIDE_KEY, hide); render(); };
  d.querySelector("[data-cats]").onclick = e => { const b = e.target.closest("[data-cat]"); if (!b) return; cat = b.dataset.cat; lsSet(CAT_KEY, cat); q = ""; d.querySelector("[data-q]").value = ""; render(); };
  const choose = e => {
    const star = e.target.closest("[data-star]");
    if (star) { const i = +star.dataset.star; setFavorite(i, !favorites(forgeFav).has(i)); render(); return; }
    const un = e.target.closest("[data-unlook]");
    if (un) { removeLook(un.dataset.unlook); render(); return; }
    if (e.target.closest("[data-save]")) { onSaveLook?.(() => render()); return; }
    const lk = e.target.closest("[data-look]");
    if (lk) { const l = savedLooks().find(x => x.id === lk.dataset.look); if (l) onLook?.(l); return; }
    const b = e.target.closest("[data-fx]");
    if (b) { const fx = +b.dataset.fx; cur = { ...cur, fx }; scene = false; onFx?.(fx); render(); }
  };
  list.onclick = choose;
  list.addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches(".tle-pick-row")) { e.preventDefault(); choose(e); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...list.querySelectorAll(".tle-pick-row")], i = rows.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault(); rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  });
  render();
  openDialog(d);
  if (!matchMedia("(pointer: coarse)").matches) d.querySelector("[data-q]").focus();
  forgeStore(controllerIds).then(f => { forgeFav = f.favFx; if (d.isConnected) render(); });
  return {
    /** the cue's look changed (its colors / palette): redraw the pictures */
    setSeg(s, isScene = scene) { cur = s || {}; scene = isScene; if (d.isConnected) render(); },
    close() { d.close(); },
  };
}

// ---------- color sets
const PALS_GROUP = "WLED palettes", MINE = "★ My sets";
let colorSetsSetting;   // settings.colorSets (which holidays and teams), loaded once
const colorSetChoice = () => colorSetsSetting === undefined
  ? api.settings.get().then(s => (colorSetsSetting = s?.colorSets ?? null)).catch(() => null)
  : Promise.resolve(colorSetsSetting);
export function colorSetDialog({ PAL, paletteEngine, controllerIds = [], title = "Color sets", group = null, value = null, onSet, onPalette, onClose }) {
  let groups = [["Everyday", { ...EVERYDAY }]], mine = {};
  let sel = group || lsGet(SETGROUP_KEY, "Everyday");
  const d = h("dialog", { class: "dialog wide tle-pickdlg", "aria-labelledby": "csd-t" });
  d.innerHTML = `
    <div class="dialog-head"><h2 id="csd-t">${esc(title)}</h2><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body tle-pick">
      <p class="small dim">A set fills the effect's colors (an effect that draws from a palette gets one made of them). Which holidays and teams: <a href="settings.html#colorsets">Settings → Color sets</a>.</p>
      <div class="tle-pick-cols">
        <div class="tle-pick-groups" role="group" aria-label="Groups" data-groups></div>
        <div class="tle-pick-list" role="listbox" aria-label="Color sets" data-sets></div>
      </div>
    </div>
    <div class="dialog-foot"><span class="grow"></span><button class="btn btn-primary" type="button" data-close>Done</button></div>`;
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
      box.innerHTML = sets.length ? sets.map(([n, cs]) => `<div class="tle-pick-row" role="option" tabindex="0" data-set="${esc(n)}" aria-selected="${value?.cset === n}" aria-label="${esc(n)}">${colorStrip(cs)}<span class="nm truncate">${esc(n)}</span></div>`).join("")
        : `<p class="small dim tle-pick-none">${sel === MINE ? "Your own sets from the Forge (★ a set there) show here." : "No sets."}</p>`;
    }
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
    if (colors) { value = { cset: s.dataset.set }; onSet?.({ name: s.dataset.set, colors: colors.slice(0, 12) }); render(); }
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

/** every color set there is (for the auto-builder): [[group, { name: colors }]] */
export async function allColorSets(controllerIds = []) {
  const [cs, f] = await Promise.all([colorSetChoice(), forgeStore(controllerIds)]);
  return [["Everyday", { ...EVERYDAY }], ...studioGroups(cs, new Date()), ...(Object.keys(f.mySets).length ? [[MINE, f.mySets]] : [])];
}

/** a CSS gradient of a WLED palette */
export function paletteCss(pal, paletteEngine) {
  try { return `linear-gradient(90deg, ${paletteEngine.paletteColors(pal, 8).map(hex).join(", ")})`; } catch { return "var(--panel-2)"; }
}

/** a CSS background for a look (its palette or colors) */
export function lookSwatch(state, paletteEngine) {
  const segs = state?.seg || [];
  if (segs.length > 1) return `linear-gradient(90deg, ${segs.slice(0, 6).map(x => hex(x.col?.[0])).join(", ")})`;
  const s = segs[0] || {};
  if (s.pal && paletteEngine) return paletteCss(s.pal, paletteEngine);
  const cols = (s.col || []).map(hex).filter(x => x !== "#000000");
  return cols.length > 1 ? `linear-gradient(90deg, ${cols.join(", ")})` : cols[0] || "#444";
}
