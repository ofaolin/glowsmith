// Layout designer page (layout.html): draw the lights, map them to controllers,
// split them into sections, and watch them live or previewed.
import * as M from "./model.js";
import { LayoutView } from "./view.js";
import { LiveSource, PreviewSource } from "./sources.js";
import { TEMPLATES, BLANK, templateSvg } from "./templates.js";
import { icon } from "./icons.js";
import { toast, confirmDialog, promptDialog, openDialog, closeDialog, esc, h, debounce } from "../ui.js";

const $ = s => document.querySelector(s);
const LS_PREFS = "glowsmith.layout.prefs";
const LS_DRAFT = id => `glowsmith.layout.draft.${id}`;
const LS_LAST = "glowsmith.layout.last";
const SPACING = 12;

// vision core (photo → wireframe, roofline tracing): loaded on first use
const VISION_CLIENT = "./vision-client.js", VISION = "./vision.js";
let visionP = null;
const vision = () => (visionP ||= Promise.all([import(VISION_CLIENT), import(VISION)])
  .then(([c, v]) => ({ loadImageData: c.loadImageData, runVision: c.runVision, wireframeDataUrl: c.wireframeDataUrl, chainSegments: v.chainSegments }))
  .catch(e => { visionP = null; throw e; }));
// a newer request replaced this one: not an error worth showing
const superseded = e => /abort|supersed|cancel/i.test(`${e?.name} ${e?.message}`);

// ------------------------------------------------------------ state
const S = {
  list: [],               // [{id, name, updatedAt}]
  controllers: [],        // [{id, name, color, ...}]
  status: {},             // id → Status
  layout: null,           // current Layout (immutable)
  base: null,             // server updatedAt the current layout is based on
  hist: null,
  tool: "select",
  runId: null,            // selected run
  vertex: -1,             // selected vertex of the selected run
  sel: new Set(),         // selected bulbs (geometry indexes) for sections
  mode: "design",
  drag: null,             // active pointer gesture
  draft: null,            // path being drawn { points, closed }
  hover: null,            // world pos of the pointer
  hoverRun: -1,
  ident: null,            // { cid, led, snapshot }
  prefs: { grid: false, gridSize: 20, snap: true, labels: false, tab: "runs", polySides: 6, matrix: [16, 16], traceBy: "spacing", traceSpacing: SPACING, traceTotal: 0 },
  sources: new Map(),     // controllerId → LiveSource | PreviewSource
  srcStatus: new Map(),
  fx: null,               // preview override
  trace: null,            // roofline tracer: { phase: "box"|"busy"|"pick"|"empty", box, segs, … }
  wireWant: null,         // wireframe settings waiting for the new line drawing { detail, lineColor }
  wireBusy: false,
};
try { Object.assign(S.prefs, JSON.parse(localStorage.getItem(LS_PREFS) || "{}")); } catch {}
const savePrefs = () => { try { localStorage.setItem(LS_PREFS, JSON.stringify(S.prefs)); } catch {} };

// ------------------------------------------------------------ api
async function api(path, { method = "GET", body, timeout = 15000, headers = {} } = {}) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(path, { method, signal: ctl.signal, headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null; try { data = txt ? JSON.parse(txt) : null; } catch {}
    if (!r.ok) { const e = new Error(data?.error || `${r.status} ${r.statusText || "error"}`); e.status = r.status; e.data = data; throw e; }
    return data;
  } catch (e) {
    if (e.name === "AbortError") throw new Error("timed out");
    throw e;
  } finally { clearTimeout(t); }
}
const ctrl = id => S.controllers.find(c => c.id === id);
const ctrlName = id => ctrl(id)?.name || (id ? "Unknown controller" : "No controller");
const ctrlColors = () => Object.fromEntries(S.controllers.map(c => [c.id, c.color || "#6aa8ff"]));
const ledCountOf = id => S.status[id]?.info?.leds?.count || 0;
// LED numbers belong to the controller, not the layout: the same controller's
// lights drawn in several layouts are one set. Every layout's runs/sections
// (summaries from /api/layouts?detail=1), with the open one as being edited.
const allLayouts = (cur = S.layout) => {
  const out = S.list.map(x => (cur && x.id === cur.id ? cur : x));
  if (cur && !S.list.some(x => x.id === cur.id)) out.push(cur);
  return out;
};
/** Next free LED on a controller across every layout (ignoring one run). */
const nextFree = (cid, exclude = null, cur = S.layout) => (cid ? M.nextFreeAcross(allLayouts(cur), cid, { exclude }) : 0);

// ------------------------------------------------------------ shell
async function mountShell() {
  try {
    const m = await import("../shell.js");
    if (typeof m.mountShell === "function") { m.mountShell({ page: "layouts", title: "Layouts", pageHead: false, wide: true }); return; }
  } catch (e) { console.warn("shell unavailable", e); }
  // fallback header if the shared shell can't load
  const hd = h("header", { class: "app-header lp-fallback-head" });
  hd.innerHTML = `<div class="app-header-inner"><a class="brand" href="index.html"><span class="brand-word"><b>WLED <span>Studio</span></b></span></a>
    <nav class="app-nav" aria-label="Main"><a class="nav-link" href="index.html">Dashboard</a><a class="nav-link" href="layout.html" aria-current="page">Layouts</a><a class="nav-link" href="schedules.html">Schedules</a><a class="nav-link" href="settings.html">Settings</a></nav></div>`;
  document.body.prepend(hd);
}

// ------------------------------------------------------------ view
let view;
const geom = () => view.geom;
function setupView() {
  view = new LayoutView($("#canvasWrap"), {
    dragPan: false, showCanvas: true, padding: 44, maxDpr: 3 /* editing: photo and handles stay crisp on 3× phones */, grid: S.prefs.grid ? S.prefs.gridSize : 0, labels: S.prefs.labels,
    controllerColors: ctrlColors(), designColor: designColor, onOverlay: drawOverlay,
    onGesture: cancelGesture, onViewChange: v => { updateZoom(v); saveViewSoon(); },
  });
  view.canvas.tabIndex = 0;
  view.canvas.setAttribute("aria-label", "Layout drawing");
}
let secColorCache = null;
function rebuildDesignColors() {
  const g = geom(), L = S.layout;
  secColorCache = null;
  if (!g || !L?.sections.length) return;
  const arr = new Array(g.n).fill(null);
  for (const s of L.sections) {
    const c = hex2rgb(s.color);
    for (const i of M.sectionBulbs(g, s)) arr[i] = c;
  }
  secColorCache = arr;
}
function designColor(i, g) {
  if (S.tool === "lasso" || S.prefs.tab === "sections") { if (secColorCache?.[i]) return secColorCache[i]; return DIM; }
  if (S.runId && S.layout.runs[g.run[i]]?.id !== S.runId) return MUTED;
  return null;
}
const DIM = [90, 96, 110], MUTED = [120, 126, 140];
const hex2rgb = h => { const v = parseInt(String(h).slice(1), 16); return [v >> 16, (v >> 8) & 255, v & 255]; };
const saveViewSoon = debounce(() => { if (S.layout && view) try { sessionStorage.setItem("lv." + S.layout.id, JSON.stringify(view.getView())); } catch {} }, 400);
function updateZoom(v = view) { if (v) $("#zoomPct").textContent = Math.round(v.scale * 100) + "%"; }

// ------------------------------------------------------------ layout lifecycle
async function loadLists() {
  const [ls, cs] = await Promise.allSettled([api("/api/layouts?detail=1"), api("/api/controllers")]);
  if (ls.status === "fulfilled") S.list = ls.value?.layouts || [];
  else throw ls.reason;
  S.controllers = cs.status === "fulfilled" ? cs.value?.controllers || [] : [];
  api("/api/status").then(st => { if (st && typeof st === "object") { S.status = st; renderPanel(); } }).catch(() => {});
  view?.setOptions({ controllerColors: ctrlColors() });
}

async function openLayout(id) {
  if (S.tool === "trace") setTool("select");
  wireTok++; S.wireWant = null; S.wireBusy = false;
  await endIdentify();
  stopSources();
  let l;
  try { l = await api(`/api/layouts/${encodeURIComponent(id)}`); }
  catch (e) {
    const d = readDraft(id);
    if (!d) { toast(`Couldn't open the layout: ${e.message}`, { kind: "error" }); return; }
    l = d.layout; toast("Server unreachable — opened your local copy", { kind: "warn" });
  }
  S.base = l.updatedAt || null;
  let layout = M.normalizeLayout(l);
  // a local draft newer than the server copy?
  const d = readDraft(id);
  if (d && JSON.stringify(M.normalizeLayout(d.layout)) !== JSON.stringify(layout)) {
    if (d.base === S.base) { layout = M.normalizeLayout(d.layout); toast("Restored changes that weren't saved yet", { kind: "info" }); setTimeout(() => scheduleSave(), 50); }
    else showBanner("draft", `You have unsaved changes from ${new Date(d.at).toLocaleString()} for this layout, but it was changed elsewhere since.`, [
      ["Restore my changes", () => { commit(M.normalizeLayout({ ...d.layout, id })); hideBanner(); }],
      ["Discard", () => { clearDraft(id); hideBanner(); }],
    ]);
  }
  S.layout = layout;
  S.hist = new M.History(layout);
  S.runId = null; S.vertex = -1; S.sel.clear(); S.draft = null;
  try { localStorage.setItem(LS_LAST, id); } catch {}
  { const q = new URLSearchParams(location.search); q.set("id", id); history.replaceState(null, "", "?" + q); }
  view.setLayout(layout);
  let v = null; try { v = JSON.parse(sessionStorage.getItem("lv." + id) || "null"); } catch {}
  if (v) view.setView(v); else view.fit();
  rebuildDesignColors();
  setSave(isDirty ? "dirty" : "saved");
  renderAll();
  if (S.mode !== "design") startSources();
}

async function createLayout({ name, template, controllerId }) {
  const t = template.build();
  const runs = t.runs.map((r, i) => ({ ...r, id: M.uid("r"), controllerId: controllerId || "", start: 0 }));
  // runs from one template on one controller follow each other
  // …starting at the controller's next free LED (its lights in other layouts come first)
  let next = nextFree(controllerId); for (const r of runs) { r.start = next; next += r.count; }
  const body = M.normalizeLayout({ name: name || template.name, canvas: { w: 1600, h: 900 }, runs, sections: [] });
  delete body.id; delete body.updatedAt;
  const l = await api("/api/layouts", { method: "POST", body });
  S.list.push({ id: l.id, name: l.name, updatedAt: l.updatedAt });
  renderLayoutSelect();
  await openLayout(l.id);
  if (runs[0]) select(runs[0].id);
  return l;
}

async function layoutAction(act) {
  const L = S.layout;
  if (act === "new") return openNewDialog();
  if (!L) return;
  if (act === "rename") {
    const name = await promptDialog({ title: "Rename layout", label: "Name", value: L.name, confirmLabel: "Rename" });
    if (name && name.trim()) commit({ ...L, name: name.trim().slice(0, 80) });
  } else if (act === "duplicate") {
    const body = { ...L, name: `${L.name} copy` }; delete body.id; delete body.updatedAt;
    try { const l = await api("/api/layouts", { method: "POST", body }); S.list.push(l); renderLayoutSelect(); await openLayout(l.id); toast("Duplicated", { kind: "success" }); }
    catch (e) { toast(`Couldn't duplicate: ${e.message}`, { kind: "error" }); }
  } else if (act === "export") {
    const a = h("a", { href: URL.createObjectURL(new Blob([JSON.stringify(L, null, 1)], { type: "application/json" })), download: `${L.name.replace(/[^\w-]+/g, "-")}.layout.json` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } else if (act === "delete") {
    if (!(await confirmDialog({ title: `Delete “${L.name}”?`, message: "The drawing, its runs and sections are removed for everyone. This can't be undone.", confirmLabel: "Delete layout", danger: true }))) return;
    try {
      clearTimeout(saveTimer); isDirty = false;
      await api(`/api/layouts/${encodeURIComponent(L.id)}`, { method: "DELETE" });
      clearDraft(L.id);
      S.list = S.list.filter(x => x.id !== L.id);
      S.layout = null; stopSources();
      renderLayoutSelect();
      if (S.list[0]) await openLayout(S.list[0].id); else { view.setLayout(null); renderAll(); }
      toast("Layout deleted");
    } catch (e) { toast(`Couldn't delete: ${e.message}`, { kind: "error" }); }
  }
}

// ------------------------------------------------------------ commit / undo / autosave
/** Replace the layout with a new version (pushes undo history, autosaves). */
function commit(next, key = null) {
  if (!next || next === S.layout) return;
  S.layout = next;
  S.hist.push(next, key);
  afterChange();
  scheduleSave();
}
/** Show a layout while dragging, without history/saving. */
function preview(next) { S.layout = next; view.setLayout(next); rebuildDesignColors(); }
function afterChange() {
  view.setLayout(S.layout);
  if (S.runId && !S.layout.runs.some(r => r.id === S.runId)) { S.runId = null; S.vertex = -1; }
  S.sel = new Set([...S.sel].filter(i => i < geom().n));
  rebuildDesignColors();
  renderPanel(); renderUndo(); renderLayoutSelect(); renderEmpty(); syncTools();
  if (S.tool === "trace" && !S.layout.background) setTool("select");
  if (S.mode !== "design") syncSources();
}
function undo() { if (!S.hist?.canUndo) return; cancelGesture(); S.layout = S.hist.undo(); afterChange(); scheduleSave(); }
function redo() { if (!S.hist?.canRedo) return; cancelGesture(); S.layout = S.hist.redo(); afterChange(); scheduleSave(); }
function renderUndo() { $("#undoBtn").disabled = !S.hist?.canUndo; $("#redoBtn").disabled = !S.hist?.canRedo; }

let saveTimer = 0, saving = false, isDirty = false, saveFails = 0, draftTimer = 0;
function scheduleSave(ms = 800) {
  if (!S.layout) return;
  isDirty = true; setSave("dirty");
  clearTimeout(draftTimer); draftTimer = setTimeout(writeDraft, 250);
  clearTimeout(saveTimer); saveTimer = setTimeout(save, ms);
}
async function save() {
  if (!S.layout || !isDirty) return;
  if (saving) { scheduleSave(400); return; }
  const L = S.layout;
  saving = true; isDirty = false; setSave("saving");
  try {
    // conflict check, atomic on the server: If-Match the version we loaded → 409 if someone else saved since
    const body = { ...L }; delete body.updatedAt;
    const headers = S.base && !S.forceSave ? { "If-Match": '"' + S.base + '"' } : {};
    let res;
    try { res = await api(`/api/layouts/${encodeURIComponent(L.id)}`, { method: "PUT", body, headers, timeout: 30000 }); }
    catch (e) {
      if (e.status !== 409) throw e;
      isDirty = true; writeDraft(); setSave("conflict", "Changed elsewhere");   // the local edit is kept
      showBanner("conflict", "This layout was changed on another device while you were editing.", [
        ["Keep mine", () => { S.forceSave = true; hideBanner(); scheduleSave(0); }],
        ["Load theirs", async () => { hideBanner(); clearDraft(L.id); isDirty = false; await openLayout(L.id); }],
      ]);
      return;
    }
    S.base = res?.updatedAt || S.base; S.forceSave = false; saveFails = 0;
    const item = S.list.find(x => x.id === L.id); if (item) { item.name = L.name; item.updatedAt = S.base; }
    if (!isDirty) { clearDraft(L.id); setSave("saved"); }
  } catch (e) {
    isDirty = true; saveFails++;
    writeDraft();
    setSave("error", e.status === 413 ? "Too large to save" : "Not saved — kept on this device");
    clearTimeout(saveTimer); saveTimer = setTimeout(save, Math.min(30000, 3000 * saveFails));
  } finally { saving = false; }
}
function setSave(state, text) {
  const el = $("#saveState");
  el.dataset.state = state;
  el.querySelector("span").textContent = text || { idle: "", saved: "Saved", dirty: "Unsaved changes", saving: "Saving…", error: "Not saved", conflict: "Conflict" }[state];
  el.title = state === "error" ? "Your changes are kept in this browser and saved when the server is reachable again." : "";
}
function writeDraft() {
  const L = S.layout; if (!L || !isDirty) return;
  const rec = { at: Date.now(), base: S.base, layout: L };
  try { localStorage.setItem(LS_DRAFT(L.id), JSON.stringify(rec)); }
  catch { try { localStorage.setItem(LS_DRAFT(L.id), JSON.stringify({ ...rec, layout: { ...L, background: null }, noBg: true })); } catch {} }
}
function readDraft(id) { try { const d = JSON.parse(localStorage.getItem(LS_DRAFT(id)) || "null"); if (d?.noBg && d.layout) delete d.layout.background; return d?.layout ? d : null; } catch { return null; } }
function clearDraft(id) { try { localStorage.removeItem(LS_DRAFT(id)); } catch {} }

function showBanner(kind, msg, actions) {
  const b = $("#banner");
  b.innerHTML = "";
  const c = h("div", { class: "callout callout-warn", role: "alert" });
  c.innerHTML = icon("warning");
  const body = h("div", {}, h("div", {}, msg));
  const acts = h("div", { class: "callout-actions row wrap", style: { marginTop: "8px" } });
  for (const [label, fn] of actions) acts.append(h("button", { class: "btn btn-sm btn-subtle", type: "button", onclick: fn }, label));
  body.append(acts); c.append(body); b.append(c);
  b.hidden = false; b.dataset.kind = kind;
}
function hideBanner() { $("#banner").hidden = true; }

// ------------------------------------------------------------ selection helpers
const runIndex = id => S.layout.runs.findIndex(r => r.id === id);
const selRun = () => (S.runId ? S.layout.runs.find(r => r.id === S.runId) : null);
function select(runId, vertex = -1) {
  S.runId = runId; S.vertex = vertex;
  if (runId && S.prefs.tab !== "runs" && !isPhone()) setTab("runs");
  rebuildDesignColors(); view.invalidate(); renderPanel();
}
const tol = (px = 8) => px / view.scale;
function snap(p, e, anchor) {
  let q = [p[0], p[1]];
  if (anchor && e?.shiftKey) q = M.snapAngle(anchor, q, 15);
  else if (S.prefs.grid && S.prefs.snap && !e?.altKey) q = M.snapGrid(q, S.prefs.gridSize);
  return [round1(q[0]), round1(q[1])];
}
const round1 = v => Math.round(v * 10) / 10;
const isPhone = () => matchMedia("(max-width: 760px)").matches;

function newRun(props) {
  const prev = selRun() || S.layout.runs[S.layout.runs.length - 1];
  const cid = prev?.controllerId || S.prefs.lastCtrl || S.controllers[0]?.id || "";
  const start = nextFree(cid);
  const n = S.layout.runs.length + 1;
  const { layout, run } = M.addRun(S.layout, { name: `Run ${n}`, controllerId: cid, start, bulbSize: prev?.bulbSize || 10, ...props });
  commit(layout);
  select(run.id);
  setTool("select");
  return run;
}

// ------------------------------------------------------------ tools
const TOOLS = [
  { id: "select", key: "v", name: "Select & move", hint: "Click a run to select it, drag to move it. Drag points to reshape; double-click an edge to add a point." },
  { id: "hand", key: "h", name: "Pan", hint: "Drag to pan. Scroll or pinch to zoom." },
  "|",
  { id: "path", key: "p", name: "Draw path", hint: "Click to add points, drag to draw freehand. Click the first point to close; <kbd>Enter</kbd> or double-click to finish. <kbd>Shift</kbd> snaps angles." },
  { id: "line", key: "l", name: "Straight line", hint: "Drag to draw a line. <kbd>Shift</kbd> snaps to 15°." },
  { id: "rect", key: "r", name: "Rectangle", hint: "Drag a box for a window or door frame. <kbd>Shift</kbd> for a square." },
  { id: "arch", key: "a", name: "Arch", hint: "Drag a box for an arch (open at the bottom)." },
  { id: "circle", key: "c", name: "Circle / ellipse", hint: "Drag a box for an ellipse. <kbd>Shift</kbd> for a circle." },
  { id: "polygon", key: "g", name: "Polygon", hint: "Drag to size a regular polygon. Sides are set in the Runs panel afterwards." },
  { id: "matrix", key: "m", name: "Matrix / panel", hint: "Drag a box for an LED matrix (16×16 by default)." },
  { id: "bulbs", key: "b", name: "Place bulbs", hint: "Click to place bulbs one by one (in LED order). Adds to the selected placed-bulb run." },
  { id: "trace", key: "t", name: "Trace roofline", hint: "" },
  "|",
  { id: "skip", key: "x", name: "Hide bulbs", hint: "Click bulbs to hide/show them (e.g. LEDs hidden in a gutter). Drag to paint." },
  { id: "lasso", key: "s", name: "Select bulbs for sections", hint: "Drag a lasso around bulbs. <kbd>Shift</kbd> adds, <kbd>Alt</kbd> removes, click toggles one." },
  { id: "identify", key: "i", name: "Identify on the lights", hint: "Click a bulb to light that single LED on the real controller. Leave this tool to restore." },
];
function renderTools() {
  const box = $("#tools");
  box.innerHTML = "";
  for (const t of TOOLS) {
    if (t === "|") { box.append(h("span", { class: "lp-tsep", "aria-hidden": "true" })); continue; }
    const b = h("button", { class: "icon-btn", type: "button", "aria-pressed": String(S.tool === t.id), "aria-label": `${t.name} (${t.key.toUpperCase()})`, "data-tip": `${t.name}  ${t.key.toUpperCase()}`, "data-tool": t.id, html: icon(t.id, { size: 16 }) });
    b.onclick = () => setTool(t.id);
    box.append(b);
  }
  syncTools();
}
/** Tools that need something (Trace roofline needs a photo). */
function syncTools() {
  const b = document.querySelector('#tools [data-tool="trace"]');
  if (!b) return;
  const ok = !!S.layout?.background;
  b.setAttribute("aria-disabled", String(!ok));
  b.dataset.tip = ok ? "Trace roofline  T" : "Trace roofline — import a photo first";
  b.setAttribute("aria-label", ok ? "Trace roofline (T)" : "Trace roofline (T) — import a photo first");
}
function setTool(id) {
  if (S.tool === id) return;
  if (id === "trace" && !canTrace()) return;
  if (S.tool === "trace") endTrace();
  if (S.tool === "identify" && id !== "identify") endIdentify();
  if (S.draft && id !== "path") finishPath();
  cancelGesture();
  S.tool = id;
  $("#main").dataset.tool = id;
  for (const b of document.querySelectorAll("#tools [data-tool]")) b.setAttribute("aria-pressed", String(b.dataset.tool === id));
  if (id === "lasso" && !isPhone()) setTab("sections");
  if (id === "trace") beginTrace();
  rebuildDesignColors();
  renderHint(); view.invalidate();
}
function renderHint(text) {
  const t = TOOLS.find(x => x.id === S.tool);
  let s = text ?? (t?.hint || "");
  if (S.mode !== "design" && S.tool === "select") s = S.mode === "live" ? "Showing the lights as they are right now." : "Previewing on the drawing — the real lights are not changed.";
  if (isPhone()) s = s.replace(/<kbd>[^<]*<\/kbd>[^.]*\./g, "").replace(/double-click/g, "double-tap").replace(/Click/g, "Tap").replace(/click/g, "tap");
  $("#hint").innerHTML = s;
  clearTimeout(renderHint.t);
  if (s) renderHint.t = setTimeout(() => { $("#hint").innerHTML = ""; }, S.draft ? 60000 : 7000);
}

// pointer gestures ---------------------------------------------------
function cancelGesture() {
  const d = S.drag; S.drag = null;
  if (d?.orig && d.orig !== S.layout) preview(d.orig);   // undo the uncommitted drag
  view?.invalidate();
}
function pt(e) { return view.toWorld(e.clientX, e.clientY); }

function onDown(e) {
  if (!S.layout || e.button > 0) return;
  view.canvas.focus({ preventScroll: true });
  const p = pt(e);
  try { view.canvas.setPointerCapture(e.pointerId); } catch {}
  const T = S.tool;
  if (T === "hand" || (S.mode !== "design" && T === "select" && !S.runId)) { view.startPan(e); return; }
  if (T === "select") return downSelect(e, p);
  if (T === "trace") return downTrace(e, p);
  if (T === "path") return downPath(e, p);
  if (T === "line") { S.drag = { kind: "line", a: snap(p, e), b: snap(p, e), sx: e.clientX, sy: e.clientY }; return; }
  if (["rect", "arch", "circle", "polygon", "matrix"].includes(T)) { const a = snap(p, e); S.drag = { kind: "box", tool: T, a, b: a, sx: e.clientX, sy: e.clientY }; return; }
  if (T === "bulbs") return downBulbs(e, p);
  if (T === "skip") return downSkip(e, p);
  if (T === "lasso") { S.drag = { kind: "lasso", pts: [p], sx: e.clientX, sy: e.clientY, shift: e.shiftKey, alt: e.altKey }; return; }
  if (T === "identify") {
    const i = M.hitBulb(geom(), p[0], p[1], tol(14));
    if (i >= 0) identify(geom().controllers[geom().ctrl[i]], geom().led[i]);
    else view.startPan(e);
  }
}

function downSelect(e, p) {
  const L = S.layout, g = geom(), r = selRun(), t8 = tol(isTouch(e) ? 16 : 8);
  if (r) {
    // handles of the selected run first
    if (r.shape === "matrix") {
      const m = r.matrix, corners = [[m.x, m.y], [m.x + m.w, m.y], [m.x + m.w, m.y + m.h], [m.x, m.y + m.h]];
      const c = M.hitVertex(corners, p[0], p[1], t8);
      if (c >= 0) { S.drag = { kind: "mresize", corner: c, orig: L, fixed: corners[(c + 2) % 4] }; return; }
    } else if (r.bulbs) {
      const k = M.hitVertex(r.bulbs, p[0], p[1], t8);
      if (k >= 0) { S.vertex = -1; S.drag = { kind: "bulb", k, orig: L, start: p }; return; }
    } else {
      const v = M.hitVertex(r.points, p[0], p[1], t8);
      if (v >= 0) { S.vertex = v; S.drag = { kind: "vertex", v, orig: L, start: p }; renderPanel(); view.invalidate(); return; }
      const mid = midHandles(r).findIndex(m => Math.hypot(m[0] - p[0], m[1] - p[1]) <= t8);
      if (mid >= 0) {
        const mp = midHandles(r)[mid];
        const l2 = M.updateRun(L, r.id, M.insertPoint(r, mid, mp));
        S.vertex = mid + 1; preview(l2);
        S.drag = { kind: "vertex", v: mid + 1, orig: L, start: p, inserted: true };
        return;
      }
    }
  }
  const ri = M.hitRun(L, g, p[0], p[1], t8);
  if (ri >= 0) {
    const id = L.runs[ri].id;
    if (id !== S.runId) select(id);
    S.drag = { kind: "move", id, orig: S.layout, start: p, moved: false };
    return;
  }
  const bg = L.background;
  if (bg && !bg.locked) {
    const corner = [bg.x + bg.w, bg.y + bg.h];
    if (Math.hypot(corner[0] - p[0], corner[1] - p[1]) <= t8 * 1.5) { S.drag = { kind: "bgscale", orig: L }; return; }
    if (p[0] >= bg.x && p[0] <= bg.x + bg.w && p[1] >= bg.y && p[1] <= bg.y + bg.h) { S.drag = { kind: "bgmove", orig: L, start: p }; return; }
  }
  if (S.runId) select(null);
  view.startPan(e);
}
const isTouch = e => e.pointerType === "touch" || e.pointerType === "pen";
function midHandles(r) {
  const out = [], n = r.points.length;
  if (n < 2) return out;
  const edges = r.closed && n > 2 ? n : n - 1;
  for (let i = 0; i < edges; i++) { const a = r.points[i], b = r.points[(i + 1) % n]; out.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]); }
  // hide handles on edges too short to grab
  return out.map((m, i) => { const a = r.points[i], b = r.points[(i + 1) % n]; return Math.hypot(a[0] - b[0], a[1] - b[1]) * view.scale > 36 ? m : [NaN, NaN]; });
}

function downPath(e, p) {
  const q = snap(p, e, S.draft?.points[S.draft.points.length - 1]);
  if (!S.draft) { S.draft = { points: [q] }; $("#drawBar").hidden = false; renderHint(); }
  else {
    const pts = S.draft.points, first = pts[0], last = pts[pts.length - 1];
    if (pts.length >= 3 && Math.hypot(first[0] - p[0], first[1] - p[1]) <= tol(isTouch(e) ? 18 : 10)) { S.draft.closed = true; finishPath(); return; }
    if (Math.hypot(last[0] - q[0], last[1] - q[1]) > tol(2)) pts.push(q);
  }
  S.drag = { kind: "pathpress", sx: e.clientX, sy: e.clientY, free: null };
  view.invalidate();
}
function finishPath() {
  const d = S.draft;
  S.draft = null; $("#drawBar").hidden = true;
  view.invalidate();
  if (!d) return;
  const pts = d.points.filter((p, i) => i === 0 || Math.hypot(p[0] - d.points[i - 1][0], p[1] - d.points[i - 1][1]) > 0.5);
  if (pts.length < 2) { renderHint(""); return; }
  const closed = !!d.closed && pts.length >= 3;
  newRun({ name: `Path ${S.layout.runs.length + 1}`, points: pts, closed, count: M.suggestCount(pts, closed, SPACING) });
  toast(`Run added: ${M.suggestCount(pts, closed, SPACING)} LEDs — adjust the count in the panel`);
}

function downBulbs(e, p) {
  const q = snap(p, e);
  let r = selRun();
  if (r && r.bulbs && r.shape === "path") {
    const bulbs = [...r.bulbs, q];
    commit(M.updateRun(S.layout, r.id, { bulbs, count: Math.max(r.count, bulbs.length) }), "bulbs");
  } else {
    r = newRun({ name: `Bulbs ${S.layout.runs.length + 1}`, bulbs: [q], points: [], count: 1 });
    setTool("bulbs");
  }
  view.invalidate();
}

// skip tool works on every slot, hidden ones included
function hitAnyBulb(p, t) {
  let best = null, bd = t * t;
  S.layout.runs.forEach(r => {
    const pos = M.runPositions(r, { includeSkipped: true });
    for (let k = 0; k < r.count; k++) {
      const d = (pos[k * 2] - p[0]) ** 2 + (pos[k * 2 + 1] - p[1]) ** 2;
      if (d <= bd) { bd = d; best = { run: r, k }; }
    }
  });
  return best;
}
function downSkip(e, p) {
  const hit = hitAnyBulb(p, tol(isTouch(e) ? 16 : 10));
  if (!hit) { view.startPan(e); return; }
  const hide = !hit.run.skip.includes(hit.k);
  S.drag = { kind: "skip", hide, orig: S.layout, touched: new Set([hit.run.id + ":" + hit.k]) };
  applySkip(hit, hide);
}
function applySkip(hit, hide) {
  const r = S.layout.runs.find(x => x.id === hit.run.id);
  const set = new Set(r.skip);
  if (hide) set.add(hit.k); else set.delete(hit.k);
  preview(M.updateRun(S.layout, r.id, { skip: [...set] }));
}

function onMove(e) {
  if (!S.layout) return;
  const p = pt(e);
  S.hover = p;
  const d = S.drag;
  if (!d) {
    if (S.tool === "path" && S.draft) view.invalidate();
    else if (S.tool === "trace") hoverTrace(e);
    else if (S.tool === "select" && e.pointerType === "mouse") {
      const ri = M.hitRun(S.layout, geom(), p[0], p[1], tol(8));
      if (ri !== S.hoverRun) { S.hoverRun = ri; view.invalidate(); }
      view.canvas.style.cursor = ri >= 0 ? "move" : "";
    } else if (S.tool === "identify" || S.tool === "lasso" || S.tool === "skip" || S.tool === "bulbs") view.invalidate();
    return;
  }
  const L0 = d.orig;
  switch (d.kind) {
    case "move": {
      let dx = p[0] - d.start[0], dy = p[1] - d.start[1];
      if (S.prefs.grid && S.prefs.snap && !e.altKey) { const g = S.prefs.gridSize; dx = Math.round(dx / g) * g; dy = Math.round(dy / g) * g; }
      if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      if (!d.moved && Math.hypot(e.clientX - (d.sx ?? e.clientX), 0) === 0 && Math.hypot(dx, dy) * view.scale < 3) return;
      d.moved = true;
      const r = L0.runs.find(x => x.id === d.id);
      preview({ ...L0, runs: L0.runs.map(x => (x.id === d.id ? M.translateRun(r, dx, dy) : x)) });
      break;
    }
    case "vertex": {
      const r = (d.inserted ? S.layout : L0).runs.find(x => x.id === S.runId);
      const anchor = r.points[d.v - 1] || (r.closed ? r.points[r.points.length - 1] : r.points[d.v + 1]);
      const q = snap(p, e, anchor);
      const base = d.inserted ? S.layout : L0;
      preview(M.updateRun(base, S.runId, M.setPoint(base.runs.find(x => x.id === S.runId), d.v, q)));
      break;
    }
    case "bulb": {
      const r = L0.runs.find(x => x.id === S.runId);
      const bulbs = r.bulbs.slice(); bulbs[d.k] = snap(p, e);
      preview(M.updateRun(L0, r.id, { bulbs }));
      break;
    }
    case "mresize": {
      const q = snap(p, e), f = d.fixed;
      const r = L0.runs.find(x => x.id === S.runId);
      preview(M.updateRun(L0, r.id, { matrix: { ...r.matrix, x: Math.min(q[0], f[0]), y: Math.min(q[1], f[1]), w: Math.max(4, Math.abs(q[0] - f[0])), h: Math.max(4, Math.abs(q[1] - f[1])) } }));
      break;
    }
    case "bgmove": {
      const b = L0.background;
      preview({ ...L0, background: { ...b, x: round1(b.x + p[0] - d.start[0]), y: round1(b.y + p[1] - d.start[1]) } });
      break;
    }
    case "bgscale": {
      const b = L0.background, w = Math.max(50, p[0] - b.x), k = w / b.w;
      preview({ ...L0, background: { ...b, w: round1(w), h: round1(b.h * k) } });
      break;
    }
    case "pathpress": {
      if (!d.free && Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 6) d.free = [S.draft.points[S.draft.points.length - 1]];
      if (d.free) { d.free.push([round1(p[0]), round1(p[1])]); }
      view.invalidate();
      break;
    }
    case "line": d.b = snap(p, e, d.a); view.invalidate(); break;
    case "box": {
      let b = snap(p, e);
      if (e.shiftKey || d.tool === "polygon") { const s = Math.max(Math.abs(b[0] - d.a[0]), Math.abs(b[1] - d.a[1])); b = [d.a[0] + Math.sign(b[0] - d.a[0] || 1) * s, d.a[1] + Math.sign(b[1] - d.a[1] || 1) * s]; }
      d.b = b; view.invalidate(); break;
    }
    case "lasso": d.pts.push(p); view.invalidate(); break;
    case "tbox": d.b = p; view.invalidate(); break;
    case "tseg": if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 10) { clearTimeout(d.timer); d.kind = "tstroke"; d.b = p; view.invalidate(); } break;
    case "tstroke": d.b = p; view.invalidate(); break;
    case "skip": {
      const hit = hitAnyBulb(p, tol(isTouch(e) ? 16 : 10));
      if (hit && !d.touched.has(hit.run.id + ":" + hit.k)) { d.touched.add(hit.run.id + ":" + hit.k); applySkip(hit, d.hide); }
      break;
    }
  }
}

function onUp(e) {
  const d = S.drag;
  if (!d) return;
  S.drag = null;
  const L0 = d.orig;
  switch (d.kind) {
    case "move": if (d.moved) commitFrom(L0); else S.layout = L0; break;
    case "vertex": case "bulb": case "mresize": case "bgmove": case "bgscale": case "skip": commitFrom(L0); break;
    case "pathpress":
      if (d.free && S.draft) {
        const simp = M.simplify(d.free, tol(1.5)).map(q => [round1(q[0]), round1(q[1])]);
        S.draft.points.push(...simp.slice(1));
      }
      break;
    case "line": {
      if (Math.hypot(d.b[0] - d.a[0], d.b[1] - d.a[1]) * view.scale < 6) { toast("Drag to draw a line"); break; }
      const pts = [d.a, d.b];
      newRun({ name: `Line ${S.layout.runs.length + 1}`, points: pts, count: M.suggestCount(pts, false, SPACING) });
      break;
    }
    case "box": finishBox(d); break;
    case "lasso": finishLasso(d, e); break;
    case "tbox": finishTraceBox(d, e); break;
    case "tseg": clearTimeout(d.timer); if (!d.done) { toggleSeg(d.i); S.trace.focus = d.i; } break;
    case "tstroke": finishStroke(d, e); break;
  }
  view.invalidate();
}
function commitFrom(L0) {
  const next = S.layout;
  S.layout = L0;
  if (next !== L0) commit(next); else view.setLayout(L0);
}
function finishBox(d) {
  let [a, b] = [d.a, d.b];
  if (Math.hypot(b[0] - a[0], b[1] - a[1]) * view.scale < 8) {
    // a tap: default-size shape centered on it (touch friendly)
    const s = d.tool === "matrix" ? 320 : 240;
    a = [a[0] - s / 2, a[1] - s / 2]; b = [a[0] + s, a[1] + (d.tool === "arch" ? s * 1.3 : s)];
  }
  const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const R = v => v.map(q => [round1(q[0]), round1(q[1])]);
  if (d.tool === "matrix") {
    const [cols, rows] = S.prefs.matrix;
    newRun({ name: `Matrix ${S.layout.runs.length + 1}`, shape: "matrix", count: cols * rows, bulbSize: Math.max(2, Math.round(Math.min((x1 - x0) / cols, (y1 - y0) / rows) * 0.6)), matrix: { x: x0, y: y0, w: x1 - x0, h: y1 - y0, cols, rows, serpentine: true, origin: "tl" } });
    return;
  }
  let pts, closed = true, name;
  if (d.tool === "rect") { pts = M.rectPoints(x0, y0, x1, y1); name = "Frame"; }
  else if (d.tool === "arch") { pts = M.archPoints(x0, y0, x1, y1, 24); closed = false; name = "Arch"; }
  else if (d.tool === "circle") { pts = M.ellipsePoints((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, 48); name = "Circle"; }
  else { pts = M.polygonPoints((x0 + x1) / 2, (y0 + y1) / 2, Math.min(x1 - x0, y1 - y0) / 2, S.prefs.polySides); name = "Polygon"; }
  pts = R(pts);
  newRun({ name: `${name} ${S.layout.runs.length + 1}`, points: pts, closed, count: M.suggestCount(pts, closed, SPACING) });
}
function finishLasso(d, e) {
  const g = geom();
  const small = Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 6 && d.pts.length < 6;
  let hit;
  if (small) {
    const i = M.hitBulb(g, d.pts[0][0], d.pts[0][1], tol(isTouch(e) ? 16 : 10));
    if (i < 0) { if (!d.shift) S.sel.clear(); renderPanel(); return; }
    if (S.sel.has(i)) S.sel.delete(i); else S.sel.add(i);
  } else {
    hit = M.bulbsInPolygon(g, d.pts);
    if (d.alt) hit.forEach(i => S.sel.delete(i));
    else { if (!d.shift) S.sel.clear(); hit.forEach(i => S.sel.add(i)); }
  }
  if (S.prefs.tab !== "sections") setTab("sections");
  renderPanel();
}

function onDbl(e) {
  if (!S.layout) return;
  const p = pt(e);
  if (S.tool === "path" && S.draft) {
    // the two clicks of a double-click each added a point: drop the duplicate
    const pts = S.draft.points;
    while (pts.length > 2 && Math.hypot(pts[pts.length - 1][0] - pts[pts.length - 2][0], pts[pts.length - 1][1] - pts[pts.length - 2][1]) < tol(6)) pts.pop();
    finishPath(); return;
  }
  if (S.tool !== "select") return;
  const r = selRun();
  if (!r || r.shape !== "path" || r.bulbs) return;
  const v = M.hitVertex(r.points, p[0], p[1], tol(8));
  if (v >= 0 && r.points.length > 2) { commit(M.updateRun(S.layout, r.id, M.deletePoint(r, v))); S.vertex = -1; return; }
  const edge = M.nearestEdge(r.points, r.closed, p[0], p[1]);
  if (edge && edge.d <= tol(10)) { commit(M.updateRun(S.layout, r.id, M.insertPoint(r, edge.index, [round1(edge.x), round1(edge.y)]))); S.vertex = edge.index + 1; renderPanel(); }
}

// ------------------------------------------------------------ overlay drawing
function drawOverlay(ctx, v) {
  const L = S.layout;
  if (!L) return;
  const sc = v.scale, T = (x, y) => v.toScreen(x, y);
  const accent = "#6aa8ff";
  // start markers: LED 0 of each run (where the data wire comes in)
  if (S.mode === "design") for (const r of L.runs) drawStart(ctx, v, r, r.id === S.runId);
  // hovered run
  if (S.hoverRun >= 0 && S.tool === "select" && !S.drag) { const r = L.runs[S.hoverRun]; if (r && r.id !== S.runId) strokeRun(ctx, v, r, "#8bbcff66", 1.5); }
  // selected run: path, handles
  const r = selRun();
  if (r && (S.mode === "design" || S.tool === "select")) {
    strokeRun(ctx, v, r, accent, 1.5);
    if (S.tool === "select") {
      if (r.shape === "matrix") { const m = r.matrix; for (const c of [[m.x, m.y], [m.x + m.w, m.y], [m.x + m.w, m.y + m.h], [m.x, m.y + m.h]]) handle(ctx, ...T(...c), false); }
      else if (r.bulbs) r.bulbs.forEach(b => handle(ctx, ...T(...b), false, 3));
      else {
        midHandles(r).forEach(m => { if (Number.isFinite(m[0])) plus(ctx, ...T(...m)); });
        r.points.forEach((p, i) => handle(ctx, ...T(...p), i === S.vertex));
      }
    }
  }
  // hidden bulbs (skip tool or the selected run)
  if (S.tool === "skip" || (r && r.skip.length && S.mode === "design")) {
    ctx.strokeStyle = "#ef5b6bcc"; ctx.lineWidth = 1.2;
    for (const run of S.tool === "skip" ? L.runs : [r]) {
      if (!run.skip.length) continue;
      const pos = M.runPositions(run, { includeSkipped: true }), rad = Math.max(2.5, run.bulbSize * sc * 0.5);
      ctx.beginPath();
      for (const k of run.skip) {
        const [x, y] = T(pos[k * 2], pos[k * 2 + 1]);
        if (!Number.isFinite(x)) continue;
        ctx.moveTo(x + rad, y); ctx.arc(x, y, rad, 0, 6.2832);
        const q = rad * 0.6; ctx.moveTo(x - q, y - q); ctx.lineTo(x + q, y + q); ctx.moveTo(x + q, y - q); ctx.lineTo(x - q, y + q);
      }
      ctx.stroke();
    }
  }
  // bulb selection (sections)
  if (S.sel.size) {
    const g = geom();
    ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (const i of S.sel) {
      if (i >= g.n) continue;
      const [x, y] = T(g.x[i], g.y[i]), rad = Math.max(3, g.size[i] * sc * 0.5) + 2.5;
      ctx.moveTo(x + rad, y); ctx.arc(x, y, rad, 0, 6.2832);
    }
    ctx.stroke();
  }
  // identify a run/section: mark its first and last LED
  if (S.ident?.key) {
    const marks = [[S.ident.first, "first"], ...(S.ident.last !== S.ident.first ? [[S.ident.last, "last"]] : [])];
    for (const [led, word] of marks) for (const [x0, y0] of M.ledPositions(L, S.ident.cid, led, geom())) {
      const [x, y] = T(x0, y0);
      ctx.strokeStyle = "#ff4d5e"; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, y, 11, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = "#0b0e14e6"; ctx.font = "600 11px system-ui"; const t = `${word} · LED ${led}`, w = ctx.measureText(t).width + 12;
      ctx.fillRect(x - w / 2, y - 36, w, 18); ctx.fillStyle = "#ff8a96"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(t, x, y - 27);
    }
  }
  // identify target
  if (S.ident?.led != null) {
    for (const [x0, y0] of M.ledPositions(L, S.ident.cid, S.ident.led, geom())) {
      const [x, y] = T(x0, y0);
      ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 2;
      ctx.strokeRect(x - 12, y - 12, 24, 24);
      ctx.fillStyle = "#0b0e14e6"; ctx.font = "600 11px system-ui"; const t = `LED ${S.ident.led}`, w = ctx.measureText(t).width + 12;
      ctx.fillRect(x - w / 2, y - 36, w, 18); ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(t, x, y - 27);
    }
  }
  // hover target for bulb tools
  if (S.hover && !S.drag && (S.tool === "identify" || S.tool === "lasso")) {
    const i = M.hitBulb(geom(), S.hover[0], S.hover[1], tol(10));
    if (i >= 0) { const g = geom(), [x, y] = T(g.x[i], g.y[i]), rad = Math.max(3, g.size[i] * sc * 0.5) + 4; ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.strokeRect(x - rad, y - rad, rad * 2, rad * 2); tooltip(ctx, x, y - rad - 6, `${ctrlName(g.controllers[g.ctrl[i]])} · LED ${g.led[i]}`); }
  }
  if (S.hover && !S.drag && S.tool === "skip") {
    const hit = hitAnyBulb(S.hover, tol(10));
    if (hit) { const pos = M.runPositions(hit.run, { includeSkipped: true }), [x, y] = T(pos[hit.k * 2], pos[hit.k * 2 + 1]); tooltip(ctx, x, y - 12, `${hit.run.skip.includes(hit.k) ? "Show" : "Hide"} LED ${hit.run.start + hit.k}`); }
  }
  // drawing previews
  ctx.setLineDash([]);
  const d = S.drag;
  if (S.draft) {
    const pts = S.draft.points.slice();
    if (d?.kind === "pathpress" && d.free) pts.push(...d.free.slice(1));
    else if (S.hover && !d) pts.push(snap(S.hover, lastKeyEvent, pts[pts.length - 1]));
    ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
    ctx.beginPath(); pts.forEach((p, i) => { const [x, y] = T(...p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.stroke(); ctx.setLineDash([]);
    S.draft.points.forEach((p, i) => handle(ctx, ...T(...p), i === 0 && S.draft.points.length >= 3));
    if (S.hover && S.draft.points.length >= 3) {
      const [fx, fy] = T(...S.draft.points[0]), [hx, hy] = T(...S.hover);
      if (Math.hypot(fx - hx, fy - hy) < 12) { ctx.strokeStyle = "#4cc38a"; ctx.lineWidth = 2; ctx.strokeRect(fx - 9, fy - 9, 18, 18); tooltip(ctx, fx, fy - 14, "Close shape"); }
    }
    const len = M.pathLength(pts, false);
    if (S.hover) { const [hx, hy] = T(...pts[pts.length - 1]); tooltip(ctx, hx + 40, hy + 26, `${S.draft.points.length} pts · ≈${M.suggestCount(pts, false, SPACING)} LEDs`); void len; }
  }
  if (d?.kind === "line") {
    ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
    const [ax, ay] = T(...d.a), [bx, by] = T(...d.b);
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke(); ctx.setLineDash([]);
    const ang = Math.round((Math.atan2(-(d.b[1] - d.a[1]), d.b[0] - d.a[0]) * 180) / Math.PI);
    tooltip(ctx, bx, by - 14, `${Math.round(Math.hypot(d.b[0] - d.a[0], d.b[1] - d.a[1]))} · ${ang}°`);
  }
  if (d?.kind === "box") {
    const x0 = Math.min(d.a[0], d.b[0]), y0 = Math.min(d.a[1], d.b[1]), x1 = Math.max(d.a[0], d.b[0]), y1 = Math.max(d.a[1], d.b[1]);
    let pts;
    if (d.tool === "rect" || d.tool === "matrix") pts = M.rectPoints(x0, y0, x1, y1);
    else if (d.tool === "arch") pts = M.archPoints(x0, y0, x1, y1, 24);
    else if (d.tool === "circle") pts = M.ellipsePoints((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, 48);
    else pts = M.polygonPoints((x0 + x1) / 2, (y0 + y1) / 2, Math.min(x1 - x0, y1 - y0) / 2, S.prefs.polySides);
    ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
    ctx.beginPath(); pts.forEach((p, i) => { const [x, y] = T(...p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    if (d.tool !== "arch") ctx.closePath(); ctx.stroke(); ctx.setLineDash([]);
    if (d.tool === "matrix") {
      const [cols, rows] = S.prefs.matrix; ctx.fillStyle = "#6aa8ff55";
      for (let cy = 0; cy < rows; cy++) for (let cx = 0; cx < cols; cx++) { const [x, y] = T(x0 + (cx + 0.5) * (x1 - x0) / cols, y0 + (cy + 0.5) * (y1 - y0) / rows); ctx.fillRect(x - 1.5, y - 1.5, 3, 3); }
    }
    const [bx, by] = T(x1, y1); tooltip(ctx, bx, by + 22, `${Math.round(x1 - x0)} × ${Math.round(y1 - y0)}`);
  }
  if (d?.kind === "lasso" && d.pts.length > 1) {
    ctx.strokeStyle = "#ffffffcc"; ctx.fillStyle = "#6aa8ff1a"; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
    ctx.beginPath(); d.pts.forEach((p, i) => { const [x, y] = T(...p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.setLineDash([]);
  }
  // unlocked background frame
  const bg = L.background;
  if (bg && !bg.locked && S.tool === "select" && S.mode === "design") {
    const [x0, y0] = T(bg.x, bg.y), [x1, y1] = T(bg.x + bg.w, bg.y + bg.h);
    ctx.strokeStyle = "#f0b44c"; ctx.lineWidth = 1; ctx.setLineDash([4, 4]); ctx.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0, y1 - y0); ctx.setLineDash([]);
    ctx.fillStyle = "#f0b44c"; ctx.fillRect(x1 - 6, y1 - 6, 12, 12);
  }
  if (S.tool === "trace") drawTrace(ctx, v);
}
let lastKeyEvent = null;
function strokeRun(ctx, v, r, color, w) {
  ctx.strokeStyle = color; ctx.lineWidth = w; ctx.lineJoin = "round";
  if (r.shape === "matrix") { const m = r.matrix, [x0, y0] = v.toScreen(m.x, m.y); ctx.strokeRect(x0, y0, m.w * v.scale, m.h * v.scale); return; }
  const pts = r.bulbs || r.points;
  if (pts.length < 2) return;
  ctx.beginPath(); pts.forEach((p, i) => { const [x, y] = v.toScreen(...p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  if (r.closed && !r.bulbs) ctx.closePath();
  ctx.stroke();
}
function drawStart(ctx, v, r, selected) {
  if (!r.count) return;
  const p = M.runPositions(r, { includeSkipped: true });
  const x0 = p[0], y0 = p[1];
  if (!Number.isFinite(x0)) return;
  const [x, y] = v.toScreen(x0, y0);
  // direction toward LED 1
  let ang = 0;
  if (r.count > 1 && Number.isFinite(p[2])) { const [x1, y1] = v.toScreen(p[2], p[3]); ang = Math.atan2(y1 - y, x1 - x); }
  const rad = Math.max(4, r.bulbSize * v.scale * 0.5) + 5;
  ctx.save(); ctx.translate(x, y); ctx.rotate(ang);
  ctx.fillStyle = selected ? "#6aa8ff" : "#6aa8ff99";
  ctx.beginPath(); ctx.moveTo(-rad - 7, -5); ctx.lineTo(-rad, 0); ctx.lineTo(-rad - 7, 5); ctx.closePath(); ctx.fill();
  ctx.restore();
}
function handle(ctx, x, y, active, s = 4) {
  ctx.fillStyle = active ? "#6aa8ff" : "#0c0e13"; ctx.strokeStyle = active ? "#ffffff" : "#6aa8ff"; ctx.lineWidth = 1.5;
  ctx.fillRect(x - s, y - s, s * 2, s * 2); ctx.strokeRect(x - s + 0.5, y - s + 0.5, s * 2 - 1, s * 2 - 1);
}
function plus(ctx, x, y) {
  ctx.fillStyle = "#0c0e13cc"; ctx.fillRect(x - 5, y - 5, 10, 10);
  ctx.fillStyle = "#6aa8ffcc"; ctx.fillRect(x - 3, y - 0.75, 6, 1.5); ctx.fillRect(x - 0.75, y - 3, 1.5, 6);
}
function tooltip(ctx, x, y, text) {
  ctx.font = "600 11px system-ui, sans-serif";
  const w = ctx.measureText(text).width + 12;
  const bx = Math.max(4, Math.min(view.w - w - 4, x - w / 2)), by = Math.max(4, y - 18);
  ctx.fillStyle = "#0a0c10ee"; ctx.fillRect(bx, by, w, 20);
  ctx.strokeStyle = "#39414f"; ctx.lineWidth = 1; ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, 19);
  ctx.fillStyle = "#e8ebf1"; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.fillText(text, bx + 6, by + 10.5);
}

// ------------------------------------------------------------ roofline tracer
// Trace roofline (T): box the roof on the photo → the vision core finds its
// edges → tap the ones that carry lights → they become path runs, numbered
// left to right, one after the other on one controller.
const TRACE_JOIN = 12;          // processing px: edge ends closer than this join into one run
let traceImg = null;            // { src, img, pw, ph } the photo's pixels at processing size

function canTrace() {
  if (!S.layout) return false;
  if (S.layout.background) return true;
  toast("Import a photo of your house first — Trace roofline finds the roof edges on it.", { action: { label: "Import photo", onClick: () => $("#photoInput").click() } });
  return false;
}
function beginTrace() {
  if (S.mode !== "design") setMode("design");
  if (S.draft) finishPath();
  S.trace = { phase: "box", box: null, segs: [], detail: 0.5, token: 0, cid: null, start: null, total: null, hover: -1, focus: -1, tap: null, snaps: [], uid: 0, plan: null, V: null };
  if (S.runId) select(null);
  renderTraceBar(); fitTraceView();
}
function endTrace() {
  const T = S.trace;
  if (!T) return;
  T.token++;
  S.trace = null;
  const bar = $("#traceBar"), hadFocus = bar.contains(document.activeElement);
  bar.hidden = true; bar.innerHTML = "";
  hideBusy();
  clearTimeout(S.drag?.timer);
  view.canvas.style.cursor = "";
  if (hadFocus) view.canvas.focus({ preventScroll: true });
  view.invalidate();
}
function traceCtrl() {
  const T = S.trace;
  if (T?.cid != null) return T.cid;
  const last = S.prefs.lastCtrl && ctrl(S.prefs.lastCtrl) ? S.prefs.lastCtrl : null;
  return last || S.layout.runs[S.layout.runs.length - 1]?.controllerId || S.controllers[0]?.id || "";
}

// pointer ---------------------------------------------------------------
function downTrace(e, p) {
  const T = S.trace;
  if (!T) return;
  if (T.phase === "busy") { view.startPan(e); return; }
  if (T.phase === "pick") {
    const x = hitDelete(e);
    if (x >= 0) { deleteSeg(x); return; }
    const i = hitSeg(e);
    if (i >= 0) {
      // tap toggles; press and hold (touch) deletes; dragging from it draws a stroke instead
      const d = S.drag = { kind: "tseg", i, a: p, b: p, sx: e.clientX, sy: e.clientY, timer: 0, done: false };
      if (isTouch(e)) d.timer = setTimeout(() => { if (S.drag === d) { d.done = true; S.drag = null; deleteSeg(i); navigator.vibrate?.(12); } }, 550);
      return;
    }
    S.drag = { kind: "tstroke", a: p, b: p, sx: e.clientX, sy: e.clientY };
    return;
  }
  S.drag = { kind: "tbox", a: p, b: p, sx: e.clientX, sy: e.clientY };
}
/** Right-click a candidate: delete it. */
function contextTrace(e) {
  const T = S.trace;
  if (!T || T.phase !== "pick") return;
  const i = hitSeg(e);
  if (i >= 0) deleteSeg(i);
}
/** A drag along an edge (or two taps) → snap to the photo's edge there → a selected candidate. */
function finishStroke(d, e) {
  const T = S.trace;
  if (!T) return;
  if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 12) {
    // a tap on empty photo: first or second end of a two-tap edge
    if (T.tap) { const a = T.tap; T.tap = null; snapStroke(a, d.a); }
    else { T.tap = d.a; T.focus = -1; }
    view.invalidate();
    return;
  }
  T.tap = null;
  snapStroke(d.a, d.b);
}
async function snapStroke(a, b) {
  const T = S.trace, bg = S.layout?.background;
  if (!T || !bg) return;
  const pend = { a, b };
  T.snaps.push(pend); view.invalidate();
  try {
    const V = (T.V ||= await vision());
    const im = await traceImage(V, bg.src);
    if (S.trace !== T) return;
    T.pw = im.pw; T.ph = im.ph;
    const pa = M.layoutToImage(bg, im.pw, im.ph, a), pb = M.layoutToImage(bg, im.pw, im.ph, b);
    // search band ≈ 26 screen px around the stroke, in processing px
    const band = M.clamp(26 / view.scale * im.pw / bg.w, 4, 120);
    const r = await V.runVision("snapSegment", im.img, { a: pa, b: pb, band, detail: T.detail });
    if (S.trace !== T) return;
    T.segs.push({ id: `u${++T.uid}`, a: r.a, b: r.b, score: r.score ?? 1, kind: "roof", selected: true, user: true, snapped: !!r.snapped });
    T.focus = T.segs.length - 1;
    T.plan = null;
    if (!r.snapped) toast("No clear edge there — added your line as drawn", { kind: "info" });
  } catch (err) {
    if (!superseded(err)) { console.warn("snap", err); toast("Couldn't add that edge.", { kind: "warn" }); }
  } finally {
    if (S.trace === T) { T.snaps.splice(T.snaps.indexOf(pend), 1); updateTraceBar(); view.invalidate(); }
  }
}
function deleteSeg(i) {
  const T = S.trace;
  if (!T?.segs[i]) return;
  T.segs.splice(i, 1);
  T.hover = -1; T.focus = -1; T.plan = null;
  updateTraceBar(); view.invalidate();
}
/** Screen position of the small × on the hovered (mouse) or last touched candidate. */
function deleteBtnPos() {
  const T = S.trace;
  const i = T?.hover >= 0 ? T.hover : T?.focus;
  const s = i >= 0 && T.segs[i];
  if (!s) return null;
  const [ax, ay] = segScreen(s.a), [bx, by] = segScreen(s.b);
  const l = Math.hypot(bx - ax, by - ay) || 1;
  let nx = -(by - ay) / l, ny = (bx - ax) / l;
  if (ny > 0) { nx = -nx; ny = -ny; }
  return { i, x: (ax + bx) / 2 + nx * 16 + (bx - ax) / l * 18, y: (ay + by) / 2 + ny * 16 + (by - ay) / l * 18 };
}
function hitDelete(e) {
  const b = deleteBtnPos();
  if (!b) return -1;
  const r = view.canvas.getBoundingClientRect();
  return Math.hypot(e.clientX - r.left - b.x, e.clientY - r.top - b.y) <= (isTouch(e) ? 16 : 10) ? b.i : -1;
}
/** Skip auto-detection: draw the edges by hand (drag along each, they snap). */
async function manualTrace() {
  const T = S.trace, bg = S.layout?.background;
  if (!T || !bg) return;
  try {
    const V = (T.V ||= await vision());
    const im = await traceImage(V, bg.src);
    if (S.trace !== T) return;
    T.pw = im.pw; T.ph = im.ph;
  } catch (e) { console.warn("trace image", e); }
  T.token++; T.phase = "pick"; T.error = null; T.plan = null;
  hideBusy(); renderTraceBar(); fitTraceView(); view.invalidate();
}
function finishTraceBox(d, e) {
  const T = S.trace;
  view.invalidate();
  if (!T || Math.hypot(e.clientX - d.sx, e.clientY - d.sy) < 12) return;   // a tap: nothing to box
  const x0 = Math.min(d.a[0], d.b[0]), y0 = Math.min(d.a[1], d.b[1]);
  T.box = { x: x0, y: y0, w: Math.abs(d.b[0] - d.a[0]), h: Math.abs(d.b[1] - d.a[1]) };
  runTrace();
}
function hoverTrace(e) {
  const T = S.trace;
  if (!T || T.phase !== "pick" || e.pointerType !== "mouse") return;
  const x = hitDelete(e), i = x >= 0 ? x : hitSeg(e);
  if (i !== T.hover) { T.hover = i; view.invalidate(); }
  view.canvas.style.cursor = i >= 0 ? "pointer" : "crosshair";
}
const segScreen = p => view.toScreen(...M.imageToLayout(S.layout.background, S.trace.pw, S.trace.ph, p));
function distToSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
/** Candidate edge under the pointer (generous on touch), -1 if none. */
function hitSeg(e) {
  const T = S.trace;
  if (!T?.segs.length || !S.layout.background) return -1;
  const r = view.canvas.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  let best = -1, bd = isTouch(e) ? 24 : 12;
  T.segs.forEach((s, i) => {
    const [ax, ay] = segScreen(s.a), [bx, by] = segScreen(s.b);
    const d = distToSeg(mx, my, ax, ay, bx, by) - (s.selected ? 0.5 : 0);
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}
function toggleSeg(i) {
  const s = S.trace.segs[i];
  s.selected = !s.selected;
  S.trace.plan = null;
  updateTraceBar(); view.invalidate();
}
function selectAllSegs(on) {
  for (const s of S.trace.segs) s.selected = on;
  S.trace.plan = null;
  updateTraceBar(); view.invalidate();
}

// detection -----------------------------------------------------------
async function traceImage(V, src) {
  if (traceImg?.src === src) return traceImg;
  const { img } = await V.loadImageData(src, 1200);
  return (traceImg = { src, img, pw: img.width, ph: img.height });
}
async function runTrace() {
  const T = S.trace, bg = S.layout?.background;
  if (!T || !bg) return;
  const tok = ++T.token;
  const live = () => S.trace === T && T.token === tok;
  T.phase = "busy"; T.error = null; T.hover = -1;
  renderTraceBar(); showBusy("Finding the roofline…"); view.invalidate();
  try {
    const V = (T.V = await vision());
    const im = await traceImage(V, bg.src);
    if (!live()) return;
    T.pw = im.pw; T.ph = im.ph;
    let box = null;
    if (T.box) {
      const [ax, ay] = M.layoutToImage(bg, im.pw, im.ph, [T.box.x, T.box.y]);
      const [bx, by] = M.layoutToImage(bg, im.pw, im.ph, [T.box.x + T.box.w, T.box.y + T.box.h]);
      const x0 = M.clamp(Math.min(ax, bx), 0, im.pw), y0 = M.clamp(Math.min(ay, by), 0, im.ph);
      const x1 = M.clamp(Math.max(ax, bx), 0, im.pw), y1 = M.clamp(Math.max(ay, by), 0, im.ph);
      if (x1 - x0 < 8 || y1 - y0 < 8) throw Object.assign(new Error("That box is outside the photo."), { user: true });
      box = { x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) };
    }
    const res = await V.runVision("traceRoofline", im.img, { box, detail: T.detail });
    if (!live()) return;
    const mine = T.segs.filter(s => s.user);   // edges drawn by hand survive a new search
    T.segs = (res?.segments || []).filter(s => s && Array.isArray(s.a) && Array.isArray(s.b)).map(s => ({ ...s, selected: s.selected !== false })).concat(mine);
    T.focus = -1; T.tap = null;
    T.phase = T.segs.length ? "pick" : "empty";
  } catch (e) {
    if (!live() || superseded(e)) return;
    console.warn("trace roofline", e);
    T.segs = []; T.phase = "empty"; T.error = e.user ? e.message : "Couldn't analyse the photo.";
  }
  T.plan = null;
  hideBusy();
  renderTraceBar(); fitTraceView(); view.invalidate();
  if (T.phase === "pick" && !matchMedia("(pointer: coarse)").matches) $("#traceBar [data-trace=add]")?.focus({ preventScroll: true });
}
function setTraceDetail(v) {
  const T = S.trace;
  T.detail = Math.round(M.clamp(v, 0.1, 1) * 10) / 10;
  runTrace();
}

// plan: chains → runs -------------------------------------------------
function tracePlan() {
  const T = S.trace;
  if (T.plan) return T.plan;
  const bg = S.layout.background, cid = traceCtrl();
  const sel = T.segs.filter(s => s.selected);
  let chains = sel.length && T.V ? T.V.chainSegments(sel, { joinDist: TRACE_JOIN }) : [];
  chains = chains.map(c => c.map(p => M.imageToLayout(bg, T.pw, T.ph, p)).map(q => [round1(q[0]), round1(q[1])]))
    .filter(c => c.length >= 2 && M.pathLength(c) > 2)
    .sort((p, q) => Math.min(...p.map(v => v[0])) - Math.min(...q.map(v => v[0])));   // numbered left to right
  // a loop comes back to its first point: a closed run instead
  const closed = chains.map(c => c.length > 3 && Math.hypot(c[0][0] - c[c.length - 1][0], c[0][1] - c[c.length - 1][1]) < 1);
  chains = chains.map((c, i) => (closed[i] ? c.slice(0, -1) : c));
  const lens = chains.map((c, i) => M.pathLength(c, closed[i])), len = lens.reduce((a, b) => a + b, 0);
  const spacing = Math.max(1, +S.prefs.traceSpacing || SPACING);
  const bySpacing = chains.map((c, i) => M.suggestCount(c, closed[i], spacing));
  const auto = bySpacing.reduce((a, b) => a + b, 0);
  const counts = S.prefs.traceBy === "total" && T.total > 0 ? M.distributeLeds(lens, Math.min(T.total, M.MAX_LEDS_PER_RUN), 2) : bySpacing;
  const total = counts.reduce((a, b) => a + b, 0);
  const start = T.start ?? nextFree(cid);
  const dots = chains.map((c, i) => M.samplePath(c, closed[i], counts[i]));
  const gap = total > chains.length ? len / Math.max(1, total - chains.length) : spacing;
  return (T.plan = { chains, closed, counts, total, auto, start, cid, dots, gap, selected: sel.length });
}
function addTraceRuns() {
  const T = S.trace;
  if (!T || T.phase !== "pick") return;
  const P = tracePlan();
  if (!P.chains.length) { toast("Select at least one edge first — tap it on the drawing", { kind: "warn" }); return; }
  const used = new Set(S.layout.runs.map(r => r.name));
  let n = 1;
  const nextName = () => { while (used.has(`Roofline ${n}`)) n++; used.add(`Roofline ${n}`); return `Roofline ${n}`; };
  const bulbSize = Math.round(M.clamp(P.gap * 0.8, 3, 16));
  let layout = S.layout, first = null, next = P.start;
  P.chains.forEach((points, i) => {
    const res = M.addRun(layout, { name: nextName(), controllerId: P.cid, start: next, count: P.counts[i], points, closed: P.closed[i], bulbSize });
    layout = res.layout; first ||= res.run; next += P.counts[i];
  });
  if (P.cid) { S.prefs.lastCtrl = P.cid; savePrefs(); }
  setTool("select");
  commit(layout);
  select(first.id);
  const k = P.chains.length;
  toast(`Added ${k} roofline run${k > 1 ? "s" : ""} · ${P.total} LEDs (${P.start}–${next - 1})${P.cid ? ` on ${ctrlName(P.cid)}` : ""}`, { kind: "success", action: { label: "Undo", onClick: undo } });
}

// floating bar ----------------------------------------------------------
function renderTraceBar() {
  const bar = $("#traceBar"), T = S.trace;
  if (!T || T.phase === "busy") {
    if (bar.contains(document.activeElement)) view.canvas.focus({ preventScroll: true });
    bar.hidden = true; bar.innerHTML = ""; return;
  }
  bar.hidden = false; bar.innerHTML = ""; bar.dataset.phase = T.phase;
  const btn = (label, fn, cls = "btn-subtle", attrs = {}) => { const b = h("button", { class: `btn btn-sm ${cls}`, type: "button", ...attrs }, label); b.onclick = fn; return b; };
  const cancel = btn("Cancel", () => setTool("select"), "btn-ghost", { "data-trace": "cancel" });
  if (T.phase !== "pick") {
    const empty = T.phase === "empty";
    bar.append(h("div", { class: "lp-trace-msg", role: empty ? "alert" : null, html: empty
      ? `${icon("warning")}<span>${esc(T.error || "No roof edges found here.")} Try a tighter box around the roof, or more detail.</span>`
      : `${icon("trace")}<span>Drag a box around the roof, or</span>` }));
    const acts = h("div", { class: "lp-trace-acts" });
    acts.append(btn(empty && !T.box ? "Try again" : "Use the whole photo", () => { T.box = null; runTrace(); }, empty ? "btn-subtle" : "btn-primary", { "data-trace": "whole" }));
    if (empty && T.detail < 1) acts.append(btn("More detail", () => setTraceDetail(T.detail + 0.2), "btn-subtle", { "data-trace": "more" }));
    acts.append(btn("Draw edges", manualTrace, "btn-subtle", { "data-trace": "manual", title: "Drag along each roof edge yourself — it snaps to the photo" }));
    acts.append(cancel);
    bar.append(acts);
    return;
  }
  // pick: which edges, how many LEDs, where they start
  const head = h("div", { class: "lp-trace-head" });
  head.append(h("span", { class: "lp-trace-count", id: "traceCount", "aria-live": "polite" }));
  const all = btn("All", () => selectAllSegs(true), "btn-ghost btn-xs", { "data-trace": "all" });
  const none = btn("None", () => selectAllSegs(false), "btn-ghost btn-xs", { "data-trace": "none" });
  const minus = h("button", { class: "icon-btn icon-btn-sm ghost", type: "button", "aria-label": "Less detail (search again)", "data-tip": "Less detail", "data-trace": "less", html: icon("minus") });
  const plus = h("button", { class: "icon-btn icon-btn-sm ghost", type: "button", "aria-label": "More detail (search again)", "data-tip": "More detail", "data-trace": "more", html: icon("plus") });
  minus.disabled = T.detail <= 0.1; plus.disabled = T.detail >= 1;
  minus.onclick = () => setTraceDetail(T.detail - 0.1); plus.onclick = () => setTraceDetail(T.detail + 0.1);
  head.append(h("span", { class: "lp-trace-sel" }, all, none),
    h("span", { class: "lp-trace-detail", role: "group", "aria-label": "Detail" }, h("span", {}, "Detail"), minus, h("output", { class: "tnum", id: "traceDetail" }, String(Math.round(T.detail * 10))), plus));
  const rebox = h("button", { class: "icon-btn icon-btn-sm ghost", type: "button", "aria-label": "Box the roof again", "data-tip": "New box", "data-trace": "rebox", html: icon("trace") });
  rebox.onclick = () => { T.phase = "box"; T.tap = null; T.focus = -1; T.hover = -1; renderTraceBar(); view.invalidate(); };
  head.append(rebox);
  bar.append(head);
  bar.append(h("div", { class: "lp-trace-hint", id: "traceHint" }, `${isPhone() ? "Tap" : "Click"} edges to toggle · drag along a roof edge to add one`));

  const opts = h("div", { class: "lp-trace-opts" });
  const lab = (text, el) => { const id = el.id || (el.id = "t" + Math.random().toString(36).slice(2, 8)); return h("div", { class: "lp-trace-f" }, h("label", { for: id }, text), el); };
  const cs = ctrlSelect(traceCtrl(), v => { T.cid = v; T.start = null; T.plan = null; updateTraceBar(); }, { allowNone: !S.controllers.length });
  cs.classList.add("select-sm"); cs.dataset.trace = "ctrl";
  opts.append(lab("Controller", cs));
  const by = h("div", { class: "segmented lp-trace-by", role: "radiogroup", "aria-label": "LEDs by" });
  const amount = h("input", { class: "input input-sm tnum", type: "number", min: "1", inputmode: "numeric", "data-trace": "amount" });
  const amountF = lab("", amount);
  const setBy = v => {
    S.prefs.traceBy = v; savePrefs(); T.plan = null;
    for (const b of by.children) b.setAttribute("aria-checked", String(b.dataset.v === v));
    updateTraceBar(true);
  };
  for (const [v, label] of [["spacing", "Spacing"], ["total", "Total LEDs"]]) {
    const b = h("button", { type: "button", role: "radio", "data-v": v, "aria-checked": String(S.prefs.traceBy === v) }, label);
    b.onclick = () => setBy(v);
    by.append(b);
  }
  by.addEventListener("keydown", e => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); const v = S.prefs.traceBy === "total" ? "spacing" : "total"; setBy(v); by.querySelector(`[data-v=${v}]`).focus(); } });
  amount.addEventListener("input", () => {
    const v = +amount.value;
    if (!(v > 0)) return;
    if (S.prefs.traceBy === "total") T.total = Math.round(v); else { S.prefs.traceSpacing = v; savePrefs(); }
    T.plan = null; updateTraceBar();
  });
  const start = h("input", { class: "input input-sm tnum", type: "number", min: "0", max: "65535", inputmode: "numeric", "data-trace": "start" });
  start.addEventListener("input", () => { if (start.value !== "" && +start.value >= 0) { T.start = Math.round(+start.value); T.plan = null; updateTraceBar(); } });
  opts.append(h("div", { class: "lp-trace-f" }, h("span", { class: "lp-trace-l" }, "LEDs"), by), amountF, lab("First LED", start));
  for (const i of [amount, start]) i.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); addTraceRuns(); } });
  bar.append(opts);

  // options fold away (phones: folded by default, so the drawing stays visible)
  const open = S.prefs.traceOpts ?? !isPhone();
  opts.hidden = !open; opts.id = "traceOpts";
  const more = h("button", { class: "icon-btn icon-btn-sm ghost", type: "button", "aria-label": "LED options", "aria-controls": "traceOpts", "aria-expanded": String(open), "data-tip": "LED options", "data-trace": "opts", html: icon("settings") });
  more.onclick = () => { opts.hidden = !opts.hidden; more.setAttribute("aria-expanded", String(!opts.hidden)); S.prefs.traceOpts = !opts.hidden; savePrefs(); fitTraceView(); };
  const add = btn("Add as runs", addTraceRuns, "btn-primary", { "data-trace": "add" });
  bar.append(h("div", { class: "lp-trace-foot" }, h("span", { class: "lp-trace-sum", id: "traceSum" }), more, cancel, add));
  updateTraceBar(true);
}
/** Keep the photo in view above the trace bar (it covers the bottom of the drawing). */
function fitTraceView() {
  const bg = S.layout?.background, bar = $("#traceBar");
  if (!bg || !S.trace || bar.hidden) return;
  const st = view.canvas.getBoundingClientRect(), top = st.top, bottom = Math.min(st.bottom, bar.getBoundingClientRect().top - 8);
  const pad = 16, availW = st.width - pad * 2, availH = bottom - top - pad * 2;
  if (availH < 80) return;
  const [x0, y0] = view.toScreen(bg.x, bg.y), [x1, y1] = view.toScreen(bg.x + bg.w, bg.y + bg.h);
  if (x0 >= -1 && x1 <= st.width + 1 && y0 >= -1 && y1 <= bottom - top + 1) return;   // already all visible
  const scale = Math.min(availW / bg.w, availH / bg.h);
  view.setView({ scale, tx: pad + (availW - bg.w * scale) / 2 - bg.x * scale, ty: pad + (availH - bg.h * scale) / 2 - bg.y * scale });
  updateZoom();
}
/** Refresh the bar's numbers without rebuilding it (keeps typing in its fields). */
function updateTraceBar(fields = false) {
  const T = S.trace, bar = $("#traceBar");
  if (!T || T.phase !== "pick" || bar.hidden) return;
  const P = tracePlan();
  bar.querySelector("#traceCount").innerHTML = `<b>${P.selected}</b> of ${T.segs.length} edge${T.segs.length === 1 ? "" : "s"}<span class="lp-hide-sm"> selected</span>`;
  bar.querySelector("#traceSum").innerHTML = P.chains.length
    ? `<b>${P.total}</b> LEDs · <b>${P.chains.length}</b> run${P.chains.length > 1 ? "s" : ""}<span class="lp-hide-sm"> · ${P.start}–${P.start + P.total - 1}</span>`
    : "No edges selected yet";
  bar.querySelector("[data-trace=add]").disabled = !P.chains.length;
  const amount = bar.querySelector("[data-trace=amount]"), start = bar.querySelector("[data-trace=start]");
  const lbl = amount.closest(".lp-trace-f").querySelector("label");
  const total = S.prefs.traceBy === "total";
  lbl.textContent = total ? "Total" : "Every";
  amount.title = total ? "LEDs shared by the runs, by length" : "Distance between LEDs, in drawing units";
  amount.setAttribute("aria-label", total ? "Total LED count" : "LED spacing (drawing units)");
  if (fields || document.activeElement !== amount) amount.value = String(total ? (T.total || P.auto) : (+S.prefs.traceSpacing || SPACING));
  if (fields || document.activeElement !== start) start.value = String(P.start);
}

// drawing ---------------------------------------------------------------
function drawTrace(ctx, v) {
  const T = S.trace, bg = S.layout.background;
  if (!T || !bg) return;
  const accent = "#6aa8ff", sc = v.scale;
  const d = S.drag?.kind === "tbox" ? S.drag : null;
  const box = d ? { x: Math.min(d.a[0], d.b[0]), y: Math.min(d.a[1], d.b[1]), w: Math.abs(d.b[0] - d.a[0]), h: Math.abs(d.b[1] - d.a[1]) } : T.box;
  const [px0, py0] = v.toScreen(bg.x, bg.y), pw = bg.w * sc, ph = bg.h * sc;
  ctx.save();
  // veil the photo: lightly while picking (the candidates pop), more outside the box
  ctx.fillStyle = "#0a0c10";
  if (T.phase === "pick" || T.phase === "busy") { ctx.globalAlpha = 0.42; ctx.fillRect(px0, py0, pw, ph); }
  if (box) {
    const [x, y] = v.toScreen(box.x, box.y);
    ctx.globalAlpha = 0.38;
    ctx.beginPath(); ctx.rect(px0, py0, pw, ph); ctx.rect(x, y, box.w * sc, box.h * sc); ctx.fill("evenodd");
    ctx.globalAlpha = 1;
    ctx.strokeStyle = "#ffffffd9"; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
    ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(box.w * sc), Math.round(box.h * sc));
    ctx.setLineDash([]);
    ctx.fillStyle = accent;
    for (const [cx, cy] of [[x, y], [x + box.w * sc, y], [x, y + box.h * sc], [x + box.w * sc, y + box.h * sc]]) ctx.fillRect(cx - 3, cy - 3, 6, 6);
    if (d) tooltip(ctx, x + box.w * sc / 2, y + box.h * sc + 24, "Release to find the roofline");
  }
  ctx.globalAlpha = 1;
  if (T.phase === "pick" && T.segs.length) {
    const P = tracePlan();
    const line = s => { const [ax, ay] = segScreen(s.a), [bx, by] = segScreen(s.b); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); };
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    // not selected: dim, dashed
    ctx.beginPath(); for (const s of T.segs) if (!s.selected) line(s);
    ctx.strokeStyle = "#0a0c10b3"; ctx.lineWidth = 4; ctx.stroke();
    ctx.setLineDash([6, 5]); ctx.strokeStyle = "#aab3c4b3"; ctx.lineWidth = 1.6; ctx.stroke(); ctx.setLineDash([]);
    // selected: accent with a glow and a bright core
    ctx.beginPath(); for (const s of T.segs) if (s.selected) line(s);
    ctx.shadowColor = accent; ctx.shadowBlur = 14; ctx.strokeStyle = accent; ctx.lineWidth = 4; ctx.stroke();
    ctx.shadowBlur = 0; ctx.strokeStyle = "#e3eeff"; ctx.lineWidth = 1.4; ctx.stroke();
    // where the LEDs will go
    ctx.fillStyle = "#ffe0a3";
    ctx.beginPath();
    for (const pts of P.dots) for (let k = 0; k < pts.length; k += 2) {
      const [x, y] = v.toScreen(pts[k], pts[k + 1]);
      ctx.moveTo(x + 2, y); ctx.arc(x, y, 2, 0, 6.2832);
    }
    ctx.fill();
    // handles on the selected edges' ends
    for (const s of T.segs) if (s.selected) { handle(ctx, ...segScreen(s.a), false, 3.5); handle(ctx, ...segScreen(s.b), false, 3.5); }
    // first LED of each run: its number
    P.chains.forEach((c, i) => {
      const [x, y] = v.toScreen(...c[0]);
      const first = P.start + P.counts.slice(0, i).reduce((a, b) => a + b, 0);
      tooltip(ctx, x, y - 12, `${i + 1} · LED ${first}`);
    });
    const hs = T.segs[T.hover];
    if (hs) {
      ctx.beginPath(); line(hs);
      ctx.strokeStyle = hs.selected ? "#ffffff" : "#cfe2ff"; ctx.lineWidth = hs.selected ? 2 : 2.5; ctx.stroke();
      const [ax, ay] = segScreen(hs.a), [bx, by] = segScreen(hs.b);
      tooltip(ctx, (ax + bx) / 2, Math.max(ay, by) + 22, `${isPhone() ? "Tap" : "Click"} to ${hs.selected ? "leave out" : "add"} · ${isPhone() ? "hold" : "right-click"} to delete`);
    }
  }
  if (T.phase === "pick") {
    // the stroke being drawn and strokes waiting for their snap
    const st = S.drag?.kind === "tstroke" ? S.drag : null;
    const strokes = T.snaps.slice();
    if (st && Math.hypot(st.b[0] - st.a[0], st.b[1] - st.a[1]) * sc > 4) strokes.push(st);
    ctx.lineCap = "round";
    for (const s of strokes) {
      const [ax, ay] = v.toScreen(...s.a), [bx, by] = v.toScreen(...s.b);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
      ctx.strokeStyle = "#6aa8ff33"; ctx.lineWidth = 40; ctx.stroke();           // the search band
      ctx.setLineDash([7, 5]); ctx.strokeStyle = "#ffffffe6"; ctx.lineWidth = 2; ctx.stroke(); ctx.setLineDash([]);
    }
    if (st) { const [bx, by] = v.toScreen(...st.b); tooltip(ctx, bx, by - 22, "Release to snap to the edge"); }
    if (T.tap) {
      const [x, y] = v.toScreen(...T.tap);
      handle(ctx, x, y, true, 5);
      tooltip(ctx, x, y - 18, `${isPhone() ? "Tap" : "Click"} the edge's other end`);
    }
    const xb = deleteBtnPos();
    if (xb && !st) {
      ctx.beginPath(); ctx.arc(xb.x, xb.y, 9, 0, 6.2832);
      ctx.fillStyle = "#1b1f27f2"; ctx.fill(); ctx.strokeStyle = "#ff8a80"; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(xb.x - 3.5, xb.y - 3.5); ctx.lineTo(xb.x + 3.5, xb.y + 3.5); ctx.moveTo(xb.x + 3.5, xb.y - 3.5); ctx.lineTo(xb.x - 3.5, xb.y + 3.5);
      ctx.strokeStyle = "#ffd2cc"; ctx.lineWidth = 1.6; ctx.stroke();
    }
  }
  ctx.restore();
}

// busy overlay (on the drawing; never blocks input) ---------------------------
function showBusy(text) { const b = $("#busy"); b.querySelector("[data-text]").textContent = text; b.hidden = false; }
function hideBusy() { $("#busy").hidden = true; }

// ------------------------------------------------------------ panel
const TABS = ["runs", "sections", "all", "layout"];
function setTab(tab) {
  if (!TABS.includes(tab)) tab = "runs";
  S.prefs.tab = tab; savePrefs();
  for (const t of TABS) {
    $(`#tab-${t}`).setAttribute("aria-selected", String(t === tab));
    $(`#tab-${t}`).tabIndex = t === tab ? 0 : -1;
    $(`#pane-${t}`).hidden = t !== tab;
  }
  rebuildDesignColors(); view?.invalidate();
  renderPanel();
}
function renderAll() { renderLayoutSelect(); renderPanel(); renderUndo(); renderEmpty(); renderHint(); renderModebar(); syncTools(); }
// The panel is rebuilt on every change (including each keystroke in a field),
// so keep the field being typed in focused, with its cursor where it was.
// Otherwise the rest of the typing goes to the page and triggers tool
// shortcuts (Backspace would delete the run).
function renderPanel() {
  const a = document.activeElement, fkey = a?.dataset?.fkey, panel = a?.closest?.(".lp-panel");
  let sel = null; try { sel = fkey && panel ? [a.selectionStart, a.selectionEnd, a.selectionDirection] : null; } catch {}
  const rkey = panel && !fkey ? a.dataset?.rkey : null;   // buttons: focus their fresh copy
  renderPanelNow();
  if (rkey) document.querySelector(`#panel [data-rkey="${CSS.escape(rkey)}"]`)?.focus({ preventScroll: true });
  if (!fkey || !panel) return;
  // put the very element back in place of its fresh copy: it keeps its
  // value, cursor and selection (number fields can't have them set by script)
  const el = document.querySelector(`[data-fkey="${CSS.escape(fkey)}"]`);
  if (!el || el === a) return;
  a.id = el.id;                         // the new label points at this id
  el.replaceWith(a);
  a.focus({ preventScroll: true });
  if (sel && sel[0] != null) try { a.setSelectionRange(sel[0], sel[1], sel[2]); } catch {}
}
function renderPanelNow() {
  if (!S.layout) { $("#runList").innerHTML = ""; $("#runProps").innerHTML = ""; $("#sectionsPane").innerHTML = ""; $("#layoutPane").innerHTML = ""; $("#allPane").innerHTML = ""; return; }
  const sc = S.layout.sections.length; $("#secCount").textContent = sc || ""; $("#secCount").hidden = !sc;
  if (S.prefs.tab === "runs") { renderRunList(); renderRunProps(); }
  else if (S.prefs.tab === "sections") renderSections();
  else if (S.prefs.tab === "all") renderAllPane();
  else renderLayoutPane();
}

function renderLayoutSelect() {
  const sel = $("#layoutSel");
  const cur = S.layout?.id;
  sel.innerHTML = "";
  for (const l of S.list) sel.append(h("option", { value: l.id }, l.id === cur ? S.layout.name : l.name));
  if (!S.list.length) sel.append(h("option", { value: "" }, "No layouts yet"));
  sel.value = cur || "";
  sel.disabled = !S.list.length;
}

function renderEmpty() {
  const e = $("#empty");
  if (S.layout) { e.hidden = true; return; }
  e.hidden = false;
  e.innerHTML = "";
  const card = h("div", { class: "lp-empty-card" });
  card.innerHTML = `<div class="lp-hero" aria-hidden="true">${["#ff5a5a", "#ffb84d", "#ffe26a", "#5cf08d", "#4fd1ff", "#6a8bff", "#c46bff"].map(c => `<i style="--c:${c}"></i>`).join("")}</div>
    <h2>Draw your lights</h2><p>Trace a roofline, a tree, a window or a matrix, place the bulbs, and map them to your controllers.</p>`;
  const grid = h("div", { class: "lp-templates" });
  for (const t of [...TEMPLATES, BLANK]) {
    const b = h("button", { class: "lp-tpl", type: "button", html: `${templateSvg(t)}<b>${esc(t.name)}</b><span>${esc(t.hint)}</span>` });
    b.onclick = () => openNewDialog(t.id);
    grid.append(b);
  }
  card.append(grid);
  e.append(card);
}

function field(label, input, hint) {
  const id = input.id || (input.id = "f" + Math.random().toString(36).slice(2, 8));
  if (input.matches?.("input, textarea, select") && !input.dataset.fkey) input.dataset.fkey = "field:" + (S.prefs.tab || "") + ":" + (S.runId || "") + ":" + label;
  const f = h("div", { class: "field" }, h("label", { class: "field-label", for: id }, label), input);
  if (hint) f.append(h("div", { class: "field-hint" }, hint));
  return f;
}
function numInput(value, { min = 0, max = 99999, step = 1, onInput, onChange } = {}) {
  const i = h("input", { type: "number", class: "input tnum", value: String(value), min: String(min), max: String(max), step: String(step), inputmode: "numeric" });
  if (onInput) i.addEventListener("input", () => { if (i.value !== "" && i.checkValidity()) onInput(+i.value); });
  if (onChange) i.addEventListener("change", () => onChange(+i.value));
  return i;
}
function switchRow(label, checked, onChange, sub) {
  const id = "s" + Math.random().toString(36).slice(2, 8);
  const sw = h("input", { type: "checkbox", class: "switch", role: "switch", id, checked: !!checked });
  sw.onchange = () => onChange(sw.checked);
  return h("label", { class: "lp-switchrow", for: id }, h("span", {}, label, sub ? h("small", {}, sub) : null), sw);
}
function ctrlSelect(value, onChange, { allowNone = true } = {}) {
  const s = h("select", { class: "select" });
  if (allowNone || !S.controllers.length) s.append(h("option", { value: "" }, S.controllers.length ? "— none —" : "No controllers (add one in Settings)"));
  for (const c of S.controllers) s.append(h("option", { value: c.id }, c.name));
  if (value && !ctrl(value)) s.append(h("option", { value }, "Removed controller"));
  s.value = value || "";
  s.onchange = () => onChange(s.value);
  return s;
}

function renderRunList() {
  const box = $("#runList");
  const L = S.layout;
  box.innerHTML = "";
  const head = h("div", { class: "lp-h" }, h("span", { class: "px-label" }, `Runs · ${L.runs.length}`));
  const add = h("button", { class: "btn btn-xs btn-subtle", type: "button", html: `${icon("plus")} Shape` });
  add.onclick = () => { setTab("layout"); setTimeout(() => $("#addShapes")?.scrollIntoView({ block: "nearest" }), 30); };
  head.append(add);
  box.append(head);
  box.append(totalsBox(M.layoutControllers(L)));
  if (!L.runs.length) {
    box.append(h("p", { class: "dim small" }, "Nothing drawn yet. Pick a tool on the left (or add a shape) and draw where your lights are."));
    return;
  }
  L.runs.forEach(r => {
    const c = ctrl(r.controllerId);
    const b = h("button", { class: "lp-run", type: "button", "aria-current": String(r.id === S.runId), style: `--c:${c?.color || "#5d6574"}` });
    b.innerHTML = `<i class="lp-run-dot"></i><span class="lp-run-name">${esc(r.name)}</span><span class="lp-run-meta">${r.count ? `${r.start}–${r.start + r.count - 1}` : "0 LEDs"} · ${esc(c?.name || "—")}</span>`;
    b.onclick = () => { select(r.id === S.runId ? null : r.id); };
    b.ondblclick = () => { const p = M.layoutBounds({ ...L, runs: [r], background: null }); void p; view.fit(); };
    box.append(b);
  });
}

function renderRunProps() {
  const box = $("#runProps");
  const r = selRun();
  box.innerHTML = "";
  if (!r) {
    if (S.layout.runs.length) box.append(h("p", { class: "dim small" }, "Select a run on the drawing or in the list to edit it."));
    return;
  }
  const up = (patch, key) => commit(M.updateRun(S.layout, r.id, patch), key ? `${r.id}:${key}` : null);
  box.append(h("div", { class: "lp-divider" }));
  const name = h("input", { class: "input", type: "text", value: r.name, maxlength: "80", autocomplete: "off" });
  name.addEventListener("input", () => up({ name: name.value || r.name }, "name"));
  box.append(field("Name", name));
  const cs = ctrlSelect(r.controllerId, v => {
    S.prefs.lastCtrl = v; savePrefs();
    // on another controller the run continues from that controller's next free light
    const st = v ? nextFree(v, r.id) : r.start;
    up({ controllerId: v, start: st });
    if (v && st !== r.start) toast(`Now LEDs ${st}–${st + Math.max(1, r.count) - 1}: the next free lights on ${ctrlName(v)}`, { action: { label: "Undo", onClick: undo } });
  });
  box.append(field("Controller", cs));
  const g2 = h("div", { class: "lp-grid2" });
  const start = numInput(r.start, { min: 0, max: 65535, onInput: v => up({ start: v }, "start") });
  const count = numInput(r.count, { min: 0, max: M.MAX_LEDS_PER_RUN, onInput: v => up({ count: v }, "count") });
  g2.append(field("First LED", start), field("LED count", count));
  box.append(g2);
  // summary
  const len = r.shape === "path" && !r.bulbs ? M.pathLength(r.points, r.closed) : 0;
  const sum = h("div", { class: "lp-summary" });
  const ledN = ledCountOf(r.controllerId);
  sum.innerHTML = r.count
    ? `LEDs <b>${r.start}–${r.start + r.count - 1}</b> on <b>${esc(ctrlName(r.controllerId))}</b>${ledN ? ` <span class="${r.start + r.count > ledN ? "warn" : ""}">(${ledN} configured)</span>` : ""}${len && r.count > 1 ? ` · ${(len / (r.closed ? r.count : r.count - 1)).toFixed(1)} apart` : ""}${r.skip.length ? ` · <b>${r.skip.length}</b> hidden` : ""}`
    : "No LEDs in this run.";
  box.append(sum);
  const nf = nextFree(r.controllerId, r.id);
  const ov = M.overlapsWith(allLayouts(), r);
  if (ov.length) {
    const w = h("div", { class: "lp-overlap", role: "note" });
    w.innerHTML = `${icon("warning")}<div><div>${ov.slice(0, 4).map(o => `LEDs <b>${o.a}–${o.b - 1}</b> are also <b>${esc(o.runName)}</b>${o.layoutId === S.layout.id ? "" : ` in <b>${esc(o.layoutName)}</b>`}`).join("<br>")}${ov.length > 4 ? `<br>…and ${ov.length - 4} more` : ""}</div>
      <div class="dim xs">Fine if they're the same lights drawn in another view. Otherwise continue from the next free light.</div></div>`;
    box.append(w);
  }
  if (r.controllerId && nf !== r.start) {
    const b = h("button", { class: "btn btn-xs btn-subtle", type: "button", "data-tip": `The first LED after every run on ${ctrlName(r.controllerId)}, in all layouts`, "data-tip-pos": "start", "data-tip-wrap": "" }, `Continue from next free light (${nf})`);
    b.onclick = () => up({ start: nf });
    box.append(b);
  }
  box.append(switchRow("Reverse", r.reverse, v => up({ reverse: v }), "LED 0 at the other end"));
  if (r.shape === "path" && !r.bulbs) box.append(switchRow("Closed shape", r.closed, v => up({ closed: v }), "Last point connects to the first"));
  // bulb size
  const sz = h("input", { type: "range", class: "slider", min: "2", max: "48", step: "1", value: String(Math.round(r.bulbSize)), "aria-label": "Bulb size" });
  const out = h("output", {}, String(Math.round(r.bulbSize)));
  sz.addEventListener("input", () => { out.textContent = sz.value; up({ bulbSize: +sz.value }, "size"); });
  box.append(h("div", { class: "field" }, h("span", { class: "field-label" }, "Bulb size"), h("div", { class: "lp-range-row" }, sz, out)));
  sz.style.setProperty("--fill", ((r.bulbSize - 2) / 46) * 100 + "%");
  if (r.shape === "matrix") {
    const m = r.matrix, upm = (p, k) => up({ matrix: { ...m, ...p } }, k);
    const g3 = h("div", { class: "lp-grid2" });
    g3.append(field("Columns", numInput(m.cols, { min: 1, max: 512, onInput: v => up({ matrix: { ...m, cols: v }, count: v * m.rows }, "cols") })),
      field("Rows", numInput(m.rows, { min: 1, max: 512, onInput: v => up({ matrix: { ...m, rows: v }, count: v * m.cols }, "rows") })));
    box.append(g3);
    box.append(switchRow("Serpentine", m.serpentine, v => upm({ serpentine: v }), "Every other row runs backwards"));
    box.append(switchRow("Vertical", m.vertical, v => upm({ vertical: v }), "Wired in columns"));
    const og = h("div", { class: "lp-origin", role: "radiogroup", "aria-label": "First LED corner" });
    for (const [o, label] of [["tl", "Top left"], ["tr", "Top right"], ["bl", "Bottom left"], ["br", "Bottom right"]]) {
      const b = h("button", { type: "button", "aria-pressed": String(m.origin === o), "aria-label": label, title: label, html: "<i></i>" });
      b.onclick = () => upm({ origin: o });
      og.append(b);
    }
    box.append(h("div", { class: "lp-switchrow" }, h("span", {}, "First LED", h("small", {}, "Corner where the data wire enters")), og));
  }
  if (r.shape === "path") {
    if (r.bulbs) {
      box.append(h("div", { class: "lp-summary", html: `<b>${r.bulbs.length}</b> bulbs placed by hand. Drag them to adjust; the <b>Place bulbs</b> tool adds more.` }));
      if (r.bulbs.length >= 2) {
        const b = h("button", { class: "btn btn-sm btn-subtle", type: "button" }, "Back to even spacing");
        b.onclick = () => up({ points: r.bulbs, bulbs: null, closed: false });
        box.append(b);
      }
    } else if (r.points.length) {
      const b = h("button", { class: "btn btn-sm btn-subtle", type: "button" }, "Adjust bulbs one by one");
      b.title = "Freezes the current positions so each bulb can be dragged";
      b.onclick = () => up(M.runToExplicitBulbs(r));
      const fitb = h("button", { class: "btn btn-sm btn-subtle", type: "button" }, "Count from length");
      fitb.title = `About ${SPACING} units apart`;
      fitb.onclick = () => up({ count: M.suggestCount(r.points, r.closed, SPACING) });
      box.append(h("div", { class: "lp-actions" }, fitb, b));
    }
  }
  if (r.skip.length) {
    const b = h("button", { class: "btn btn-sm btn-ghost", type: "button" }, `Show ${r.skip.length} hidden LED${r.skip.length > 1 ? "s" : ""}`);
    b.onclick = () => up({ skip: [] });
    box.append(b);
  }
  if (S.vertex >= 0 && r.shape === "path" && !r.bulbs && r.points.length > 2) {
    const b = h("button", { class: "btn btn-sm btn-ghost", type: "button" }, `Delete point ${S.vertex + 1}`);
    b.onclick = () => { up(M.deletePoint(r, S.vertex)); S.vertex = -1; };
    box.append(b);
  }
  box.append(h("div", { class: "lp-divider" }));
  const acts = h("div", { class: "lp-actions" });
  const mk = (label, fn, cls = "btn-subtle") => { const b = h("button", { class: `btn btn-sm ${cls}`, type: "button" }, label); b.onclick = fn; acts.append(b); };
  const ik = "run:" + r.id, ion = identOn(ik);
  const ib = h("button", { class: `btn btn-sm ${ion ? "btn-primary" : "btn-subtle"}`, type: "button", "aria-pressed": String(ion), "data-tip": ion ? "Restore the lights" : IDENT_TIP, "data-tip-pos": "start", "data-tip-wrap": "", html: `${icon("identify")} ${ion ? "Stop identifying" : "Identify"}` });
  ib.disabled = !r.count || !r.controllerId;
  ib.onclick = () => identifyRanges(r.controllerId, [[r.start, r.start + r.count]], ik, r.name);
  acts.append(ib);
  mk("Make section", () => sectionFromRun(r));
  mk("Split into sections…", () => splitRunSections(r));
  mk("Duplicate", () => { const d = M.duplicateRun(S.layout, r.id, 24, 24); commit(d.layout); select(d.run.id); });
  mk("↑", () => commit(M.moveRunOrder(S.layout, r.id, -1)));
  mk("↓", () => commit(M.moveRunOrder(S.layout, r.id, 1)));
  mk("Delete", () => deleteRun(r.id), "btn-danger");
  acts.querySelectorAll("button").forEach(b => { if (b.textContent === "↑") b.setAttribute("aria-label", "Move up"); if (b.textContent === "↓") b.setAttribute("aria-label", "Move down"); });
  box.append(acts);
}
function deleteRun(id) {
  const r = S.layout.runs.find(x => x.id === id); if (!r) return;
  commit(M.removeRun(S.layout, id)); select(null);
  toast(`Deleted “${r.name}”`, { action: { label: "Undo", onClick: undo } });
}

const nextSectionColor = (L = S.layout) => M.SECTION_COLORS[L.sections.length % M.SECTION_COLORS.length];
function sectionFromRun(r) {
  if (!r?.count || !r.controllerId) { toast("Give the run a controller and some LEDs first", { kind: "warn" }); return; }
  const { layout } = M.addSection(S.layout, { name: r.name, controllerId: r.controllerId, ranges: [[r.start, r.start + r.count]], color: nextSectionColor() });
  commit(layout);
  toast(`Section “${r.name}” made from the run`, { kind: "success", action: { label: "Undo", onClick: undo } });
}
async function splitRunSections(r) {
  if (!r?.count || !r.controllerId) { toast("Give the run a controller and some LEDs first", { kind: "warn" }); return; }
  const v = await promptDialog({ title: `Split “${r.name}” into sections`, message: `Its ${r.count} LEDs (${r.start}–${r.start + r.count - 1}) are divided into equal parts, each its own section. Rename them afterwards.`, label: "How many sections", value: "2", confirmLabel: "Split" });
  const n = Math.round(+v);
  if (!v || !Number.isFinite(n) || n < 1) return;
  let layout = S.layout;
  M.splitRange(r.start, r.start + r.count, n).forEach((rg, k, all) => {
    layout = M.addSection(layout, { name: all.length > 1 ? `${r.name} ${k + 1}` : r.name, controllerId: r.controllerId, ranges: [rg], color: nextSectionColor(layout) }).layout;
  });
  commit(layout);
  setTab("sections");
  toast(`${Math.min(n, r.count)} sections made from “${r.name}”`, { kind: "success", action: { label: "Undo", onClick: undo } });
}

// sections ----------------------------------------------------------
function renderSections() {
  const box = $("#sectionsPane");
  const L = S.layout, g = geom();
  box.innerHTML = "";
  const wrap = h("div", { class: "stack" });
  // selection card
  if (S.sel.size) {
    const groups = M.bulbsToRanges(g, [...S.sel]);
    const card = h("div", { class: "lp-sel-card" });
    card.append(h("div", { html: `<b>${S.sel.size}</b> bulb${S.sel.size > 1 ? "s" : ""} selected <span class="dim small">· ${groups.map(x => `${esc(ctrlName(x.controllerId))}: ${M.formatRanges(x.ranges)}`).join(" · ")}</span>` }));
    const acts = h("div", { class: "lp-actions" });
    const nb = h("button", { class: "btn btn-sm btn-primary", type: "button" }, "New section");
    nb.onclick = () => {
      let layout = S.layout;
      const n = layout.sections.length;
      groups.forEach((x, k) => { layout = M.addSection(layout, { name: `Section ${n + k + 1}${groups.length > 1 ? ` (${ctrlName(x.controllerId)})` : ""}`, controllerId: x.controllerId, ranges: x.ranges, color: M.SECTION_COLORS[(n + k) % M.SECTION_COLORS.length] }).layout; });
      S.sel.clear(); commit(layout);
    };
    acts.append(nb);
    const same = L.sections.filter(s => groups.length === 1 && s.controllerId === groups[0].controllerId);
    if (same.length) {
      const sel = h("select", { class: "select select-sm", "aria-label": "Add to section" }, h("option", { value: "" }, "Add to…"), ...same.map(s => h("option", { value: s.id }, s.name)));
      sel.onchange = () => { const s = L.sections.find(x => x.id === sel.value); if (!s) return; commit(M.updateSection(L, s.id, { ranges: M.mergeRanges([...s.ranges, ...groups[0].ranges]) })); S.sel.clear(); renderPanel(); view.invalidate(); };
      acts.append(sel);
    }
    const rm = L.sections.filter(s => groups.some(x => x.controllerId === s.controllerId));
    if (rm.length) {
      const b = h("button", { class: "btn btn-sm btn-subtle", type: "button" }, "Remove from sections");
      b.onclick = () => {
        let layout = S.layout;
        for (const s of rm) {
          const leds = new Set(groups.filter(x => x.controllerId === s.controllerId).flatMap(x => M.rangesToLeds(x.ranges)));
          layout = M.updateSection(layout, s.id, { ranges: M.ledsToRanges(M.rangesToLeds(s.ranges).filter(v => !leds.has(v))) });
        }
        commit(layout); S.sel.clear(); renderPanel(); view.invalidate();
      };
      acts.append(b);
    }
    const clr = h("button", { class: "btn btn-sm btn-ghost", type: "button" }, "Clear");
    clr.onclick = () => { S.sel.clear(); renderPanel(); view.invalidate(); };
    acts.append(clr);
    card.append(acts);
    wrap.append(card);
  } else {
    const p = h("p", { class: "dim small", html: `Sections are named parts of your lights (e.g. “Left gable”, “Garage”). Select bulbs with the <b>lasso</b> ${icon("lasso")} or type LED ranges. They can become WLED segments.` });
    wrap.append(p);
  }
  // quick: a whole run as a section, or a run split into equal sections
  const runsWithLeds = L.runs.filter(r => r.count && r.controllerId);
  if (runsWithLeds.length) {
    const rs = h("select", { class: "select select-sm", "aria-label": "Run" }, ...runsWithLeds.map(r => h("option", { value: r.id }, `${r.name} · ${r.start}–${r.start + r.count - 1}`)));
    rs.value = runsWithLeds.some(r => r.id === S.runId) ? S.runId : runsWithLeds[0].id;
    rs.dataset.rkey = "quickrun";
    const pick = () => L.runs.find(r => r.id === rs.value);
    const b1 = h("button", { class: "btn btn-sm btn-subtle", type: "button" }, "Whole run");
    b1.onclick = () => sectionFromRun(pick());
    const b2 = h("button", { class: "btn btn-sm btn-subtle", type: "button" }, "Split…");
    b2.onclick = () => splitRunSections(pick());
    wrap.append(h("div", { class: "lp-quick" }, h("span", { class: "px-label" }, "From a run"), h("div", { class: "lp-quick-row" }, rs, b1, b2)));
  }
  const head = h("div", { class: "lp-h" }, h("span", { class: "px-label" }, `Sections · ${L.sections.length}`));
  const add = h("button", { class: "btn btn-xs btn-subtle", type: "button", html: `${icon("plus")} Add` });
  add.onclick = () => {
    const cid = selRun()?.controllerId || L.runs[0]?.controllerId || S.controllers[0]?.id || "";
    commit(M.addSection(L, { name: `Section ${L.sections.length + 1}`, controllerId: cid, ranges: [], color: M.SECTION_COLORS[L.sections.length % M.SECTION_COLORS.length] }).layout);
    setTimeout(() => box.querySelector(".lp-sec:last-of-type input[data-ranges]")?.focus(), 30);
  };
  if (S.tool !== "lasso") {
    const lb = h("button", { class: "btn btn-xs btn-ghost", type: "button", html: `${icon("lasso")} Lasso` });
    lb.onclick = () => setTool("lasso");
    head.append(lb);
  }
  head.append(add);
  wrap.append(head);
  for (const s of L.sections) wrap.append(sectionCard(s));
  const elsewhere = allLayouts().filter(x => x.id !== L.id).reduce((n, x) => n + (x.sections?.length || 0), 0);
  if (elsewhere) {
    const lk = h("button", { class: "btn btn-xs btn-ghost", type: "button", "data-rkey": "toall" }, `${elsewhere} more section${elsewhere === 1 ? "" : "s"} in other layouts →`);
    lk.onclick = () => setTab("all");
    wrap.append(lk);
  }
  // apply to controllers
  const cids = [...new Set(L.sections.map(s => s.controllerId).filter(Boolean))];
  if (cids.length) {
    const ap = h("div", { class: "lp-apply" }, h("span", { class: "px-label" }, "Apply as WLED segments"));
    for (const cid of cids) {
      const b = h("button", { class: "btn btn-sm btn-subtle", type: "button", html: `${icon("send")} <span>${esc(ctrlName(cid))}</span>` });
      b.onclick = () => applySections(cid);
      ap.append(b);
    }
    ap.append(h("p", { class: "dim xs" }, "Replaces the controller's segments with one segment per section range."));
    wrap.append(ap);
  }
  box.append(wrap);
}
function sectionCard(s) {
  const L = S.layout;
  const up = (p, key) => commit(M.updateSection(S.layout, s.id, p), key ? `${s.id}:${key}` : null);
  const card = h("div", { class: "lp-sec" });
  const col = h("input", { type: "color", value: s.color, "aria-label": "Section color" });
  col.addEventListener("input", () => up({ color: col.value }, "color"));
  const name = h("input", { class: "input input-sm", type: "text", value: s.name, maxlength: "80", "aria-label": "Section name" });
  name.addEventListener("change", () => up({ name: name.value.trim() || s.name }));
  const showB = h("button", { class: "icon-btn icon-btn-sm ghost", type: "button", "aria-label": "Select its bulbs", "data-tip": "Select bulbs", html: icon("eye") });
  showB.onclick = () => { S.sel = new Set(M.sectionBulbs(geom(), s)); renderPanel(); view.invalidate(); };
  const del = h("button", { class: "icon-btn icon-btn-sm ghost", type: "button", "aria-label": `Delete ${s.name}`, html: icon("trash") });
  del.onclick = () => { commit(M.removeSection(S.layout, s.id)); toast(`Deleted “${s.name}”`, { action: { label: "Undo", onClick: undo } }); };
  const sk = "sec:" + s.id, son = identOn(sk);
  const idB = h("button", { class: `icon-btn icon-btn-sm ${son ? "on" : "ghost"}`, type: "button", "aria-pressed": String(son), "aria-label": son ? `Stop identifying ${s.name}` : `Identify ${s.name} on the lights`, "data-tip": son ? "Restore the lights" : IDENT_TIP, "data-tip-pos": "left", "data-tip-wrap": "", html: icon("identify") });
  idB.disabled = !s.controllerId || !s.ranges.length;
  idB.onclick = () => identifyRanges(s.controllerId, s.ranges, sk, s.name);
  card.append(h("div", { class: "lp-sec-head" }, col, name, idB, showB, del));
  const rng = h("input", { class: "input input-sm tnum", type: "text", value: M.formatRanges(s.ranges), placeholder: "e.g. 0-49, 60-79", "aria-label": "LED ranges", "data-ranges": "" });
  rng.addEventListener("change", () => {
    try { up({ ranges: M.parseRanges(rng.value) }); rng.removeAttribute("aria-invalid"); }
    catch (e) { rng.setAttribute("aria-invalid", "true"); toast(e.message, { kind: "warn" }); }
  });
  const cs = ctrlSelect(s.controllerId, v => up({ controllerId: v }));
  cs.classList.add("select-sm");
  const g2 = h("div", { class: "lp-grid2" }, rng, cs);
  card.append(g2);
  const n = M.rangesCount(s.ranges), shown = M.sectionBulbs(geom(), s).length;
  card.append(h("div", { class: "lp-sec-meta" }, `${n} LED${n === 1 ? "" : "s"}`, shown !== n ? h("span", { class: "warn" }, `· ${n - shown} not on the drawing`) : null));
  void L;
  return card;
}

async function applySections(cid) {
  const d = $("#applyDlg"), body = $("#applyBody");
  body.innerHTML = `<p class="dim">Reading ${esc(ctrlName(cid))}…</p>`;
  openDialog(d);
  let st = null, info = null;
  try { const j = await api(`/c/${encodeURIComponent(cid)}/json`); st = j.state; info = j.info; }
  catch (e) { body.innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>Can't reach ${esc(ctrlName(cid))}: ${esc(e.message)}</div></div>`; $("#applyGo").disabled = true; return; }
  const res = M.sectionsToSegments(S.layout, cid, { maxseg: info?.leds?.maxseg || 32, ledCount: info?.leds?.count || Infinity, existing: st?.seg?.length || 0 });
  $("#applyGo").disabled = !res.segments.length;
  body.innerHTML = `<p class="text-2">${esc(ctrlName(cid))} currently has <b>${st?.seg?.length || 0}</b> segment(s). They'll be replaced by these <b>${res.segments.length}</b>:</p>
    <div class="lp-seglist">${res.segments.map(s => `<span>#${s.id}</span><b>${esc(s.name)}</b><span>${s.start}–${s.stop - 1}</span>`).join("")}</div>
    ${res.warnings.length ? `<div class="callout callout-warn" style="margin-top:12px">${icon("warning")}<div>${res.warnings.map(esc).join("<br>")}</div></div>` : ""}
    <p class="dim small" style="margin-top:12px">Effects and colors of new segments start at WLED's defaults. Save a preset on the controller afterwards to keep them.</p>`;
  $("#applyGo").onclick = async () => {
    $("#applyGo").setAttribute("aria-busy", "true");
    try {
      await api(`/c/${encodeURIComponent(cid)}/json/state`, { method: "POST", body: { seg: res.seg } });
      closeDialog(d); toast(`${res.segments.length} segments applied to ${ctrlName(cid)}`, { kind: "success" });
    } catch (e) { toast(`Couldn't apply: ${e.message}`, { kind: "error" }); }
    finally { $("#applyGo").removeAttribute("aria-busy"); }
  };
}

// every layout at once ---------------------------------------------------
/** Per-controller totals across every layout: "Roofline · 450 LEDs · 0–449 · 2 layouts". */
function totalsBox(cids) {
  const tot = M.controllerTotals(allLayouts());
  const list = [...new Set(cids)].filter(c => c && tot[c]);
  if (!list.length) return document.createDocumentFragment();
  const box = h("div", { class: "lp-totals", "aria-label": "Lights per controller, all layouts" });
  for (const cid of list) {
    const t = tot[cid], c = ctrl(cid), cfg = ledCountOf(cid);
    const gaps = t.used.length > 1 ? ` · <span class="dim">gaps</span>` : "";
    const row = h("div", { class: "lp-total", style: `--c:${c?.color || "#5d6574"}` });
    row.innerHTML = `<i class="lp-run-dot"></i><b>${esc(ctrlName(cid))}</b><span class="tnum">${t.leds} LED${t.leds === 1 ? "" : "s"} · ${t.first}–${t.last}${gaps}</span><span class="dim tnum">${t.layouts} layout${t.layouts === 1 ? "" : "s"}${cfg ? ` · <span class="${t.nextFree > cfg ? "warn" : ""}">${cfg} configured</span>` : ""}</span>`;
    row.title = `${ctrlName(cid)}: ${t.leds} lights drawn in ${t.layouts} layout(s), LEDs ${M.formatRanges(t.used)}. Next free light: ${t.nextFree}`;
    box.append(row);
  }
  return box;
}
async function openOther(id, { run = null, sec = null } = {}) {
  if (id !== S.layout?.id) { flushSave(); await openLayout(id); }
  if (S.layout?.id !== id) return;
  if (run && S.layout.runs.some(r => r.id === run)) { select(run); setTab("runs"); }
  else if (sec) {
    const s = S.layout.sections.find(x => x.id === sec);
    if (s) { S.sel = new Set(M.sectionBulbs(geom(), s)); setTab("sections"); view.invalidate(); }
  }
  if (isPhone()) openSheet(true);
}
function renderAllPane() {
  const box = $("#allPane");
  box.innerHTML = "";
  const all = allLayouts(), tot = M.controllerTotals(all);
  const cids = [...new Set([...Object.keys(tot), ...all.flatMap(l => (l.sections || []).map(s => s.controllerId))])].filter(Boolean);
  let f = S.prefs.allCtrl && cids.includes(S.prefs.allCtrl) ? S.prefs.allCtrl : "";
  const wrap = h("div", { class: "stack" });
  wrap.append(h("p", { class: "dim small" }, "Every run and section in every layout. LED numbers belong to the controller, so the same lights can be drawn in more than one layout."));
  if (cids.length > 1) {
    const fs = h("select", { class: "select select-sm", "aria-label": "Show controller" }, h("option", { value: "" }, "All controllers"), ...cids.map(c => h("option", { value: c }, ctrlName(c))));
    fs.value = f; fs.dataset.rkey = "allctrl";
    fs.onchange = () => { S.prefs.allCtrl = fs.value; savePrefs(); renderPanel(); };
    wrap.append(fs);
  }
  wrap.append(totalsBox(f ? [f] : cids));
  const order = [S.layout, ...all.filter(x => x.id !== S.layout.id)];
  for (const l of order) {
    const cur = l.id === S.layout.id;
    const runs = (l.runs || []).filter(r => !f || r.controllerId === f), secs = (l.sections || []).filter(x => !f || x.controllerId === f);
    if (!cur && !runs.length && !secs.length) continue;
    const g = h("section", { class: "lp-all-group", "data-current": String(cur) });
    const hd = h("div", { class: "lp-all-head" }, h("b", {}, l.name));
    if (cur) hd.append(h("span", { class: "dim xs" }, "This layout"));
    else { const ob = h("button", { class: "btn btn-xs btn-subtle", type: "button", "data-rkey": "open:" + l.id }, "Open"); ob.onclick = () => openOther(l.id); hd.append(ob); }
    g.append(hd);
    if (!runs.length && !secs.length) g.append(h("p", { class: "dim xs" }, "Nothing on this controller here."));
    if (runs.length) {
      g.append(h("div", { class: "lp-all-sub" }, `Runs · ${runs.length}`));
      for (const r of runs) {
        const c = ctrl(r.controllerId), n = Math.max(0, r.count | 0);
        const b = h("button", { class: "lp-run lp-all-item", type: "button", style: `--c:${c?.color || "#5d6574"}`, "aria-current": String(cur && r.id === S.runId), "data-rkey": `allrun:${l.id}:${r.id}` });
        b.innerHTML = `<i class="lp-run-dot"></i><span class="lp-run-name">${esc(r.name)}</span><span class="lp-run-meta">${esc(ctrlName(r.controllerId))} · ${n ? `${r.start}–${r.start + n - 1}` : "0 LEDs"}</span>`;
        b.title = cur ? "Select this run" : `Open “${l.name}” and select this run`;
        b.onclick = () => openOther(l.id, { run: r.id });
        g.append(b);
      }
    }
    if (secs.length) {
      g.append(h("div", { class: "lp-all-sub" }, `Sections · ${secs.length}`));
      for (const x of secs) {
        const n = M.rangesCount(x.ranges || []);
        const b = h("button", { class: "lp-run lp-all-item", type: "button", style: `--c:${x.color || "#6aa8ff"}`, "data-rkey": `allsec:${l.id}:${x.id}` });
        b.innerHTML = `<i class="lp-run-dot lp-sec-dot"></i><span class="lp-run-name">${esc(x.name)}</span><span class="lp-run-meta">${esc(ctrlName(x.controllerId))} · ${n ? esc(M.formatRanges(x.ranges)) : "no LEDs"}</span>`;
        b.title = cur ? "Select its bulbs" : `Open “${l.name}” and select its bulbs`;
        b.onclick = () => openOther(l.id, { sec: x.id });
        g.append(b);
      }
    }
    wrap.append(g);
  }
  box.append(wrap);
}

// layout pane -------------------------------------------------------
function renderLayoutPane() {
  const box = $("#layoutPane"), L = S.layout;
  box.innerHTML = "";
  const st = M.layoutStats(L);
  const name = h("input", { class: "input", type: "text", value: L.name, maxlength: "80" });
  name.addEventListener("change", () => { if (name.value.trim()) commit({ ...S.layout, name: name.value.trim() }); });
  box.append(field("Name", name));
  box.append(h("div", { class: "lp-summary", html: `This layout: <b>${st.runs}</b> run${st.runs === 1 ? "" : "s"} · <b>${st.leds}</b> LEDs · <b>${M.layoutControllers(L).length}</b> controller(s) · <b>${st.sections}</b> section(s)` }));
  box.append(totalsBox(M.layoutControllers(L)));
  const warns = M.validateLayout(L, { controllers: S.controllers.length ? S.controllers : null });
  if (warns.length) {
    const w = h("div", { class: "lp-warn" });
    for (const x of warns.slice(0, 6)) w.append(h("div", { html: `${icon("warning")}<span>${esc(x.msg)}</span>` }));
    box.append(w);
  }
  renderPhotoSection(box);
  // grid
  box.append(h("div", { class: "lp-divider" }), h("span", { class: "px-label" }, "Grid"));
  box.append(switchRow("Show grid", S.prefs.grid, v => setGrid(v)));
  box.append(switchRow("Snap to grid", S.prefs.snap, v => { S.prefs.snap = v; savePrefs(); }, "Hold Alt to place freely"));
  const gs = numInput(S.prefs.gridSize, { min: 2, max: 400, onChange: v => { S.prefs.gridSize = Math.max(2, v || 20); savePrefs(); view.setOptions({ grid: S.prefs.grid ? S.prefs.gridSize : 0 }); } });
  const g2 = h("div", { class: "lp-grid2" }, field("Grid size", gs));
  const sides = numInput(S.prefs.polySides, { min: 3, max: 24, onChange: v => { S.prefs.polySides = Math.max(3, Math.min(24, v || 6)); savePrefs(); } });
  g2.append(field("Polygon sides", sides));
  box.append(g2);
  const g3 = h("div", { class: "lp-grid2" },
    field("Matrix columns", numInput(S.prefs.matrix[0], { min: 1, max: 512, onChange: v => { S.prefs.matrix[0] = Math.max(1, v || 16); savePrefs(); } })),
    field("Matrix rows", numInput(S.prefs.matrix[1], { min: 1, max: 512, onChange: v => { S.prefs.matrix[1] = Math.max(1, v || 16); savePrefs(); } })));
  box.append(g3);
  // canvas
  box.append(h("div", { class: "lp-divider" }), h("span", { class: "px-label" }, "Canvas"));
  const cw = numInput(L.canvas.w, { min: 100, max: 20000, onChange: v => commit({ ...S.layout, canvas: { ...S.layout.canvas, w: M.clamp(v || 1600, 100, 20000) } }) });
  const ch = numInput(L.canvas.h, { min: 100, max: 20000, onChange: v => commit({ ...S.layout, canvas: { ...S.layout.canvas, h: M.clamp(v || 900, 100, 20000) } }) });
  box.append(h("div", { class: "lp-grid2" }, field("Width", cw), field("Height", ch)));
  // add shapes
  box.append(h("div", { class: "lp-divider" }), h("span", { class: "px-label", id: "addShapes" }, "Add a shape"));
  const grid = h("div", { class: "lp-templates" });
  for (const t of TEMPLATES) {
    const b = h("button", { class: "lp-tpl", type: "button", html: `${templateSvg(t)}<b>${esc(t.name)}</b>` });
    b.onclick = () => addTemplate(t);
    grid.append(b);
  }
  box.append(grid);
  box.append(h("div", { class: "lp-divider" }));
  const del = h("button", { class: "btn btn-sm btn-danger", type: "button" }, "Delete layout…");
  del.onclick = () => layoutAction("delete");
  box.append(del);
}
// photo & wireframe ---------------------------------------------------
const LINE_COLOR_NAMES = { accent: "Blue", white: "White", warm: "Warm" };
function renderPhotoSection(pane) {
  const bg = S.layout.background;
  const status = h("span", { class: "lp-wire-status", id: "wireStatus", role: "status", "aria-live": "polite" });
  pane.append(h("div", { class: "lp-divider" }));
  const box = h("div", { class: "lp-photo" }, h("div", { class: "lp-h" }, h("span", { class: "px-label" }, "Photo & wireframe"), status));
  pane.append(box);
  setWireBusy(S.wireBusy);
  const imp = h("button", { class: "btn btn-sm btn-subtle", type: "button", html: `${icon("image")} ${bg ? "Replace photo" : "Import photo"}` });
  imp.onclick = () => $("#photoInput").click();
  if (!bg) {
    box.append(h("p", { class: "dim small" }, "Take a photo of your house (or tree, window…) from the front and import it. It becomes a line drawing you can trace over — or let Trace roofline find the roof for you."));
    box.append(h("div", { class: "lp-actions" }, imp));
    return;
  }
  const wire = bg.style === "wireframe";
  // style: wireframe / photo
  const seg = h("div", { class: "segmented lp-seg-full", role: "radiogroup", "aria-label": "Show the photo as" });
  for (const [v, label] of [["wireframe", "Wireframe"], ["photo", "Photo"]]) {
    const b = h("button", { type: "button", role: "radio", "aria-checked": String(bg.style === v), tabindex: bg.style === v ? "0" : "-1", "data-rkey": "bgstyle:" + v, "data-style": v }, label);
    b.onclick = () => setBgStyle(v);
    seg.append(b);
  }
  seg.addEventListener("keydown", e => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const v = S.layout.background?.style === "wireframe" ? "photo" : "wireframe";
    setBgStyle(v);
    seg.querySelector(`[data-style=${v}]`)?.focus();
  });
  box.append(seg);
  if (wire) {
    // detail: a new line drawing, made in the background while dragging
    const want = S.wireWant?.detail ?? bg.detail;
    const det = h("input", { type: "range", class: "slider", min: "0", max: "100", step: "5", value: String(Math.round(want * 100)), "aria-label": "Wireframe detail", "data-fkey": "bg:detail" });
    det.style.setProperty("--fill", want * 100 + "%");
    const out = h("output", {}, String(Math.round(want * 100)));
    det.addEventListener("input", () => {
      out.textContent = det.value; det.style.setProperty("--fill", det.value + "%");
      S.wireWant = { ...S.wireWant, detail: +det.value / 100 };
      setWireBusy(true); regenWireSoon();
    });
    box.append(h("div", { class: "field" }, h("span", { class: "field-label" }, "Detail"), h("div", { class: "lp-range-row" }, det, out)));
    // line color
    const cur = S.wireWant?.lineColor ?? bg.lineColor;
    const chips = h("div", { class: "lp-line-colors", role: "radiogroup", "aria-label": "Line color" });
    for (const [k, rgb] of Object.entries(M.LINE_COLORS)) {
      const c = h("button", { class: "chip", type: "button", role: "radio", "aria-checked": String(cur === k), "aria-pressed": String(cur === k), "data-rkey": "bgcolor:" + k, "data-color": k, html: `<i class="swatch" style="background:rgb(${rgb.join(",")});box-shadow:0 0 6px rgb(${rgb.join(",")})"></i><span>${LINE_COLOR_NAMES[k]}</span>` });
      c.onclick = () => {
        for (const x of chips.children) { const on = x === c; x.setAttribute("aria-checked", String(on)); x.setAttribute("aria-pressed", String(on)); }
        S.wireWant = { ...S.wireWant, lineColor: k };
        setWireBusy(true); regenWire();
      };
      chips.append(c);
    }
    box.append(h("div", { class: "field" }, h("span", { class: "field-label" }, "Lines"), chips));
  }
  const op = h("input", { type: "range", class: "slider", min: "0", max: "100", value: String(Math.round(bg.opacity * 100)), "aria-label": wire ? "Wireframe opacity" : "Photo opacity", "data-fkey": "bg:opacity" });
  op.style.setProperty("--fill", bg.opacity * 100 + "%");
  const out = h("output", {}, Math.round(bg.opacity * 100) + "%");
  op.addEventListener("input", () => { out.textContent = op.value + "%"; op.style.setProperty("--fill", op.value + "%"); commit({ ...S.layout, background: { ...S.layout.background, opacity: +op.value / 100 } }, "bgop"); });
  box.append(h("div", { class: "field" }, h("span", { class: "field-label" }, "Opacity"), h("div", { class: "lp-range-row" }, op, out)));
  box.append(switchRow("Lock photo", bg.locked, v => commit({ ...S.layout, background: { ...S.layout.background, locked: v } }), "Unlock to move or resize it with the Select tool"));
  const tr = h("button", { class: "btn btn-sm btn-subtle lp-trace-btn", type: "button", "data-rkey": "bg:trace", html: `${icon("trace")} <span>Trace roofline</span><kbd>T</kbd>` });
  tr.title = "Find the roof edges on the photo and turn them into runs";
  tr.onclick = () => { if (isPhone()) openSheet(false); setTool("trace"); };
  box.append(tr);
  const rm = h("button", { class: "btn btn-sm btn-ghost", type: "button" }, "Remove");
  rm.onclick = () => { wireTok++; S.wireWant = null; setWireBusy(false); commit({ ...S.layout, background: null }); toast("Photo removed", { action: { label: "Undo", onClick: undo } }); };
  box.append(h("div", { class: "lp-actions" }, imp, rm));
}
function setWireBusy(on) {
  S.wireBusy = on;
  const el = $("#wireStatus");
  if (el) el.innerHTML = on ? `<span class="spinner" aria-hidden="true"></span> Generating…` : "";
}
function setBgStyle(style) {
  const bg = S.layout?.background;
  if (!bg || bg.style === style) return;
  if (style === "wireframe" && !bg.wire) { setWireBusy(true); regenWire({ style }); return; }
  commit({ ...S.layout, background: { ...bg, style } });
}
// newest request wins: older line drawings that finish late are dropped
let wireTok = 0;
const regenWireSoon = debounce(() => regenWire(), 250);
async function regenWire({ style } = {}) {
  const bg0 = S.layout?.background;
  if (!bg0) { setWireBusy(false); return; }
  const want = { detail: S.wireWant?.detail ?? bg0.detail, lineColor: S.wireWant?.lineColor ?? bg0.lineColor };
  const tok = ++wireTok, id = S.layout.id;
  setWireBusy(true);
  try {
    const V = await vision();
    const wire = await V.wireframeDataUrl(bg0.src, { detail: want.detail, color: M.LINE_COLORS[want.lineColor], maxSize: 1600 });
    const bg = S.layout?.background;
    if (tok !== wireTok || S.layout.id !== id || !bg || bg.src !== bg0.src) return;
    S.wireWant = null;
    commit({ ...S.layout, background: { ...bg, ...want, wire, style: style || bg.style } }, "bgwire");
  } catch (e) {
    if (tok !== wireTok || superseded(e) || S.layout?.id !== id) return;
    console.warn("wireframe", e);
    S.wireWant = null;
    const bg = S.layout?.background;
    if (bg && bg.style === "wireframe" && !bg.wire) commit({ ...S.layout, background: { ...bg, style: "photo" } });
    else renderPanel();
    toast(bg?.wire ? "Couldn't update the line drawing — kept the previous one" : "Couldn't make a line drawing from this photo — showing the photo", { kind: "warn" });
  } finally { if (tok === wireTok) setWireBusy(false); }
}
function addTemplate(t) {
  const { runs } = t.build();
  let layout = S.layout, last = null;
  const cid = selRun()?.controllerId || S.controllers[0]?.id || "";
  for (const r of runs) {
    const res = M.addRun(layout, { ...r, controllerId: cid, start: nextFree(cid, null, layout) });
    layout = res.layout; last = res.run;
  }
  commit(layout);
  if (last) select(last.id);
  view.fit();
}

async function importPhoto(file) {
  if (!file || !S.layout) return;
  const id = S.layout.id;
  try {
    let src, w, h0;
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Not an image this browser can read")); i.src = url; });
      w = img.naturalWidth; h0 = img.naturalHeight;
      const k = Math.min(1, 2000 / Math.max(w, h0));
      const c = document.createElement("canvas"); c.width = Math.round(w * k); c.height = Math.round(h0 * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      src = c.toDataURL("image/jpeg", 0.82);
      w = c.width; h0 = c.height;
    } finally { URL.revokeObjectURL(url); }
    // the line drawing (the app's look); the photo is kept to switch back to
    const prev = S.layout.background;
    const detail = prev?.detail ?? 0.5, lineColor = prev?.lineColor || "accent";
    let wire = null;
    wireTok++; S.wireWant = null; setWireBusy(false);
    showBusy("Making a line drawing…");
    try { wire = await (await vision()).wireframeDataUrl(src, { detail, color: M.LINE_COLORS[lineColor], maxSize: 1600 }); }
    catch (e) { console.warn("wireframe", e); }
    finally { hideBusy(); }
    if (S.layout?.id !== id) return;
    const L = S.layout;
    const look = { style: wire ? "wireframe" : "photo", wire, detail, lineColor, opacity: prev?.opacity ?? (wire ? 0.9 : 0.6) };
    let canvas = L.canvas, bg;
    if (!L.runs.length) {
      canvas = { w: 1600, h: Math.round((1600 * h0) / w) };
      bg = { src, x: 0, y: 0, w: 1600, h: canvas.h, locked: true, ...look };
    } else {
      const k = Math.min(L.canvas.w / w, L.canvas.h / h0);
      bg = { src, x: round1((L.canvas.w - w * k) / 2), y: round1((L.canvas.h - h0 * k) / 2), w: round1(w * k), h: round1(h0 * k), locked: false, ...look };
    }
    traceImg = null;
    if (S.tool === "trace") setTool("select");
    commit({ ...L, canvas, background: bg });
    view.fit();
    if (!wire) toast("Photo added — couldn't make a line drawing from it, so it's shown as a photo", { kind: "warn" });
    else toast(bg.locked ? "Photo added as a line drawing — trace your lights over it, or press T to find the roofline" : "Photo added — it's unlocked so you can move/resize it", { kind: "success" });
  } catch (e) { hideBusy(); toast(`Couldn't import the photo: ${e.message}`, { kind: "error" }); }
}

// ------------------------------------------------------------ new layout dialog
let newTpl = "roofline";
function openNewDialog(tplId) {
  newTpl = tplId || newTpl;
  const d = $("#newDlg");
  $("#newName").value = "";
  const cs = $("#newCtrl");
  cs.innerHTML = "";
  if (!S.controllers.length) cs.append(h("option", { value: "" }, "No controllers yet — assign later"));
  for (const c of S.controllers) cs.append(h("option", { value: c.id }, c.name));
  const grid = $("#newTemplates");
  grid.innerHTML = "";
  for (const t of [...TEMPLATES, BLANK]) {
    const b = h("button", { class: "lp-tpl", type: "button", role: "radio", "aria-checked": String(t.id === newTpl), html: `${templateSvg(t)}<b>${esc(t.name)}</b><span>${esc(t.hint)}</span>` });
    b.onclick = () => { newTpl = t.id; for (const x of grid.children) x.setAttribute("aria-checked", String(x === b)); };
    b.ondblclick = () => $("#newCreate").click();
    grid.append(b);
  }
  openDialog(d);
  setTimeout(() => $("#newName").focus(), 30);
}
async function doCreate() {
  const t = [...TEMPLATES, BLANK].find(x => x.id === newTpl) || BLANK;
  const btn = $("#newCreate");
  btn.setAttribute("aria-busy", "true"); btn.disabled = true;
  try {
    await createLayout({ name: $("#newName").value.trim() || (t.id === "blank" ? "My lights" : t.name), template: t, controllerId: $("#newCtrl").value });
    closeDialog($("#newDlg"));
  } catch (e) { toast(`Couldn't create the layout: ${e.message}`, { kind: "error" }); }
  finally { btn.removeAttribute("aria-busy"); btn.disabled = false; }
}

// ------------------------------------------------------------ live / preview
function setMode(mode) {
  if (mode === S.mode) return;
  S.mode = mode;
  $("#main").dataset.mode = mode;
  for (const b of document.querySelectorAll("#modeSeg button")) b.setAttribute("aria-checked", String(b.dataset.mode === mode));
  view.setMode(mode === "design" ? "off" : mode);
  stopSources();
  if (mode !== "design") startSources();
  if (mode !== "design" && S.draft) finishPath();
  renderModebar(); renderHint(); view.invalidate();
}
function layoutCids() { return S.layout ? [...new Set(S.layout.runs.map(r => r.controllerId).filter(Boolean))] : []; }
function startSources() {
  if (!S.layout) return;
  for (const cid of layoutCids()) addSource(cid);
  renderModebar();
}
function addSource(cid) {
  const n = () => ledCountOf(cid) || geom()?.ledCount[cid] || 0;
  const onStatus = (s, d) => { S.srcStatus.set(cid, { s, d }); renderModebarSoon(); };
  let src;
  if (S.mode === "live") {
    src = new LiveSource(cid, { onFrame: rgb => view.setFrame(cid, rgb, n()), onStatus, onState: (st, info) => { if (info?.leds?.count) { S.status[cid] = { ...(S.status[cid] || {}), info }; } } });
    src.start();
  } else {
    src = new PreviewSource(cid, { ledCount: Math.max(n(), geom()?.ledCount[cid] || 0), onFrame: (rgb, cnt) => view.setFrame(cid, rgb, cnt), onStatus });
    if (S.fx) src.override = fxOverride(cid, src.ledCount);
    src.start().then(() => renderModebar()).catch(e => onStatus("offline", e.message));
  }
  S.sources.set(cid, src);
}
function stopSources() { for (const s of S.sources.values()) try { s.stop(); } catch {} S.sources.clear(); S.srcStatus.clear(); view?.clearFrames(); }
/** Layout changed while live/preview: add/remove controllers. */
function syncSources() {
  const want = new Set(layoutCids());
  for (const [cid, s] of S.sources) if (!want.has(cid)) { s.stop(); S.sources.delete(cid); view.clearFrames(cid); }
  for (const cid of want) if (!S.sources.has(cid)) addSource(cid);
  renderModebar();
}
const renderModebarSoon = debounce(() => renderModebar(), 50);
function fxOverride(cid, ledCount) {
  if (!S.fx) return null;
  const o = { ...S.fx };
  if (S.fx.useSections) {
    const { segments } = M.sectionsToSegments(S.layout, cid, { ledCount: ledCount || Infinity });
    if (segments.length) o.segments = segments;
  }
  return o;
}
function renderModebar() {
  const bar = $("#modebar");
  if (S.mode === "design" || !S.layout) { bar.hidden = true; bar.innerHTML = ""; return; }
  bar.hidden = false;
  const keepFocus = bar.contains(document.activeElement) ? document.activeElement.dataset.k : null;
  bar.innerHTML = "";
  const cids = layoutCids();
  if (!cids.length) bar.append(h("span", { class: "chip lp-live-chip" }, "Assign a controller to a run to see it here"));
  for (const cid of cids) {
    const st = S.srcStatus.get(cid) || { s: "connecting" };
    const map = { live: ["live", "Live"], connecting: ["connecting", "Connecting…"], elsewhere: ["warn", "Live view in use elsewhere"], offline: ["offline", "Offline"], preview: ["live", "Preview"], "engine-fallback": ["warn", "Simple preview"], stopped: ["off", "Stopped"] };
    const [dot, label] = map[st.s] || ["unknown", st.s];
    const chip = h("span", { class: "chip lp-live-chip", title: st.d || "" }, h("span", { class: "status-dot", "data-state": dot }), h("span", {}, `${ctrlName(cid)} · ${label}`));
    if (st.s === "elsewhere") {
      const b = h("button", { class: "btn btn-xs btn-subtle", type: "button" }, "Take over");
      b.onclick = () => S.sources.get(cid)?.take?.();
      chip.append(b);
    }
    bar.append(chip);
  }
  if (S.mode === "preview" && cids.length) {
    const src = [...S.sources.values()][0];
    const effects = src?.effects || [], pals = src?.palettes || [];
    const box = h("div", { class: "lp-fx", role: "group", "aria-label": "Preview effect" });
    const fxSel = h("select", { class: "select", "aria-label": "Effect", "data-k": "fx" }, h("option", { value: "" }, "Controller's current look"));
    effects.forEach((n, i) => { if (n && n !== "RSVD" && n !== "-") fxSel.append(h("option", { value: String(i) }, n)); });
    fxSel.value = S.fx ? String(S.fx.fx) : "";
    fxSel.onchange = () => { S.fx = fxSel.value === "" ? null : { ...(S.fx || { pal: 0, sx: 128, ix: 128, useSections: false }), fx: +fxSel.value }; applyFx(); };
    box.append(fxSel);
    if (S.fx) {
      if (pals.length > 1) {
        const pSel = h("select", { class: "select", "aria-label": "Palette", "data-k": "pal" });
        pals.forEach((n, i) => pSel.append(h("option", { value: String(i) }, n)));
        pSel.value = String(S.fx.pal || 0);
        pSel.onchange = () => { S.fx.pal = +pSel.value; applyFx(); };
        box.append(pSel);
      }
      const sp = h("input", { type: "range", class: "slider", min: "0", max: "255", value: String(S.fx.sx ?? 128), "aria-label": "Speed", "data-k": "sx" });
      sp.style.setProperty("--fill", ((S.fx.sx ?? 128) / 255) * 100 + "%");
      sp.onchange = () => { S.fx.sx = +sp.value; applyFx(); };
      box.append(h("span", { class: "lp-fx-label" }, "Speed"), sp);
      if (S.layout.sections.length) {
        const cb = h("label", { class: "check small" }, h("input", { type: "checkbox", checked: !!S.fx.useSections, "data-k": "us", onchange: e => { S.fx.useSections = e.target.checked; applyFx(); } }), " Per section");
        box.append(cb);
      }
    }
    bar.append(box);
  }
  if (keepFocus) bar.querySelector(`[data-k="${keepFocus}"]`)?.focus();
}
const applyFx = () => { for (const [cid, src] of S.sources) src.setOverride?.(fxOverride(cid, src.ledCount)); renderModebar(); };

// ------------------------------------------------------------ identify
async function identify(cid, led) {
  if (!cid) { toast("This run has no controller", { kind: "warn" }); return; }
  try {
    if (!S.ident || S.ident.cid !== cid) {
      await endIdentify();
      const snapshot = await api(`/c/${encodeURIComponent(cid)}/json/state`, { timeout: 8000 });
      S.ident = { cid, snapshot, led: null };
    }
    const n = Math.max(S.ident.snapshot?.seg?.length || 1, S.ident.used || 0);
    const seg = [{ id: 0, start: led, stop: led + 1, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, fx: 0, col: [[255, 255, 255], [0, 0, 0], [0, 0, 0]] }];
    for (let id = 1; id < n; id++) seg.push({ id, stop: 0 });
    await api(`/c/${encodeURIComponent(cid)}/json/state`, { method: "POST", body: { on: true, bri: Math.max(S.ident.snapshot?.bri || 0, 128), transition: 0, seg } });
    S.ident.led = led; S.ident.used = n; S.ident.key = null;
    view.invalidate(); renderPanel();
    renderHint(`Lit LED <b>${led}</b> on ${esc(ctrlName(cid))}. Click another bulb, or pick another tool to restore the lights.`);
    clearTimeout(S.identTimer); S.identTimer = setTimeout(endIdentify, 120000);
  } catch (e) {
    toast(`Couldn't reach ${ctrlName(cid)}: ${e.message}`, { kind: "error" });
  }
}
// A whole run or section: everything else goes dark, its LEDs light white and
// its first and last LEDs blink red (WLED's Blink effect, so the controller
// flashes them itself). Calling it again for the same target restores.
const identOn = key => S.ident?.key === key;
async function identifyRanges(cid, ranges, key, label) {
  if (identOn(key)) { await endIdentify(); return; }
  if (!cid) { toast("Choose a controller for it first", { kind: "warn" }); return; }
  const rs = (ranges || []).map(([a, b]) => [Math.max(0, a | 0), b | 0]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  if (!rs.length) { toast("It has no LEDs to light", { kind: "warn" }); return; }
  try {
    if (!S.ident || S.ident.cid !== cid) {
      await endIdentify();
      const snapshot = await api(`/c/${encodeURIComponent(cid)}/json/state`, { timeout: 8000 });
      S.ident = { cid, snapshot, led: null };
    }
    const first = rs[0][0], last = rs[rs.length - 1][1] - 1;
    const maxseg = S.status?.[cid]?.info?.leds?.maxseg || 32;
    const base = { grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, rev: false, mi: false };
    const seg = rs.slice(0, Math.max(1, maxseg - 2)).map(([a, b], k) => ({ ...base, id: k, start: a, stop: b, fx: 0, col: [[255, 255, 255], [0, 0, 0], [0, 0, 0]] }));
    const blink = led => ({ ...base, id: seg.length, start: led, stop: led + 1, fx: 1, sx: 200, ix: 128, col: [[255, 0, 0], [0, 0, 0], [0, 0, 0]] });
    seg.push(blink(first)); if (last !== first) seg.push(blink(last));
    const used = Math.max(S.ident.snapshot?.seg?.length || 1, S.ident.used || 0);
    for (let id = seg.length; id < used; id++) seg.push({ id, stop: 0 });
    await api(`/c/${encodeURIComponent(cid)}/json/state`, { method: "POST", body: { on: true, bri: Math.max(S.ident.snapshot?.bri || 0, 128), transition: 0, seg } });
    Object.assign(S.ident, { key, led: null, first, last, used: Math.max(used, seg.length) });
    if (rs.length > maxseg - 2) toast(`Only the first ${maxseg - 2} of its ranges fit in this controller's segments`, { kind: "warn" });
    renderHint(`Showing <b>${esc(label)}</b> on ${esc(ctrlName(cid))}: lit white, first and last LEDs (${first} and ${last}) flashing red. Press Esc or Identify again to restore the lights.`);
    clearTimeout(S.identTimer); S.identTimer = setTimeout(endIdentify, 120000);
    renderPanel(); view.invalidate();
  } catch (e) {
    toast(`Couldn't reach ${ctrlName(cid)}: ${e.message}`, { kind: "error" });
  }
}
const IDENT_TIP = "Find it on the real lights: everything else goes dark, it lights white and its first and last LEDs flash red. Click again or press Esc to restore";
async function endIdentify() {
  const id = S.ident; S.ident = null; clearTimeout(S.identTimer);
  if (!id?.snapshot) return;
  view?.invalidate();
  if (id.key) { renderPanel(); renderHint(); }
  const sn = id.snapshot, cur = (sn.seg || []).length;
  try {
    const seg = (sn.seg || []).map(s => ({ ...s }));
    // delete the identify segment if the controller had none before (shouldn't happen) – and keep ids
    const body = { on: sn.on, bri: sn.bri, transition: 0, seg };
    if (!cur) body.seg = [{ id: 0, start: 0, stop: ledCountOf(id.cid) || 1 }];
    for (let k = Math.max(cur, 1); k < (id.used || 0); k++) body.seg.push({ id: k, stop: 0 });   // segments identify added
    await api(`/c/${encodeURIComponent(id.cid)}/json/state`, { method: "POST", body });
    if (sn.pl >= 0 && sn.pl != null) await api(`/c/${encodeURIComponent(id.cid)}/json/state`, { method: "POST", body: { ps: sn.pl } });
  } catch (e) { toast(`Couldn't restore ${ctrlName(id.cid)}: ${e.message}`, { kind: "warn" }); }
}

// ------------------------------------------------------------ grid / labels / help
function setGrid(v) { S.prefs.grid = v; savePrefs(); view.setOptions({ grid: v ? S.prefs.gridSize : 0 }); $("#gridBtn").setAttribute("aria-pressed", String(v)); if (S.prefs.tab === "layout") renderPanel(); }
function setLabels(v) { S.prefs.labels = v; savePrefs(); view.setOptions({ labels: v }); $("#labelsBtn").setAttribute("aria-pressed", String(v)); }
function renderHelp() {
  const rows = [
    ["Tools", null],
    ...TOOLS.filter(t => t !== "|").map(t => [t.key.toUpperCase(), t.name]),
    ["Drawing", null],
    ["Enter", "Finish the path / add the traced edges"], ["←  →  Space", "Trace roofline: pick edges"], ["Delete", "Trace roofline: remove an edge"], ["Esc", "Cancel / deselect"], ["Backspace", "Remove last point while drawing"],
    ["Shift", "Snap angle (15°) / keep square"], ["Alt", "Don't snap to the grid"],
    ["Delete", "Delete the selected point or run"], ["Arrows", "Nudge (Shift: ×10)"], ["Ctrl D", "Duplicate run"],
    ["View", null],
    ["Space + drag", "Pan (or middle mouse, or two fingers)"], ["Scroll / pinch", "Zoom (Ctrl+scroll on trackpads)"],
    ["F", "Fit to screen"], ["+  −", "Zoom in / out"], ["N", "LED numbers"], ["Shift G", "Grid + snapping"],
    ["1  2  3", "Design / Live / Preview"],
    ["Edit", null],
    ["Ctrl Z", "Undo"], ["Shift Ctrl Z", "Redo"], ["?", "This help"],
  ];
  $("#helpBody").innerHTML = `<dl class="lp-keys">${rows.map(([k, v]) => v == null ? `<h3 class="px-label">${k}</h3>` : `<dt>${k.split(/\s{1,2}/).map(x => `<kbd>${esc(x)}</kbd>`).join(" ")}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;
}

// ------------------------------------------------------------ keyboard
function onKey(e) {
  lastKeyEvent = e;
  if (e.target.closest?.("input, textarea, select, [contenteditable], dialog")) return;
  const k = e.key, mod = e.ctrlKey || e.metaKey;
  if ((k === "Enter" || k === " ") && e.target.closest?.("button, a, [role=radio], [role=tab]")) return;   // the control handles it
  if (mod && (k === "z" || k === "Z")) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && (k === "y" || k === "Y")) { e.preventDefault(); redo(); return; }
  if (mod && (k === "d" || k === "D")) { e.preventDefault(); const r = selRun(); if (r) { const d = M.duplicateRun(S.layout, r.id, 24, 24); commit(d.layout); select(d.run.id); } return; }
  if (mod || e.altKey) return;
  if (!S.layout) return;
  if (S.draft) {
    if (k === "Enter") { e.preventDefault(); finishPath(); return; }
    if (k === "Escape") { S.draft = null; $("#drawBar").hidden = true; view.invalidate(); renderHint(); return; }
    if (k === "Backspace" || k === "Delete") { e.preventDefault(); S.draft.points.pop(); if (!S.draft.points.length) { S.draft = null; $("#drawBar").hidden = true; } view.invalidate(); return; }
  }
  if (S.tool === "trace" && S.trace) {
    if (k === "Escape") { e.preventDefault(); if (S.drag) { S.drag = null; view.invalidate(); } else setTool("select"); return; }
    if (k === "Enter" && S.trace.phase === "pick") { e.preventDefault(); addTraceRuns(); return; }
    // keyboard picking: arrows walk the edges (left to right), Space adds / leaves one out
    const T = S.trace;
    if (T.phase === "pick" && T.segs.length && (k === "ArrowLeft" || k === "ArrowRight" || k === "ArrowUp" || k === "ArrowDown")) {
      e.preventDefault();
      const order = T.segs.map((s, i) => [Math.min(s.a[0], s.b[0]), i]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
      const at = order.indexOf(T.hover), dir = k === "ArrowLeft" || k === "ArrowUp" ? -1 : 1;
      T.hover = order[at < 0 ? (dir > 0 ? 0 : order.length - 1) : (at + dir + order.length) % order.length];
      view.invalidate(); return;
    }
    if (T.phase === "pick" && k === " " && T.hover >= 0) { e.preventDefault(); toggleSeg(T.hover); return; }
    if (T.phase === "pick" && (k === "Delete" || k === "Backspace")) { const i = T.hover >= 0 ? T.hover : T.focus; if (i >= 0) { e.preventDefault(); deleteSeg(i); } return; }
  }
  if (k === "Escape" && S.ident?.key && !S.drag) { endIdentify(); return; }
  if (k === "Escape") { if (S.drag) cancelGesture(); else if (S.sel.size) { S.sel.clear(); renderPanel(); } else select(null); view.invalidate(); return; }
  if (k === "Delete" || k === "Backspace") {
    const r = selRun(); if (!r) return;
    e.preventDefault();
    if (S.vertex >= 0 && r.shape === "path" && !r.bulbs && r.points.length > 2) { commit(M.updateRun(S.layout, r.id, M.deletePoint(r, S.vertex))); S.vertex = -1; }
    else deleteRun(r.id);
    return;
  }
  if (k.startsWith("Arrow")) {
    const r = selRun(); if (!r) return;
    e.preventDefault();
    const s = e.shiftKey ? 10 : 1, dx = k === "ArrowLeft" ? -s : k === "ArrowRight" ? s : 0, dy = k === "ArrowUp" ? -s : k === "ArrowDown" ? s : 0;
    if (S.vertex >= 0 && r.shape === "path" && !r.bulbs) { const p = r.points[S.vertex]; commit(M.updateRun(S.layout, r.id, M.setPoint(r, S.vertex, [p[0] + dx, p[1] + dy])), `nudge:${r.id}`); }
    else commit({ ...S.layout, runs: S.layout.runs.map(x => (x.id === r.id ? M.translateRun(x, dx, dy) : x)) }, `nudge:${r.id}`);
    return;
  }
  if (k === "?") { openDialog($("#helpDlg")); return; }
  if (k === "f" || k === "F" || k === "0") { view.fit(); return; }
  if (k === "+" || k === "=") { view.zoomBy(1.25); return; }
  if (k === "-" || k === "_") { view.zoomBy(0.8); return; }
  if (k === "n" || k === "N") { setLabels(!S.prefs.labels); return; }
  if (k === "G" && e.shiftKey) { setGrid(!S.prefs.grid); return; }
  if (k === "1") return setMode("design");
  if (k === "2") return setMode("live");
  if (k === "3") return setMode("preview");
  if (k === " ") return;
  const t = TOOLS.find(x => x !== "|" && x.key === k.toLowerCase() && !e.shiftKey);
  if (t) { e.preventDefault(); setTool(t.id); }
}

// ------------------------------------------------------------ boot
function wire() {
  // icons
  const ic = (sel, name) => { $(sel).innerHTML = icon(name); };
  ic("#undoBtn", "undo"); ic("#redoBtn", "redo"); ic("#zoomIn", "plus"); ic("#zoomOut", "minus"); ic("#fitBtn", "fit");
  ic("#labelsBtn", "label"); ic("#gridBtn", "grid"); ic("#helpBtn", "help"); ic("#layoutMenuBtn", "more"); ic("#newDlgX", "x"); ic("#helpX", "x");
  $("#undoBtn").onclick = undo; $("#redoBtn").onclick = redo;
  $("#zoomIn").onclick = () => view.zoomBy(1.25); $("#zoomOut").onclick = () => view.zoomBy(0.8);
  $("#zoomPct").onclick = () => view.fit(); $("#fitBtn").onclick = () => view.fit();
  $("#labelsBtn").onclick = () => setLabels(!S.prefs.labels);
  $("#gridBtn").onclick = () => setGrid(!S.prefs.grid);
  $("#labelsBtn").setAttribute("aria-pressed", String(!!S.prefs.labels));
  $("#gridBtn").setAttribute("aria-pressed", String(!!S.prefs.grid));
  $("#helpBtn").onclick = () => openDialog($("#helpDlg"));
  $("#layoutSel").onchange = e => { if (e.target.value && e.target.value !== S.layout?.id) { flushSave(); openLayout(e.target.value); } };
  // layout menu
  const menu = $("#layoutMenu"), mb = $("#layoutMenuBtn");
  const closeMenu = () => { menu.hidden = true; mb.setAttribute("aria-expanded", "false"); };
  mb.onclick = e => { e.stopPropagation(); menu.hidden = !menu.hidden; mb.setAttribute("aria-expanded", String(!menu.hidden)); if (!menu.hidden) menu.querySelector("button")?.focus(); };
  document.addEventListener("click", e => { if (!menu.contains(e.target)) closeMenu(); });
  menu.addEventListener("keydown", e => {
    const items = [...menu.querySelectorAll("button")], i = items.indexOf(document.activeElement);
    if (e.key === "Escape") { closeMenu(); mb.focus(); }
    if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
  });
  menu.onclick = e => { const b = e.target.closest("[data-act]"); if (b) { closeMenu(); layoutAction(b.dataset.act); } };
  // modes
  for (const b of document.querySelectorAll("#modeSeg button")) b.onclick = () => setMode(b.dataset.mode);
  // tabs (with arrow keys)
  for (const t of TABS) $(`#tab-${t}`).onclick = () => { setTab(t); if (isPhone()) openSheet(true); };
  $(".lp-tabs").addEventListener("keydown", e => {
    const i = TABS.indexOf(S.prefs.tab);
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") { const n = TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length]; setTab(n); $(`#tab-${n}`).focus(); }
  });
  // sheet (phones)
  $("#sheetHandle").onclick = () => openSheet($("#panel").dataset.open !== "true");
  // draw bar
  $("#drawBar").onclick = e => {
    const a = e.target.closest("[data-draw]")?.dataset.draw; if (!a || !S.draft) return;
    if (a === "done") finishPath();
    else if (a === "close") { S.draft.closed = true; finishPath(); }
    else if (a === "undo") { S.draft.points.pop(); if (!S.draft.points.length) { S.draft = null; $("#drawBar").hidden = true; } view.invalidate(); }
    else { S.draft = null; $("#drawBar").hidden = true; view.invalidate(); renderHint(); }
  };
  // dialogs
  for (const d of document.querySelectorAll("dialog")) d.addEventListener("click", e => { if (e.target.closest("[data-close]")) closeDialog(d); });
  $("#newCreate").onclick = doCreate;
  $("#newName").addEventListener("keydown", e => { if (e.key === "Enter") doCreate(); });
  $("#photoInput").onchange = e => { importPhoto(e.target.files[0]); e.target.value = ""; };
  // canvas
  const c = view.canvas;
  c.addEventListener("pointerdown", e => { try { onDown(e); } catch (err) { console.error(err); cancelGesture(); } });
  c.addEventListener("pointermove", e => { try { onMove(e); } catch (err) { console.error(err); cancelGesture(); } });
  c.addEventListener("pointerup", e => { try { onUp(e); } catch (err) { console.error(err); cancelGesture(); } });
  c.addEventListener("pointercancel", () => cancelGesture());
  c.addEventListener("pointerleave", () => { if (!S.drag) { S.hover = null; S.hoverRun = -1; view.invalidate(); } });
  c.addEventListener("dblclick", e => { try { onDbl(e); } catch (err) { console.error(err); } });
  c.addEventListener("contextmenu", e => { e.preventDefault(); if (S.tool === "trace") contextTrace(e); });
  window.addEventListener("keydown", e => { try { onKey(e); } catch (err) { console.error(err); } });
  window.addEventListener("keyup", e => { lastKeyEvent = e; });
  // leaving
  window.addEventListener("beforeunload", e => { writeDraft(); if (isDirty) { flushSave(); e.preventDefault(); e.returnValue = ""; } });
  window.addEventListener("pagehide", () => { writeDraft(); endIdentify(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) { writeDraft(); if (isDirty) save(); } });
  window.addEventListener("online", () => { if (isDirty) scheduleSave(0); });
  // server events (one shared EventSource via sse.js; plain EventSource if it's missing)
  const onEv = (name, fn) => {
    import("../sse.js").then(m => m.subscribe(name, fn)).catch(() => {
      try { const es = (onEv.es ||= new EventSource("/api/events")); es.addEventListener(name, ev => { try { fn(JSON.parse(ev.data)); } catch {} }); } catch {}
    });
  };
  onEv("layouts", d => onRemoteLayout(d));
  onEv("controllers", d => { const list = Array.isArray(d) ? d : d?.controllers; if (Array.isArray(list)) { S.controllers = list; view.setOptions({ controllerColors: ctrlColors() }); renderPanel(); } });
  onEv("status", d => { if (d?.id) S.status[d.id] = d; });
  addEventListener("error", e => console.error("layout editor:", e.message));
  addEventListener("unhandledrejection", e => { console.error("layout editor:", e.reason); e.preventDefault(); });
}
function openSheet(open) { $("#panel").dataset.open = String(open); $("#sheetHandle").setAttribute("aria-expanded", String(open)); $("#sheetHandle").setAttribute("aria-label", open ? "Hide properties" : "Show properties"); }
function flushSave() { if (isDirty) { clearTimeout(saveTimer); save(); } }

async function onRemoteLayout(d) {
  if (!d?.id) return;
  if (d.deleted) {
    S.list = S.list.filter(x => x.id !== d.id); renderLayoutSelect(); renderPanel();
    if (S.layout?.id === d.id) showBanner("deleted", "This layout was deleted on another device.", [["Keep editing (re-creates it)", () => { hideBanner(); scheduleSave(0); }]]);
    return;
  }
  try {
    const list = (await api("/api/layouts?detail=1"))?.layouts || [];
    S.list = list; renderLayoutSelect(); renderPanel();
    if (!S.layout || d.id !== S.layout.id || saving) return;
    const srv = list.find(x => x.id === d.id);
    if (!srv || srv.updatedAt === S.base) return;
    if (!isDirty && !S.drag && !S.draft) { await openLayout(d.id); toast("Updated from another device"); }
    else showBanner("conflict", "This layout was changed on another device.", [
      ["Keep mine", () => { S.forceSave = true; hideBanner(); scheduleSave(0); }],
      ["Load theirs", async () => { hideBanner(); clearDraft(d.id); isDirty = false; await openLayout(d.id); }],
    ]);
  } catch {}
}

async function boot() {
  mountShell();
  setupView();
  wire();
  renderTools();
  renderHelp();
  setTab(S.prefs.tab || "runs");
  $("#main").dataset.tool = S.tool;
  setSave("idle", "Loading…");
  try { await loadLists(); }
  catch (e) {
    setSave("error", "Server unreachable");
    showBanner("offline", `Can't load layouts: ${e.message}`, [["Retry", () => location.reload()]]);
    return;
  }
  const m = new URLSearchParams(location.search).get("mode");   // read before openLayout rewrites the URL
  const want = new URLSearchParams(location.search).get("id") || (() => { try { return localStorage.getItem(LS_LAST); } catch { return null; } })();
  const id = S.list.find(x => x.id === want)?.id || S.list[0]?.id;
  if (id) await openLayout(id);
  else { renderAll(); setSave("idle", ""); }
  if (m === "live" || m === "preview") setMode(m);
  // test/perf hook
  window.__layoutEditor = { S, view, M, commit, setMode, setTool, select, undo };
}
boot();
