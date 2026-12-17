// The timeline editor's effect picker: every WLED effect as a tile with a
// picture of how it moves (a strip of LEDs, time running down: rendered by
// WLED's own effect code with the cue's colors and palette), a search, your
// favorite effects, and looks you saved (an effect with its colors, palette
// and sliders, or a scene; kept in this browser). Plus a palette picker
// drawn as gradients.
//
//   const p = fxPicker(el, { createEngine, FX, PAL, paletteEngine, seg, onFx, onLook, onSaveLook });
//   p.setSeg(seg)   // the cue's look changed (colors / palette): redraw the pictures
import { icon, esc } from "./ui.js";

const LEDS = 30, ROWS = 22, FRAME_MS = 70;
const FAV_KEY = "glowsmith:fxFavorites", LOOKS_KEY = "glowsmith:looks", TAB_KEY = "glowsmith:fxTab";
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

// one small engine draws every picture, a few at a time between frames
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

// effects that can't show on a strip here: 2D-only ones (a matrix), and sound-reactive ones (they listen to a
// microphone on the controller; a show streams finished frames instead: use "Follow the music")
export function stripEffect(fxdata) {
  const flags = String(fxdata ?? "").split(";")[3] || "";
  return !/[vf]/.test(flags) && !(flags.includes("2") && !flags.includes("1"));
}

export function fxPicker(el, { createEngine, FX, FXDATA = [], PAL, paletteEngine, seg, scene = false, onFx, onLook, onSaveLook }) {
  let cur = seg || {}, tab = lsGet(TAB_KEY, "all"), q = "";
  const favs = new Set(lsGet(FAV_KEY, []));
  const list = FX.map((n, i) => [i, n]).filter(([i, n]) => n && n !== "RSVD" && n !== "-" && (stripEffect(FXDATA[i]) || i === (seg?.fx ?? 0))).sort((a, b) => a[0] === 0 ? -1 : b[0] === 0 ? 1 : a[1].localeCompare(b[1]));
  const keyOf = fx => `${fx}|${JSON.stringify(cur.col || [])}|${cur.pal ?? 0}`;
  el.innerHTML = `
    <div class="tle-fxp-top">
      <input class="input input-sm" type="search" placeholder="Search effects" data-q aria-label="Search effects">
      <div class="segmented tle-fxp-tabs" role="group" aria-label="Show">
        <button type="button" data-tab="all">All</button><button type="button" data-tab="fav">${icon("star", { size: 12 })}Favorites</button><button type="button" data-tab="looks">Saved looks</button></div>
    </div>
    <div class="tle-fxgrid" role="listbox" aria-label="Effect" data-grid></div>`;
  const grid = el.querySelector("[data-grid]");
  const io = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) {
      const cv = e.target; io.unobserve(cv);
      const fx = +cv.dataset.pic, key = keyOf(fx), img = pictures.get(key);
      if (img) cv.getContext("2d").putImageData(img, 0, 0);
      else { queue.push({ canvas: cv, fx, key, seg: { col: cur.col, pal: cur.pal ?? 0, sx: 128, ix: 128 } }); pump(createEngine); }
    }
  }, { root: grid, rootMargin: "120px" });
  const render = () => {
    el.querySelectorAll("[data-tab]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.tab === tab)));
    io.disconnect();
    if (tab === "looks") {
      const looks = savedLooks().filter(l => !q || l.name.toLowerCase().includes(q));
      grid.setAttribute("aria-label", "Saved looks");
      grid.innerHTML = (onSaveLook ? `<button type="button" class="tle-fx tle-fx-save" data-save>${icon("plus")}<span>Save this cue's look</span></button>` : "")
        + (looks.length ? looks.map(l => `<div class="tle-fx-wrap"><button type="button" class="tle-fx" role="option" aria-selected="false" data-look="${esc(l.id)}">
            <span class="tle-fx-sw" style="background:${lookSwatch(l.state, paletteEngine)}"></span><span class="tle-fx-name truncate">${esc(l.name)}</span></button>
            <button type="button" class="tle-fx-star" data-unlook="${esc(l.id)}" aria-label="Forget ${esc(l.name)}" data-tip="Forget">${icon("x", { size: 12 })}</button></div>`).join("")
          : `<p class="small dim tle-fx-none">No saved looks yet. Make a look you like, then <b>Save this cue's look</b>: it's kept in this browser for every show.</p>`);
      return;
    }
    grid.setAttribute("aria-label", "Effect");
    const shown = list.filter(([i, n]) => (tab !== "fav" || favs.has(i)) && (!q || n.toLowerCase().includes(q)));
    grid.innerHTML = shown.length ? shown.map(([i, n]) => `<div class="tle-fx-wrap"><button type="button" class="tle-fx" role="option" data-fx="${i}" aria-selected="${!scene && i === (cur.fx ?? 0)}" aria-label="${esc(n)}">
        <canvas width="${LEDS}" height="${ROWS}" data-pic="${i}" aria-hidden="true"></canvas><span class="tle-fx-name truncate">${esc(n)}</span></button>
        <button type="button" class="tle-fx-star" data-star="${i}" aria-pressed="${favs.has(i)}" aria-label="Favorite ${esc(n)}">${icon(favs.has(i) ? "star-filled" : "star", { size: 12 })}</button></div>`).join("")
      : `<p class="small dim tle-fx-none">${tab === "fav" && !favs.size ? "No favorites yet: star the effects you use most." : "No effect by that name."}</p>`;
    grid.querySelectorAll("canvas[data-pic]").forEach(cv => io.observe(cv));
    reveal(grid, grid.querySelector('[aria-selected="true"]'));
  };
  el.querySelector("[data-q]").oninput = e => { q = e.target.value.trim().toLowerCase(); render(); };
  el.querySelector(".tle-fxp-tabs").onclick = e => { const b = e.target.closest("[data-tab]"); if (!b) return; tab = b.dataset.tab; lsSet(TAB_KEY, tab); render(); };
  grid.onclick = e => {
    const star = e.target.closest("[data-star]");
    if (star) { const i = +star.dataset.star; favs.has(i) ? favs.delete(i) : favs.add(i); lsSet(FAV_KEY, [...favs]); render(); return; }
    const un = e.target.closest("[data-unlook]");
    if (un) { removeLook(un.dataset.unlook); render(); return; }
    if (e.target.closest("[data-save]")) { onSaveLook?.(() => render()); return; }
    const lk = e.target.closest("[data-look]");
    if (lk) { const l = savedLooks().find(x => x.id === lk.dataset.look); if (l) onLook?.(l); return; }
    const b = e.target.closest("[data-fx]");
    if (b) onFx?.(+b.dataset.fx);
  };
  grid.addEventListener("keydown", e => {
    if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
    const items = [...grid.querySelectorAll(".tle-fx")], i = items.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const cols = Math.max(1, Math.round(grid.clientWidth / (items[0].closest(".tle-fx-wrap")?.offsetWidth || 90)));
    const d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols }[e.key];
    items[Math.max(0, Math.min(items.length - 1, i + d))]?.focus();
  });
  render();
  return {
    setSeg(s, isScene = scene) { cur = s || {}; scene = isScene; render(); },
    destroy() { io.disconnect(); },
  };
}

/** a CSS background for a look (its palette or colors) */
export function lookSwatch(state, paletteEngine) {
  const segs = state?.seg || [];
  const hex = c => "#" + (Array.isArray(c) ? c : [0, 0, 0]).slice(0, 3).map(v => (v | 0).toString(16).padStart(2, "0")).join("");
  if (segs.length > 1) return `linear-gradient(90deg, ${segs.slice(0, 6).map(x => hex(x.col?.[0])).join(", ")})`;
  const s = segs[0] || {};
  if (s.pal && paletteEngine) { try { return `linear-gradient(90deg, ${paletteEngine.paletteColors(s.pal, 6).map(hex).join(", ")})`; } catch {} }
  const cols = (s.col || []).map(hex).filter(x => x !== "#000000");
  return cols.length > 1 ? `linear-gradient(90deg, ${cols.join(", ")})` : cols[0] || "#444";
}

/** palettes as gradient buttons */
export function palettePicker(el, { PAL, paletteEngine, value, onPick }) {
  const hex = c => "#" + c.slice(0, 3).map(v => (v | 0).toString(16).padStart(2, "0")).join("");
  el.innerHTML = `<div class="tle-pals" role="listbox" aria-label="Palette">${PAL.map((n, i) => {
    let bg = "var(--panel-2)";
    try { bg = `linear-gradient(90deg, ${paletteEngine.paletteColors(i, 8).map(hex).join(", ")})`; } catch {}
    return `<button type="button" class="tle-pal" role="option" data-pal="${i}" aria-selected="${i === (value ?? 0)}" aria-label="${esc(n)}" data-tip="${esc(n)}"><i style="background:${bg}"></i><span class="truncate">${esc(n.replace(/^\* /, ""))}</span></button>`;
  }).join("")}</div>`;
  el.onclick = e => { const b = e.target.closest("[data-pal]"); if (b) onPick(+b.dataset.pal); };
  reveal(el.querySelector(".tle-pals"), el.querySelector('[aria-selected="true"]'));
}
