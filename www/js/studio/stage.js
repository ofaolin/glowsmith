// Studio stage — the center of the studio: the draft build drawn on the
// layout(s) of this controller, where bulbs can be selected and painted.
// ES module on top of the classic studio scripts (see docs/STUDIO-V3.md):
// it reads the build through window.studioBuild and calls the documented
// studio globals (paintLeds, addLayer, addToTarget, removeLedsFromTarget,
// selectLayers, ownerAt, resolveTarget, focusLayer, openFx…) by name, each
// guarded so the stage still works while a piece is missing.
//
// Exposes window.studioStage:
//   ready, selection() → LED indexes, setSelection(leds), clearSelection(),
//   onSelection(fn) → unsub, setTool("select"|"paint"|"erase"|"pan"), tool,
//   brush ("rrggbb"), pick({ title, onDone(ranges|null) }), flash(ranges),
//   view ("draft"|"live"|"split"), setView(v), fit()
//
// Every layout that has runs on this controller is drawn together, placed as
// on the dashboard's Layout view ("main") when it has them, otherwise side by
// side; only this controller's runs, no photos. Without a layout (or in
// direct mode, ?host=) the stage is a big strip of LED boxes that wraps into
// rows, with the same tools.
import { LayoutView } from "../layout/view.js";
import { normalizeLayout, hitBulb, bulbsInPolygon, bulbsInRect, frameOffset } from "../layout/model.js";
import { composeView, placeNew, itemCorners, localBounds } from "../layout/compose.js";
import { icon as layoutIcon } from "../layout/icons.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const QS = new URLSearchParams(location.search);
const DIRECT = QS.has("host");
const fn = name => (typeof globalThis[name] === "function" ? globalThis[name] : null);
const SB = () => window.studioBuild || null;
// classic-script globals declared with let/const aren't window properties, but modules see them by name
const gLights = () => { try { return typeof LIGHTS !== "undefined" ? LIGHTS : null; } catch { return null; } };   // eslint-disable-line no-undef
const gCount = () => { const s = SB(); if (s?.count) return s.count; try { return typeof COUNT !== "undefined" ? COUNT : 0; } catch { return 0; } };   // eslint-disable-line no-undef
const gFocusId = () => { const s = SB(); if (s && "focusId" in s) return s.focusId; try { return typeof focusId !== "undefined" ? focusId : null; } catch { return null; } };   // eslint-disable-line no-undef
const gAnimating = () => !!SB()?.animating;
const gAnimateFlag = () => { try { return typeof animate !== "undefined" ? !!animate : false; } catch { return false; } };   // eslint-disable-line no-undef
const gStore = () => { try { return typeof store !== "undefined" ? store : null; } catch { return null; } };   // eslint-disable-line no-undef

/* ------------------------------------------------------------------ icons */
// 16×16 pixel icons ("#" full, "+" 40 %), same look as the layout designer's
const BITS = {
  brush: `
................
............##..
...........#++#.
..........#++#..
.........#++#...
........#++#....
.......#++#.....
......####......
.....#++#.......
....#+++#.......
...#+++#........
..#+++#.........
..#++#..........
.###............
................
................`,
  eraser: `
................
................
.........###....
........#+++#...
.......#+++++#..
......#+++++#...
.....#+++++#....
....####++#.....
...#...###......
..#....#........
..#...#.........
...###..........
................
.###########....
................
................`,
  box: `
................
................
..##.##.##.##...
..#.........#...
................
..#.........#...
..#.........#...
................
..#.........#...
..#.........#...
................
..#.........#...
..##.##.##.##...
................
................
................`,
  play: `
................
................
....#...........
....##..........
....#+#.........
....#++#........
....#+++#.......
....#++++#......
....#+++#.......
....#++#........
....#+#.........
....##..........
....#...........
................
................
................`,
};
const rectsCache = new Map();
function pxIcon(name, size = 16) {
  if (!BITS[name]) return layoutIcon(name, { size });
  let body = rectsCache.get(name);
  if (!body) {
    let full = "", half = "";
    BITS[name].trim().split(/\s+/).forEach((row, y) => {
      for (let x = 0; x < row.length;) {
        const c = row[x]; if (c === ".") { x++; continue; }
        let w = 1; while (row[x + w] === c) w++;
        const d = `M${x} ${y}h${w}v1h-${w}z`;
        if (c === "#") full += d; else half += d;
        x += w;
      }
    });
    body = `<path d="${full}"/>` + (half ? `<path d="${half}" opacity=".4"/>` : "");
    rectsCache.set(name, body);
  }
  return `<svg class="icon" aria-hidden="true" focusable="false" width="${size}" height="${size}" viewBox="0 0 16 16" fill="currentColor" shape-rendering="crispEdges">${body}</svg>`;
}

/* ------------------------------------------------------------------ helpers */
function mergeRanges(r) {
  const a = r.filter(x => x[1] > x[0]).map(x => [x[0], x[1]]).sort((p, q) => p[0] - q[0]), out = [];
  for (const x of a) { const l = out[out.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push(x); }
  return out;
}
function ledsToRanges(leds) {
  const s = [...new Set(leds)].sort((a, b) => a - b), out = [];
  for (const v of s) { const l = out[out.length - 1]; if (l && v === l[1]) l[1]++; else out.push([v, v + 1]); }
  return out;
}
const rangeText = rs => rs.map(([a, b]) => (b - a === 1 ? `${a}` : `${a}–${b - 1}`)).join(", ");
function rangesSummary(rs, max = 4) {
  const t = rs.slice(0, max).map(([a, b]) => (b - a === 1 ? `${a}` : `${a}–${b - 1}`)).join(", ");
  return rs.length > max ? t + `, … (${rs.length} stretches)` : t;
}
const normHex = h => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h || "").trim()); return m ? m[1].toLowerCase() : null; };
const LS = k => "wledStudio:stage:" + k + ":" + (CID || "direct");
const lsGet = (k, d = null) => { try { return localStorage.getItem(LS(k)) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(LS(k), v); } catch {} };

/* ------------------------------------------------------------------ state */
const CID = DIRECT ? null : QS.get("c");
const st = {
  mode: "strip",                 // "layout" (drawn shape) | "strip" (LED boxes)
  prefStrip: lsGet("strip") === "1",
  view: ["draft", "live", "split"].includes(lsGet("view")) ? lsGet("view") : "draft",
  tool: "select",
  selShape: lsGet("selShape") === "lasso" ? "lasso" : "box",
  sel: new Set(),
  brush: normHex(lsGet("brush")) || "ff0000",
  layouts: [], items: [], composed: null, hasLayouts: false, ctlColor: null,
  loading: false,                // waiting for the first layouts answer (nothing drawn yet: no grid that flips to the drawing)
  pick: null, flash: null, gesture: null, hoverLed: -1,
  userView: false,               // the user panned / zoomed: keep their view on resize (Fit resets it)
  focusMask: null, focusKey: "",
};
const selListeners = new Set();

let root, toolsEl, canvasEl, selbarEl, panesEl, draftPane, livePane, stripWrap, stripCv, bannerEl, tipEl, hintEl;
let view = null, liveView = null, syncing = false;

/* ------------------------------------------------------------------ mount */
function ensureDom() {
  root = $("#stage");
  if (!root) return false;
  toolsEl = $("#stage-tools") || root.appendChild(Object.assign(document.createElement("div"), { id: "stage-tools" }));
  canvasEl = $("#stage-canvas") || root.appendChild(Object.assign(document.createElement("div"), { id: "stage-canvas" }));
  selbarEl = $("#stage-selbar") || root.appendChild(Object.assign(document.createElement("div"), { id: "stage-selbar" }));
  root.classList.add("stg");
  toolsEl.classList.add("stg-tools"); toolsEl.setAttribute("role", "toolbar"); toolsEl.setAttribute("aria-label", "Stage tools");
  canvasEl.classList.add("stg-canvas");
  selbarEl.classList.add("stg-selbar"); selbarEl.hidden = true;
  canvasEl.innerHTML = `
    <div class="stg-panes" data-view="${st.view}">
      <div class="stg-pane" data-pane="draft"><span class="stg-cap">Draft</span></div>
      <div class="stg-pane" data-pane="live"><span class="stg-cap">On the lights now</span></div>
    </div>
    <div class="stg-strip" hidden><canvas></canvas></div>
    <div class="stg-banner" hidden role="status"></div>
    <div class="stg-hint" hidden></div>
    <div class="stg-tip" hidden></div>`;
  panesEl = $(".stg-panes", canvasEl); draftPane = $('[data-pane="draft"]', canvasEl); livePane = $('[data-pane="live"]', canvasEl);
  stripWrap = $(".stg-strip", canvasEl); stripCv = $("canvas", stripWrap);
  bannerEl = $(".stg-banner", canvasEl); tipEl = $(".stg-tip", canvasEl); hintEl = $(".stg-hint", canvasEl);
  canvasEl.tabIndex = -1;
  return true;
}

function renderTools() {
  const t = st.tool, layoutMode = st.mode === "layout" || st.loading;   // loading: the drawing's tools, so the bar doesn't change when it arrives
  const quick = quickColors();
  toolsEl.innerHTML = `
    <div class="segmented stg-toolset" role="group" aria-label="Tool">
      ${toolBtn("select", st.selShape === "lasso" ? layoutIcon("lasso") : pxIcon("box"), "Select", "Select bulbs (V). Drag to select several; Shift adds, Alt removes; double-click a bulb to pick its layer")}
      ${toolBtn("paint", pxIcon("brush"), "Paint", "Paint bulbs with the brush color (B). Click or drag across bulbs")}
      ${toolBtn("erase", pxIcon("eraser"), "Erase", "Erase painted colors (E)")}
      ${layoutMode ? toolBtn("pan", layoutIcon("hand"), "Pan", "Move the drawing around (H). Scroll or pinch to zoom") : ""}
    </div>
    ${layoutMode && t === "select" ? `<button type="button" class="icon-btn icon-btn-sm stg-selshape" data-selshape title="${st.selShape === "lasso" ? "Selecting with a lasso: click for a box instead" : "Selecting with a box: click for a lasso instead"}" aria-label="Box or lasso selection">${st.selShape === "lasso" ? layoutIcon("lasso") : pxIcon("box")}</button>` : ""}
    <span class="stg-brush"${t === "paint" ? "" : " hidden"} title="Brush color: used by Paint, and by Paint in the selection bar">
      <label class="stg-swatch" style="--c:#${st.brush}"><input type="color" value="#${st.brush}" data-brush aria-label="Brush color"></label>
      <span class="stg-quick">${quick.map(c => `<button type="button" class="stg-qc${c === st.brush ? " on" : ""}" style="--c:#${c}" data-qc="${c}" title="#${c}" aria-label="Brush #${c}"></button>`).join("")}</span>
    </span>
    <span class="grow"></span>
    <div class="segmented stg-viewset" role="group" aria-label="Show">
      ${viewBtn("draft", "Draft", "Your draft build")}${viewBtn("live", "Live", "What the lights are showing now")}${viewBtn("split", "Both", "Draft and live side by side")}
    </div>
    ${st.hasLayouts || st.loading ? `<div class="segmented stg-shapeset" role="group" aria-label="Draw as">
      <button type="button" data-shape="layout" aria-pressed="${!st.prefStrip}" title="The lights on the shapes drawn in the layout editor">Shape</button>
      <button type="button" data-shape="strip" aria-pressed="${st.prefStrip}" title="Every LED as a box, in order">Strip</button></div>` : ""}
    <button type="button" class="stg-animbtn" data-animbtn aria-pressed="${!!gAnimateFlag()}" title="Animate: play the draft's effects here, using WLED's own effect code">${pxIcon("play")}<span class="stg-lbl">Animate</span></button>
    ${layoutMode ? `<button type="button" class="icon-btn icon-btn-sm" data-fit title="Fit the drawing (F)" aria-label="Fit">${layoutIcon("fit")}</button>` : ""}`;
}
const toolBtn = (id, ic, label, title) => `<button type="button" data-tool="${id}" aria-pressed="${st.tool === id}" title="${esc(title)}">${ic}<span class="stg-lbl">${label}</span></button>`;
const viewBtn = (id, label, title) => `<button type="button" data-view="${id}" aria-pressed="${st.view === id}" title="${esc(title)}">${label}</button>`;
function quickColors() {
  const favs = (gStore()?.favColors || []).map(normHex).filter(Boolean);
  const base = ["ff0000", "00ff20", "ffffff", "ffb060", "0060ff", "ff00a0", "ffd000", "8000ff"];
  return [...new Set([...favs, ...base])].slice(0, 8);
}

function wireTools() {
  toolsEl.addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.tool) return setTool(b.dataset.tool);
    if (b.hasAttribute("data-selshape")) { st.selShape = st.selShape === "box" ? "lasso" : "box"; lsSet("selShape", st.selShape); renderTools(); return; }
    if (b.dataset.view) return setView(b.dataset.view);
    if (b.dataset.shape) { st.prefStrip = b.dataset.shape === "strip"; lsSet("strip", st.prefStrip ? "1" : "0"); applyMode(); return; }
    if (b.dataset.qc) { setBrush(b.dataset.qc); return; }
    if (b.hasAttribute("data-animbtn")) { setAnimateFlag(!gAnimateFlag()); b.setAttribute("aria-pressed", String(!!gAnimateFlag())); return; }
    if (b.hasAttribute("data-fit")) fit();
  });
  toolsEl.addEventListener("input", e => { if (e.target.matches("[data-brush]")) setBrush(e.target.value, true); });
  toolsEl.addEventListener("change", e => {
    if (e.target.matches("[data-brush]")) setBrush(e.target.value);
    if (e.target.matches("[data-anim]")) setAnimateFlag(e.target.checked);
  });
  toolsEl.addEventListener("pointerenter", () => {     // favorites may have changed: refresh the quick colors
    const q = $(".stg-quick", toolsEl); if (!q) return;
    const html = quickColors().map(c => `<button type="button" class="stg-qc${c === st.brush ? " on" : ""}" style="--c:#${c}" data-qc="${c}" title="#${c}" aria-label="Brush #${c}"></button>`).join("");
    if (q.innerHTML !== html) q.innerHTML = html;
  });
}
function setAnimateFlag(v) {
  const box = $("#anim");
  if (box) { box.checked = v; box.dispatchEvent(new Event("change", { bubbles: true })); }
  else fn("setAnimate")?.(v);
  requestPaint(true);
}
function setBrush(h, quiet) {
  const c = normHex(h); if (!c) return;
  st.brush = c; lsSet("brush", c);
  if (quiet) { const sw = $(".stg-swatch", toolsEl); if (sw) sw.style.setProperty("--c", "#" + c); }
  else renderTools();
  renderSelbar();
}

/* ------------------------------------------------------------------ tools & views */
function setTool(t) {
  if (!["select", "paint", "erase", "pan"].includes(t)) return;
  if (t === "pan" && st.mode !== "layout") t = "select";
  if (st.pick && t !== "select" && t !== "pan") return;   // picking: only select / pan
  st.tool = t; cancelGesture(); renderTools(); updateCursor();
}
function setView(v) {
  if (!["draft", "live", "split"].includes(v)) return;
  st.view = v; lsSet("view", v);
  panesEl.dataset.view = v;
  renderTools();
  if (view) {
    view.setMode(v === "live" ? "live" : "preview");
    const f = SB()?.live?.();
    if (v === "live" && f) view.setFrame(CID || "", f, gCount());
  }
  if (v === "split") ensureLiveView(); else if (liveView) { liveView.destroy(); liveView = null; }
  onCanvasResize();          // the panes changed size
  requestPaint(true);
}
function updateCursor() {
  const c = st.tool === "pan" ? "grab" : st.tool === "select" ? "default" : "crosshair";
  if (view) view.canvas.style.cursor = c;
  if (stripCv) stripCv.style.cursor = st.tool === "select" ? "default" : "crosshair";
  // touch-action follows the tool (CSS): paint / erase drags paint, select lets the strip scroll.
  // Every path that changes st.tool (pick, end of pick, strip mode) ends here.
  if (stripWrap) stripWrap.dataset.tool = st.tool;
}
function fit() {
  st.userView = false;
  if (view) { view.fit(); if (liveView) { syncing = true; liveView.setView(view.getView()); syncing = false; } }
}
// a size change (split view, phone rotation, panels opening) refits unless the user moved the view
let lastBox = "";
function onCanvasResize() {
  const r = canvasEl.getBoundingClientRect(), key = Math.round(r.width) + "x" + Math.round(r.height) + st.view;
  if (key === lastBox) return;
  lastBox = key;
  if (st.mode === "layout" && view && !st.userView) {
    if (st.tiled && st.layouts.length > 1) {        // the best grid depends on the stage's shape
      const items = tiledItems(st.layouts), byId = new Map(st.layouts.map(L => [L.id, L]));
      if (JSON.stringify(items) !== JSON.stringify(st.items)) {
        st.items = items; st.composed = composeView(items, byId, { name: "Lights" });
        st.labels = items.map(it => { const L = byId.get(it.layoutId); return L ? { text: L.name, corners: itemCorners(it, localBounds(L, false)) } : null; }).filter(Boolean);
        view.setOptions({ itemLabels: st.labels }); view.setLayout(st.composed);
        if (liveView) { liveView.setOptions({ itemLabels: st.labels }); liveView.setLayout(st.composed); }
      }
    }
    requestAnimationFrame(() => requestAnimationFrame(fit));
  }
}

/* ------------------------------------------------------------------ layouts */
async function loadLayouts() {
  if (DIRECT || !CID) return [];
  const get = async u => { const r = await fetch(u, { headers: { Accept: "application/json" } }); if (!r.ok) throw Object.assign(new Error("HTTP " + r.status), { status: r.status }); return r.json(); };
  const list = ((await get("/api/layouts")).layouts || []).filter(l => (l.controllers || []).includes(CID));
  const full = (await Promise.all(list.map(l => get("/api/layouts/" + encodeURIComponent(l.id)).catch(() => null)))).filter(Boolean).map(normalizeLayout);
  // only this controller's runs, no photo: just the lights
  const mine = full.map(L => ({ ...L, background: null, sections: [], runs: L.runs.filter(r => r.controllerId === CID) })).filter(L => L.runs.length);
  let items = [];
  try {
    // the list, not /api/views/main: no saved view is normal and its 404 would show as a console error
    const v = ((await get("/api/views")).views || []).find(x => x.id === "main") || { items: [] };
    const ids = new Set(mine.map(L => L.id));
    items = (v.items || []).filter(it => ids.has(it.layoutId)).map(it => ({ ...it, showBackground: false }));
  } catch {}
  const byId = new Map(mine.map(L => [L.id, L]));
  st.tiled = !items.length;
  if (!items.length) items = tiledItems(mine);
  else for (const L of mine) if (!items.some(it => it.layoutId === L.id)) items.push({ ...placeNew(items, byId, L), showBackground: false });
  if (!st.ctlColor) {
    try { const c = ((await get("/api/controllers")).controllers || []).find(x => x.id === CID); st.ctlColor = c?.color || null; } catch {}
  }
  return { mine, items, byId };
}
// No saved Layout view: arrange the layouts in the grid (rows × columns) that
// shows them biggest in the stage's current shape, instead of one long row.
function tiledItems(mine, gap = 120) {
  if (!mine.length) return [];
  const r = canvasEl?.getBoundingClientRect(), aspect = r && r.width > 10 && r.height > 10 ? r.width / r.height : 16 / 9;
  const boxes = mine.map(L => localBounds(L, false));
  let best = null;
  for (let cols = 1; cols <= mine.length; cols++) {
    const rows = Math.ceil(mine.length / cols), colW = Array(cols).fill(0), rowH = Array(rows).fill(0);
    boxes.forEach((b, i) => { colW[i % cols] = Math.max(colW[i % cols], b.w); rowH[Math.floor(i / cols)] = Math.max(rowH[Math.floor(i / cols)], b.h); });
    const W = colW.reduce((a, b) => a + b, 0) + gap * (cols - 1), H = rowH.reduce((a, b) => a + b, 0) + gap * (rows - 1);
    const score = Math.min(aspect / W, 1 / H);           // relative scale it would get
    if (!best || score > best.score * 1.02) best = { score, cols, colW, rowH };
  }
  const { cols, colW, rowH } = best;
  return mine.map((L, i) => {
    const c = i % cols, rw = Math.floor(i / cols), b = boxes[i];
    const x0 = colW.slice(0, c).reduce((a, v) => a + v + gap, 0), y0 = rowH.slice(0, rw).reduce((a, v) => a + v + gap, 0);
    return { layoutId: L.id, x: x0 - b.x, y: y0 - b.y, scale: 1, rotation: 0, z: i, showBackground: false };
  });
}
let loadSeq = 0;
async function reload() {
  const seq = ++loadSeq;
  let res = null;
  try { res = await loadLayouts(); } catch (e) { console.warn("stage: layouts", e); }
  if (seq !== loadSeq) return;
  const had = st.hasLayouts;
  st.layouts = res?.mine || []; st.items = res?.items || []; st.hasLayouts = st.layouts.length > 0;
  if (st.hasLayouts) {
    st.composed = composeView(st.items, res.byId, { name: "Lights" });
    st.labels = st.layouts.length > 1 ? st.items.map(it => { const L = res.byId.get(it.layoutId); return L ? { text: L.name, corners: itemCorners(it, localBounds(L, false)) } : null; }).filter(Boolean) : null;
  } else { st.composed = null; st.labels = null; }
  const wasLoading = st.loading;
  if (CID) lsSet("hadLayouts", st.hasLayouts ? "1" : "0");
  st.loading = false; clearTimeout(st.loadingT);
  if (had !== st.hasLayouts || wasLoading) renderTools();
  applyMode(true);
}

function applyMode(layoutChanged) {
  if (st.loading) { panesEl.hidden = true; stripWrap.hidden = true; hintEl.hidden = true; return; }
  const mode = st.hasLayouts && !st.prefStrip ? "layout" : "strip";
  const switched = mode !== st.mode;
  st.mode = mode;
  root.dataset.mode = mode;
  panesEl.hidden = mode !== "layout";
  stripWrap.hidden = mode !== "strip";
  // the strip canvas can be several megapixels (600 LEDs at 3×): free it while the drawing is shown
  if (mode !== "strip" && stripCv.width) { stripCv.width = 0; stripCv.height = 0; }
  if (mode === "layout") {
    if (!view) makeView();
    view.setOptions({ itemLabels: st.labels, controllerColors: { [CID]: st.ctlColor || cssVar("--ctl") || cssVar("--accent") || "#6aa8ff" } });
    if (layoutChanged || switched) { const first = !view.layout; view.setLayout(st.composed); if (first || switched) view.fit(); }
    if (st.view === "split") { ensureLiveView(); liveView.setLayout(st.composed); liveView.setView(view.getView()); }
  } else {
    if (st.tool === "pan") st.tool = "select";
  }
  renderHint();
  if (switched) renderTools();
  updateCursor();
  refreshFocusMask(true);
  requestPaint(true);
}
function cssVar(n) { try { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); } catch { return ""; } }
// strip colors, read once per theme (drawStrip runs at 60 fps while animating; getComputedStyle each frame isn't free)
let stripTok = null;
function stripTheme() {
  return stripTok || (stripTok = { bg: cssVar("--canvas-bg") || "#0c0e13", off: cssVar("--led-off") || "#1a1f29", sel: cssVar("--canvas-select") || "#6aa8ff", lab: cssVar("--canvas-label-fg") || "#b4bac6" });
}

function renderHint() {
  const show = !st.loading && st.mode === "strip" && !st.hasLayouts;
  hintEl.hidden = !show;
  if (!show) return;
  hintEl.innerHTML = DIRECT || !CID
    ? `Tap or drag across the LEDs to select them, or paint them with the brush.`
    : `Tap or drag across the LEDs to select or paint them. <a href="layout.html">Draw your lights in the layout editor</a> to see and paint them on their real shape.`;
}

function makeView() {
  view = new LayoutView(draftPane, {
    panZoom: true, dragPan: false, showPaths: true, showBackground: false, padding: 22, bg: undefined, minBulbPx: 2.6,
    controllerColors: {}, onOverlay: drawOverlay, onGesture: () => { st.userView = true; cancelGesture(); },
    onViewChange: v => { if (liveView && !syncing) { syncing = true; liveView.setView(v.getView()); syncing = false; } },
  });
  view.canvas.setAttribute("aria-label", "Your lights. Select bulbs or paint them");
  view.canvas.tabIndex = 0;
  view.setMode(st.view === "live" ? "live" : "preview");
  const c = view.canvas;
  c.addEventListener("pointerdown", onDown);
  c.addEventListener("pointermove", onMove);
  c.addEventListener("pointerup", onUp);
  c.addEventListener("pointercancel", () => cancelGesture());
  c.addEventListener("pointerleave", () => hideTip());
  c.addEventListener("dblclick", onDbl);
  c.addEventListener("wheel", () => { st.userView = true; }, { passive: true });
}
function ensureLiveView() {
  if (liveView || st.mode !== "layout" || !st.composed) return;
  liveView = new LayoutView(livePane, {
    panZoom: true, dragPan: true, showPaths: true, showBackground: false, padding: 22, minBulbPx: 2.6,
    controllerColors: { [CID]: st.ctlColor || "#6aa8ff" }, itemLabels: st.labels,
    onGesture: () => { st.userView = true; },
    onViewChange: v => { if (view && !syncing) { syncing = true; view.setView(v.getView()); syncing = false; } },
  });
  liveView.canvas.setAttribute("aria-label", "What the lights are showing now");
  liveView.setMode("live");
  liveView.setLayout(st.composed);
  if (view) requestAnimationFrame(() => liveView?.setView(view.getView()));
  const f = SB()?.live?.(); if (f) liveView.setFrame(CID, f, gCount());
}

/* ------------------------------------------------------------------ frames */
let buf = null, raf = 0, lastT = 0, loopOn = false;
function draftColors() { try { return SB()?.colors?.() || []; } catch (e) { console.warn("stage colors", e); return []; } }
function paintDraft() {
  const n = gCount(); if (!n) return;
  if (st.mode === "layout" && view && st.view !== "live") {
    const cols = draftColors();
    if (!buf || buf.length !== n * 3) buf = new Uint8Array(n * 3);
    for (let p = 0; p < n; p++) { const c = cols[p]; buf[p * 3] = c ? c[0] : 0; buf[p * 3 + 1] = c ? c[1] : 0; buf[p * 3 + 2] = c ? c[2] : 0; }
    view.setFrame(CID || "", buf, n);
  }
  if (st.mode === "strip") drawStrip();
}
function onLiveFrame(f) {
  if (!f) return;
  const n = gCount();
  if (st.mode === "layout") {
    if (st.view === "live" && view) view.setFrame(CID || "", f, n);
    if (st.view === "split" && liveView) liveView.setFrame(CID || "", f, n);
  } else if (st.view !== "draft") requestPaint();
}
// rAF-batched repaint; keeps running ~60 fps while the draft animates
function requestPaint(force) {
  if (force) lastT = 0;
  if (raf) return;
  raf = requestAnimationFrame(tick);
}
function tick(ts) {
  raf = 0;
  if (document.hidden) return;
  const anim = gAnimating() && st.view !== "live";
  if (!anim || !lastT || ts - lastT >= 12) { lastT = ts || 1; paintDraft(); }
  if (anim) raf = requestAnimationFrame(tick);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) requestPaint(true); });

/* ------------------------------------------------------------------ selection */
function emitSel() {
  renderSelbar(); invalidate();
  const leds = selection();
  for (const f of selListeners) { try { f(leds); } catch (e) { console.warn(e); } }
}
function selection() { return [...st.sel].sort((a, b) => a - b); }
function clipLed(v) { const n = gCount(); return Number.isInteger(v) && v >= 0 && (!n || v < n); }
function setSelection(leds) { st.sel = new Set((leds || []).filter(clipLed)); emitSel(); }
function clearSelection() { if (!st.sel.size) return; st.sel.clear(); emitSel(); }
function applySel(leds, op, base = st.sel) {
  const next = op === "set" ? new Set() : new Set(base);
  for (const v of leds) {
    if (!clipLed(v)) continue;
    if (op === "remove") next.delete(v);
    else if (op === "toggle") { if (next.has(v)) next.delete(v); else next.add(v); }
    else next.add(v);
  }
  st.sel = next; emitSel();
}
function invalidate() { view?.invalidate(); if (st.mode === "strip") requestPaint(); }

// LEDs of the focused layer (a mask), shown as a faint outline: what the layer covers
function refreshFocusMask(force) {
  const n = gCount(), id = gFocusId();
  let layer = null;
  try { layer = id != null ? (fn("layerById")?.(id) || fn("focusLayer")?.() || null) : null; } catch {}
  let ranges = null;
  if (layer && fn("resolveTarget")) { try { ranges = fn("resolveTarget")(layer, gLights(), n); } catch {} }
  const key = id + "|" + n + "|" + JSON.stringify(ranges);
  if (!force && key === st.focusKey) return;
  st.focusKey = key;
  if (!ranges || !n) { st.focusMask = null; invalidate(); return; }
  const m = new Uint8Array(n);
  for (const [a, b] of ranges) for (let p = Math.max(0, a); p < Math.min(n, b); p++) m[p] = 1;
  st.focusMask = m;
  invalidate();
}

/* ------------------------------------------------------------------ layout pointer tools */
const TOUCH_TOL = 16, MOUSE_TOL = 9;
function hitLedAt(e) {
  const g = view?.geom; if (!g || !g.n) return -1;
  const [x, y] = view.toWorld(e.clientX, e.clientY);
  const i = hitBulb(g, x, y, (e.pointerType === "touch" ? TOUCH_TOL : MOUSE_TOL) / view.scale);
  return i >= 0 ? g.led[i] : -1;
}
function selOp(e, touch) { return e.altKey ? "remove" : e.shiftKey || e.metaKey || e.ctrlKey ? "add" : touch ? "toggle" : "set"; }
function onDown(e) {
  if (e.button !== 0 || !view) return;
  if (view.panning) return;
  hideTip();
  if (st.tool === "pan") { st.userView = true; view.startPan(e); return; }
  view.canvas.focus({ preventScroll: true });
  const touch = e.pointerType === "touch";
  const w = view.toWorld(e.clientX, e.clientY);
  try { view.canvas.setPointerCapture(e.pointerId); } catch {}
  if (st.tool === "select") {
    st.gesture = { kind: "select", id: e.pointerId, sx: e.clientX, sy: e.clientY, pts: [w], hit: hitLedAt(e), base: new Set(st.sel), op: selOp(e, touch), moved: false, touch };
  } else {
    st.gesture = { kind: "paint", id: e.pointerId, last: w, touch };
    paintAlong(w, w, e);
  }
}
function onMove(e) {
  const g = st.gesture;
  if (!g) { if (e.pointerType !== "touch" && !e.buttons) hover(e); return; }
  if (e.pointerId !== g.id) return;
  const w = view.toWorld(e.clientX, e.clientY);
  if (g.kind === "select") {
    if (!g.moved && Math.hypot(e.clientX - g.sx, e.clientY - g.sy) > 5) g.moved = true;
    if (g.moved) {
      const last = g.pts[g.pts.length - 1];
      if (st.selShape === "box") g.pts = [g.pts[0], w];
      else if (Math.hypot(w[0] - last[0], w[1] - last[1]) * view.scale > 3) g.pts.push(w);
      view.invalidate();
    }
  } else { paintAlong(g.last, w, e); g.last = w; }
}
function onUp(e) {
  const g = st.gesture;
  if (!g || e.pointerId !== g.id) return;
  st.gesture = null;
  if (g.kind === "select") {
    if (!g.moved) {
      if (g.hit >= 0) {
        if (g.op === "set" && st.sel.size === 1 && st.sel.has(g.hit)) clearSelection();   // click the only selected bulb again: deselect
        else applySel([g.hit], g.op === "add" ? "toggle" : g.op);
      } else if (g.op === "set") clearSelection();
    } else {
      const geom = view.geom;
      let idx = [];
      if (st.selShape === "box" && g.pts.length >= 2) idx = bulbsInRect(geom, g.pts[0][0], g.pts[0][1], g.pts[1][0], g.pts[1][1]);
      else if (g.pts.length >= 3) idx = bulbsInPolygon(geom, g.pts);
      const leds = idx.map(i => geom.led[i]);
      applySel(leds, g.op === "toggle" ? "add" : g.op, g.base);
    }
  } else flushPaint();
  view.invalidate();
}
function onDbl(e) {
  if (st.tool !== "select" || st.pick) return;
  const led = hitLedAt(e); if (led < 0) return;
  pickLayerAt(led);
}
function pickLayerAt(led) {
  const id = fn("ownerAt")?.(led);
  if (id == null) { status(`LED ${led} isn't in any layer yet`); return; }
  fn("selectLayers")?.([id], id);
}
function cancelGesture() {
  if (st.gesture?.kind === "paint") flushPaint();
  st.gesture = null; view?.invalidate();
}

// painting: every bulb the pointer passes over, including between move events
const pendingPaint = new Set();
let paintRaf = 0;
function paintAlong(a, b, e) {
  const g = view.geom; if (!g?.n) return;
  const tolW = (e.pointerType === "touch" ? TOUCH_TOL : MOUSE_TOL) / view.scale;
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]), steps = Math.max(1, Math.ceil(d / Math.max(tolW * 0.7, 1e-6)));
  for (let k = 0; k <= steps; k++) {
    const t = k / steps, i = hitBulb(g, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, tolW);
    if (i >= 0 && clipLed(g.led[i])) pendingPaint.add(g.led[i]);
  }
  if (!paintRaf) paintRaf = requestAnimationFrame(flushPaint);
}
function flushPaint() {
  if (paintRaf) { cancelAnimationFrame(paintRaf); paintRaf = 0; }
  if (!pendingPaint.size) return;
  const leds = [...pendingPaint]; pendingPaint.clear();
  const pl = fn("paintLeds");
  if (!pl) { status("Painting isn't available yet", true); return; }
  try { pl(leds, st.tool === "erase" ? null : st.brush); } catch (err) { console.warn("paintLeds", err); }
}

/* ------------------------------------------------------------------ hover tip */
let hoverRaf = 0, hoverEv = null;
function hover(e) {
  hoverEv = e;
  if (hoverRaf) return;
  hoverRaf = requestAnimationFrame(() => {
    hoverRaf = 0;
    const ev = hoverEv; if (!ev) return;
    const led = st.mode === "layout" ? hitLedAt(ev) : stripLedAt(ev);
    if (led === st.hoverLed && !tipEl.hidden) { placeTip(ev); return; }
    st.hoverLed = led;
    if (led < 0) { hideTip(); return; }
    let name = "";
    try {
      const id = fn("ownerAt")?.(led), lay = id != null ? fn("layerById")?.(id) : null;
      if (lay) { const Ls = SB()?.layers || SB()?.getLayers?.() || []; const i = Ls.findIndex(x => x.id === id); name = fn("layerName") ? fn("layerName")(lay, i) : lay.n || ""; }
    } catch {}
    tipEl.innerHTML = `LED <b>${led}</b>${name ? ` · ${esc(name)}` : ""}`;
    tipEl.hidden = false; placeTip(ev);
  });
}
function placeTip(e) {
  const r = canvasEl.getBoundingClientRect();
  const x = Math.min(r.width - tipEl.offsetWidth - 6, e.clientX - r.left + 14), y = Math.max(4, e.clientY - r.top - 30);
  tipEl.style.transform = `translate(${Math.max(4, x)}px, ${y}px)`;
}
function hideTip() { st.hoverLed = -1; if (tipEl) tipEl.hidden = true; }

/* ------------------------------------------------------------------ overlay (layout mode) */
function drawOverlay(ctx, v) {
  const g = v.geom; if (!g || !g.n) return;
  const sel = st.sel, mask = st.focusMask, fl = st.flash && st.flash.until > performance.now() ? st.flash : null;
  const theme = v.theme, s = v.scale;
  // focused layer: a faint ring around each of its bulbs
  if (mask) {
    ctx.beginPath();
    for (let i = 0; i < g.n; i++) {
      const led = g.led[i]; if (!mask[led] || sel.has(led)) continue;
      const [x, y] = v.toScreen(g.x[i], g.y[i]), r = Math.max(2.4, g.size[i] * s * 0.5) + 2.5;
      if (x < -r || y < -r || x > v.w + r || y > v.h + r) continue;
      ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 6.2832);
    }
    ctx.strokeStyle = theme.select; ctx.globalAlpha = 0.38; ctx.lineWidth = 1; ctx.stroke(); ctx.globalAlpha = 1;
  }
  if (sel.size) {
    ctx.beginPath();
    for (let i = 0; i < g.n; i++) {
      if (!sel.has(g.led[i])) continue;
      const [x, y] = v.toScreen(g.x[i], g.y[i]), r = Math.max(2.4, g.size[i] * s * 0.5) + 3;
      if (x < -r || y < -r || x > v.w + r || y > v.h + r) continue;
      ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 6.2832);
    }
    ctx.strokeStyle = "#000"; ctx.globalAlpha = 0.55; ctx.lineWidth = 4; ctx.stroke();
    ctx.globalAlpha = 1; ctx.strokeStyle = theme.select; ctx.lineWidth = 2; ctx.stroke();
  }
  if (fl) {
    const k = 0.5 + 0.5 * Math.sin((performance.now() - fl.t0) / 110);
    ctx.beginPath();
    for (let i = 0; i < g.n; i++) {
      if (!fl.mask[g.led[i]]) continue;
      const [x, y] = v.toScreen(g.x[i], g.y[i]), r = Math.max(2.6, g.size[i] * s * 0.5) + 3 + 1.5 * k;
      ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 6.2832);
    }
    ctx.strokeStyle = cssVar("--warn") || "#f0b44c"; ctx.globalAlpha = 0.35 + 0.45 * k; ctx.lineWidth = 1.5; ctx.stroke(); ctx.globalAlpha = 1;
    requestAnimationFrame(() => v.invalidate());
  } else if (st.flash) { st.flash = null; }
  const gs = st.gesture;
  if (gs?.kind === "select" && gs.moved) {
    ctx.save();
    ctx.setLineDash([5, 4]); ctx.lineWidth = 1.5; ctx.strokeStyle = theme.select; ctx.fillStyle = theme.select;
    ctx.beginPath();
    if (st.selShape === "box") {
      const [ax, ay] = v.toScreen(gs.pts[0][0], gs.pts[0][1]), [bx, by] = v.toScreen(gs.pts[gs.pts.length - 1][0], gs.pts[gs.pts.length - 1][1]);
      ctx.rect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    } else {
      gs.pts.forEach((p, k) => { const [x, y] = v.toScreen(p[0], p[1]); if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
      ctx.closePath();
    }
    ctx.globalAlpha = 0.08; ctx.fill(); ctx.globalAlpha = 1; ctx.stroke();
    ctx.restore();
  }
}

/* ------------------------------------------------------------------ strip mode */
const strip = { cell: 16, gutter: 38, cols: 1, rows: 0, top: 8, W: 0, H: 0 };
function stripMetrics() {
  const n = gCount(), W = stripWrap.clientWidth || 300;
  strip.cell = W < 560 ? 22 : 18;
  strip.gutter = W < 560 ? 34 : 40;
  strip.cols = Math.max(6, Math.floor((W - strip.gutter - 8) / strip.cell));
  strip.rows = Math.ceil(n / strip.cols);
  strip.W = W; strip.H = Math.max(60, strip.rows * strip.cell + strip.top * 2);
}
function drawStrip() {
  if (st.mode !== "strip" || stripWrap.hidden) return;
  const n = gCount();
  stripMetrics();
  const dpr = Math.min(2, devicePixelRatio || 1), cv = stripCv;
  if (cv.width !== Math.round(strip.W * dpr) || cv.height !== Math.round(strip.H * dpr)) {
    cv.width = Math.round(strip.W * dpr); cv.height = Math.round(strip.H * dpr); cv.style.width = strip.W + "px"; cv.style.height = strip.H + "px";
  }
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, strip.W, strip.H);
  const { bg, off, sel, lab } = stripTheme();
  ctx.fillStyle = bg; ctx.fillRect(0, 0, strip.W, strip.H);
  if (!n) { ctx.fillStyle = lab; ctx.font = "12px system-ui"; ctx.fillText("Waiting for the controller…", 12, 24); return; }
  const draft = st.view !== "live" ? draftColors() : null;
  const live = st.view !== "draft" ? SB()?.live?.() : null;
  const liveAt = p => { if (!live) return null; const j = frameOffset(live.length, n, p); return j < 0 ? null : [live[j], live[j + 1], live[j + 2]]; };
  const c = strip.cell, box = c - 4, fl = st.flash && st.flash.until > performance.now() ? st.flash : null;
  ctx.font = "600 10px ui-monospace, Menlo, monospace"; ctx.textBaseline = "middle"; ctx.textAlign = "right";
  for (let row = 0; row < strip.rows; row++) { ctx.fillStyle = lab; ctx.globalAlpha = 0.7; ctx.fillText(String(row * strip.cols), strip.gutter - 6, strip.top + row * c + c / 2); }
  ctx.globalAlpha = 1;
  const css = col => col && (col[0] | col[1] | col[2]) > 6 ? `rgb(${col[0]},${col[1]},${col[2]})` : off;
  for (let p = 0; p < n; p++) {
    const x = strip.gutter + (p % strip.cols) * c + 2, y = strip.top + Math.floor(p / strip.cols) * c + 2;
    if (st.view === "split") {
      ctx.fillStyle = css(draft?.[p]); ctx.fillRect(x, y, box, box / 2);
      ctx.fillStyle = css(liveAt(p)); ctx.fillRect(x, y + box / 2, box, box / 2);
    } else {
      ctx.fillStyle = css(st.view === "live" ? liveAt(p) : draft?.[p]); ctx.fillRect(x, y, box, box);
    }
    if (st.focusMask?.[p] && !st.sel.has(p)) { ctx.strokeStyle = sel; ctx.globalAlpha = 0.4; ctx.lineWidth = 1; ctx.strokeRect(x - 1.5, y - 1.5, box + 3, box + 3); ctx.globalAlpha = 1; }
    if (st.sel.has(p)) { ctx.strokeStyle = sel; ctx.lineWidth = 2; ctx.strokeRect(x - 1, y - 1, box + 2, box + 2); }
    if (fl?.mask[p]) { ctx.strokeStyle = cssVar("--warn") || "#f0b44c"; ctx.lineWidth = 2; ctx.strokeRect(x - 2, y - 2, box + 4, box + 4); }
  }
  if (fl) requestPaint(); else if (st.flash) st.flash = null;
}
function stripLedAt(e) {
  const r = stripCv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  const col = Math.floor((x - strip.gutter) / strip.cell), row = Math.floor((y - strip.top) / strip.cell);
  if (col < 0 || col >= strip.cols || row < 0) return -1;
  const p = row * strip.cols + col;
  return p < gCount() ? p : -1;
}
function wireStrip() {
  stripCv.addEventListener("pointerdown", e => {
    if (e.button !== 0) return;
    hideTip();
    const led = stripLedAt(e), touch = e.pointerType === "touch";
    if (st.tool === "select") {
      st.gesture = { kind: "sselect", id: e.pointerId, anchor: led, cur: led, base: new Set(st.sel), op: selOp(e, touch), moved: false };
      if (led >= 0 && !touch) try { stripCv.setPointerCapture(e.pointerId); } catch {}
    } else {
      st.gesture = { kind: "spaint", id: e.pointerId };
      try { stripCv.setPointerCapture(e.pointerId); } catch {}
      if (led >= 0) { pendingPaint.add(led); if (!paintRaf) paintRaf = requestAnimationFrame(flushPaint); }
      e.preventDefault();
    }
  });
  stripCv.addEventListener("pointermove", e => {
    const g = st.gesture;
    if (!g) { if (e.pointerType !== "touch" && !e.buttons) hover(e); return; }
    if (e.pointerId !== g.id) return;
    const led = stripLedAt(e);
    if (g.kind === "sselect") {
      if (led >= 0 && led !== g.cur) { g.cur = led; g.moved = true; if (g.anchor >= 0) previewRange(g); }
    } else if (led >= 0) { pendingPaint.add(led); if (!paintRaf) paintRaf = requestAnimationFrame(flushPaint); }
  });
  const end = e => {
    const g = st.gesture;
    if (!g || e.pointerId !== g.id) return;
    st.gesture = null;
    if (g.kind === "spaint") { flushPaint(); return; }
    if (e.type === "pointercancel") { st.sel = g.base; emitSel(); return; }   // the browser scrolled instead
    if (!g.moved) {
      if (g.anchor >= 0) {
        if (g.op === "set" && st.sel.size === 1 && st.sel.has(g.anchor)) clearSelection();
        else applySel([g.anchor], g.op === "add" ? "toggle" : g.op, g.base);
      } else if (g.op === "set") clearSelection();
    } else previewRange(g);
  };
  stripCv.addEventListener("pointerup", end);
  stripCv.addEventListener("pointercancel", end);
  stripCv.addEventListener("pointerleave", () => hideTip());
  stripCv.addEventListener("dblclick", e => { if (st.tool === "select" && !st.pick) { const led = stripLedAt(e); if (led >= 0) pickLayerAt(led); } });
  new ResizeObserver(() => { if (st.mode === "strip") requestPaint(true); }).observe(stripWrap);
}
function previewRange(g) {
  const a = Math.min(g.anchor, g.cur), b = Math.max(g.anchor, g.cur), leds = [];
  for (let p = a; p <= b; p++) leds.push(p);
  applySel(leds, g.op === "toggle" ? "add" : g.op, g.base);
}

/* ------------------------------------------------------------------ selection bar */
function focusInfo() {
  const id = gFocusId(); if (id == null) return null;
  let layer = null; try { layer = fn("layerById")?.(id) || fn("focusLayer")?.(); } catch {}
  if (!layer) return null;
  let name = layer.n || "";
  try { const Ls = SB()?.layers || SB()?.getLayers?.() || []; const i = Ls.findIndex(x => x.id === id); if (fn("layerName")) name = fn("layerName")(layer, i); } catch {}
  return { id, layer, name: name || "this layer" };
}
function renderSelbar() {
  if (!selbarEl) return;
  const leds = selection(), n = leds.length;
  if (st.pick) {
    selbarEl.hidden = false; selbarEl.dataset.kind = "pick";
    selbarEl.innerHTML = `<div class="stg-selinfo"><b>${n}</b> bulb${n === 1 ? "" : "s"} picked${n ? ` <span class="dim">· LEDs ${esc(rangesSummary(ledsToRanges(leds)))}</span>` : ""}</div>
      <span class="grow"></span>
      <button type="button" class="btn btn-sm btn-ghost" data-sa="pickcancel">Cancel</button>
      <button type="button" class="btn btn-sm btn-primary" data-sa="pickdone"${n ? "" : " disabled"}>Done</button>`;
    return;
  }
  selbarEl.dataset.kind = "sel";
  if (!n) { selbarEl.hidden = true; selbarEl.innerHTML = ""; root?.classList.remove("stg-has-sel"); return; }
  root?.classList.add("stg-has-sel");
  const rs = ledsToRanges(leds), f = focusInfo();
  let inFocus = 0;
  if (f && st.focusMask) for (const p of leds) if (st.focusMask[p]) inFocus++;
  const fname = f ? (f.name.length > 18 ? f.name.slice(0, 17) + "…" : f.name) : "";
  selbarEl.hidden = false;
  selbarEl.innerHTML = `
    <div class="stg-selinfo" title="LEDs ${esc(rangeText(rs))}"><b>${n}</b> bulb${n === 1 ? "" : "s"} <span class="dim">· LEDs ${esc(rangesSummary(rs))}</span></div>
    <div class="stg-selacts">
      <button type="button" class="btn btn-sm btn-primary" data-sa="new" title="Make a new layer that covers exactly these bulbs">New layer</button>
      ${f && inFocus < n ? `<button type="button" class="btn btn-sm" data-sa="add" title="Add these bulbs to the lights of “${esc(f.name)}”">Add to “${esc(fname)}”</button>` : ""}
      ${f && inFocus ? `<button type="button" class="btn btn-sm" data-sa="remove" title="Take these bulbs out of the lights of “${esc(f.name)}”">Remove from “${esc(fname)}”</button>` : ""}
      <span class="stg-paintgrp">
        <button type="button" class="btn btn-sm" data-sa="paint" title="Paint these bulbs with the brush color"><i class="stg-dot" style="--c:#${st.brush}"></i>Paint</button>
        <label class="stg-mini-swatch" style="--c:#${st.brush}" title="Change the brush color"><input type="color" value="#${st.brush}" data-sbrush aria-label="Brush color"></label>
      </span>
      <button type="button" class="btn btn-sm" data-sa="fx" title="Give these bulbs an effect: makes a layer for them and opens the effect picker">Effect…</button>
      <button type="button" class="btn btn-sm btn-ghost" data-sa="clear" title="Clear the selection (Esc)">Clear</button>
    </div>`;
}
function wireSelbar() {
  selbarEl.addEventListener("click", e => {
    const b = e.target.closest("[data-sa]"); if (!b) return;
    const a = b.dataset.sa, leds = selection(), ranges = ledsToRanges(leds);
    if (a === "pickdone" || a === "pickcancel") return endPick(a === "pickdone");
    if (a === "clear") return clearSelection();
    if (!leds.length) return;
    if (a === "new" || a === "fx") {
      const add = fn("addLayer"); if (!add) return status("Layers aren't ready yet", true);
      const lay = add({ target: [{ k: "leds", ranges }] }, { above: null });   // on top, so the bulbs you picked show it
      clearSelection();
      if (a === "fx") fn("openFx")?.("layer");
      else status(`New layer for ${leds.length} bulb${leds.length === 1 ? "" : "s"}`);
      return lay;
    }
    const f = focusInfo();
    if (a === "add" && f) { fn("addToTarget")?.(f.id, { k: "leds", ranges }); refreshFocusMask(true); renderSelbar(); return; }
    if (a === "remove" && f) { fn("removeLedsFromTarget")?.(f.id, leds); refreshFocusMask(true); renderSelbar(); return; }
    if (a === "paint") { const pl = fn("paintLeds"); if (pl) pl(leds, st.brush); else status("Painting isn't available yet", true); }
  });
  selbarEl.addEventListener("input", e => { if (e.target.matches("[data-sbrush]")) { setBrush(e.target.value, true); e.target.parentElement.style.setProperty("--c", e.target.value); const dot = $(".stg-dot", selbarEl); if (dot) dot.style.setProperty("--c", e.target.value); } });
  selbarEl.addEventListener("change", e => { if (e.target.matches("[data-sbrush]")) setBrush(e.target.value); });
}
function status(msg, err) { const f = fn("status"); if (f) f(msg, err); else if (SB()?.status) SB().status(msg, err); }

/* ------------------------------------------------------------------ pick mode */
function pick({ title = "this layer", onDone, initial } = {}) {
  if (st.pick) endPick(false);
  st.pick = { title, onDone, prev: new Set(st.sel), prevTool: st.tool };
  st.sel = new Set((initial || []).filter(clipLed));
  if (st.tool !== "select" && st.tool !== "pan") st.tool = "select";
  bannerEl.hidden = false;
  bannerEl.innerHTML = `<b>Add bulbs to ${esc(title)}</b><span class="dim"> · tap or drag across them, then Done</span>`;
  root.classList.add("stg-picking");
  renderTools(); updateCursor(); emitSel();
  (view?.canvas || stripCv)?.focus?.({ preventScroll: true });
}
function endPick(ok) {
  const p = st.pick; if (!p) return;
  const ranges = ledsToRanges(selection());
  st.pick = null;
  bannerEl.hidden = true; root.classList.remove("stg-picking");
  st.sel = p.prev; st.tool = p.prevTool;
  renderTools(); updateCursor(); emitSel();
  try { p.onDone?.(ok && ranges.length ? ranges : null); } catch (e) { console.warn(e); }
}

/* ------------------------------------------------------------------ flash */
function flash(ranges) {
  const n = gCount(); if (!n || !ranges?.length) return;
  const mask = new Uint8Array(n);
  for (const [a, b] of mergeRanges(ranges)) for (let p = Math.max(0, a); p < Math.min(n, b); p++) mask[p] = 1;
  st.flash = { mask, t0: performance.now(), until: performance.now() + 1400 };
  invalidate();
}

/* ------------------------------------------------------------------ keyboard */
function stageActive() {
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== "checkbox" && a.type !== "color") return false;
  if (a?.isContentEditable || document.querySelector("dialog[open]")) return false;
  return !a || a === document.body || root.contains(a) || root.matches(":hover");
}
function onKey(e) {
  if (!root || !stageActive()) return;
  const k = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && k === "a") {
    e.preventDefault();
    const n = gCount(); let leds = [];
    if (st.mode === "layout" && view?.geom) leds = [...new Set(Array.from(view.geom.led))].filter(clipLed);
    else for (let p = 0; p < n; p++) leds.push(p);
    applySel(leds, "set"); return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (k === "escape") { if (st.pick) endPick(false); else if (st.gesture) cancelGesture(); else clearSelection(); return; }
  if (k === "enter" && st.pick) { e.preventDefault(); endPick(true); return; }
  const tool = { v: "select", b: "paint", e: "erase", h: "pan" }[k];
  if (tool) { e.preventDefault(); setTool(tool); return; }
  if (k === "f" && st.mode === "layout") { e.preventDefault(); fit(); }
}

/* ------------------------------------------------------------------ boot */
function boot() {
  if (!ensureDom()) return;
  // Had a drawing last time: show nothing (just the canvas color) until the layouts are in,
  // rather than the LED grid that would flip to the drawing a moment later. At most 3 s.
  st.loading = !DIRECT && !!CID && !st.prefStrip && lsGet("hadLayouts") !== "0";
  if (st.loading) st.loadingT = setTimeout(() => { if (st.loading) { st.loading = false; renderTools(); applyMode(true); } }, 3000);
  renderTools(); wireTools(); wireStrip(); wireSelbar();
  new ResizeObserver(onCanvasResize).observe(canvasEl);
  addEventListener("keydown", onKey);
  root.dataset.mode = st.mode;
  panesEl.hidden = true; stripWrap.hidden = st.loading; renderHint();
  const sb = SB();
  if (sb) {
    sb.onChange?.(() => { refreshFocusMask(); renderSelbar(); requestPaint(); });
    sb.onLive?.(onLiveFrame);
    sb.onSelect?.(() => { refreshFocusMask(true); renderSelbar(); });
  }
  // the build announces selection changes through renderAll → notifyBuild as well
  document.addEventListener("themechange", () => { stripTok = null; requestPaint(true); });
  addEventListener("resize", () => { if (st.mode === "strip") requestPaint(true); });
  requestPaint(true);
  reload();
  if (!DIRECT && CID) import("../sse.js").then(({ subscribe }) => {
    subscribe("layouts", () => reload());
    subscribe("views", e => { if (!e?.id || e.id === "main") reload(); });
  }).catch(() => {});
  window.studioStage.ready = true;
}

window.studioStage = {
  ready: false,
  selection,
  setSelection,
  clearSelection,
  onSelection(f) { selListeners.add(f); return () => selListeners.delete(f); },
  setTool,
  get tool() { return st.tool; },
  get brush() { return st.brush; },
  set brush(v) { setBrush(v); },
  pick,
  flash,
  get view() { return st.view; },
  set view(v) { setView(v); },
  setView,
  fit,
  get mode() { return st.mode; },
  refresh() { refreshFocusMask(true); renderSelbar(); requestPaint(true); },
  reload,
  /** for tests: screen position (client px) of the first bulb of LED `led`, or null */
  bulbPoint(led) {
    const g = view?.geom; if (st.mode !== "layout" || !g) return null;
    for (let i = 0; i < g.n; i++) if (g.led[i] === led) { const r = view.canvas.getBoundingClientRect(), [x, y] = view.toScreen(g.x[i], g.y[i]); return [r.left + x, r.top + y]; }
    return null;
  },
};

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
else boot();
