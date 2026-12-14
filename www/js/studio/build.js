// Glowsmith — studio page: the build (layers), edits & undo, the layouts'
// lights, sending, the draft rollup, the two strips and the live view.
// Classic script: the studio files share one global scope and load in order
// (see studio.html). The layer model itself is in model.js; the contract with
// the other studio files is docs/STUDIO-V3.md.
"use strict";

// ---------- layers (compatibility names for older code) ----------
const DEFAULT_COL = [255, 150, 60];
function norm(s) { return normLayer(s, { count: COUNT }); }
const newLayer = (o = {}) => normLayer({ col: [DEFAULT_COL], ...o }, { count: COUNT });
const label = (s, i) => layerName(s, i ?? Math.max(0, L.indexOf(s)));
const look = s => lookOf(s);
// Is LED p lit by this WLED segment (start/stop/grp/spc/of)?
function covers(s, p) {
  if (p < s.start || p >= s.stop) return false;
  const len = s.stop - s.start, per = (s.grp || 1) + (s.spc || 0);
  const v = (((p - s.start - (s.of || 0)) % len) + len) % len;
  return v % per < (s.grp || 1);
}
function litList(s) { const out = []; for (let p = s.start; p < s.stop; p++) if (covers(s, p)) out.push(p); return out; }

// ---------- selection ----------
const layerIndex = id => L.findIndex(l => l.id === id);
const layerById = id => L.find(l => l.id === id) || null;
const focusLayer = () => layerById(focusId);
/** the selected layers, the focus layer first, then the rest top-most first */
function selectedLayers() {
  const f = focusLayer(), rest = L.filter(l => selIds.has(l.id) && l !== f).reverse();
  return f ? [f, ...rest] : rest;
}
function syncSel() {
  for (const id of [...selIds]) if (!layerById(id)) selIds.delete(id);
  if (!layerById(focusId)) focusId = selIds.size ? [...selIds].pop() : (L[L.length - 1]?.id ?? null);
  if (focusId) selIds.add(focusId);
  focus = Math.max(0, layerIndex(focusId));
}
const sbSelectListeners = new Set();
let lastSelKey = "";
function emitSelect() {
  lastSelKey = focusId + "|" + [...selIds].sort().join();
  for (const fn of sbSelectListeners) { try { fn([...selIds], focusId); } catch (e) { console.warn(e); } }
}
// a selection changed by any code path (edits, undo, other files) reaches the listeners once
function emitSelectIfChanged() { if (focusId + "|" + [...selIds].sort().join() !== lastSelKey) emitSelect(); }
/** select these layers; focusId (default: the first of ids) is the one the editor shows */
function selectLayers(ids, fid) {
  ids = [...(ids || [])].filter(id => layerById(id));
  selIds = new Set(ids);
  focusId = fid && layerById(fid) ? fid : ids[0] ?? null;
  if (focusId) selIds.add(focusId);
  focus = Math.max(0, layerIndex(focusId));
  callIf("renderLayers"); callIf("renderEditor"); redrawBuild(); emitSelect();
}
/** select one layer (an id; a number is taken as an index into L, for older code) */
function setFocus(id) {
  if (typeof id === "number") id = L[clamp(id, 0, L.length - 1)]?.id;
  selectLayers(id ? [id] : [], id);
  document.querySelector(`#layers [data-id="${CSS.escape(id || "")}"]`)?.scrollIntoView({ block: "nearest" });
}

// ---------- edits & undo ----------
let editDepth = 0, lastUndoAt = 0, lastRedoAt = 0, lastMergeTag = null;
function snapState() { return JSON.stringify({ L, sel: [...selIds], focusId }); }
// merge: true (or a tag string) collapses into the previous checkpoint when that one was a merge with the
// same tag less than 0.8 s ago (a slider drag, a paint stroke); a plain edit always starts a new undo step.
function checkpoint(merge) {
  const now = Date.now(), tag = merge ? (merge === true ? "merge" : String(merge)) : null;
  if (!tag || tag !== lastMergeTag || now - lastMark > 800) { hist.push(snapState()); if (hist.length > 100) hist.shift(); redoHist = []; }
  lastMark = now; lastMergeTag = tag;
}
/** v2 name: undo checkpoint (edits within ~0.8 s collapse into one unless force) */
function mark(force) { checkpoint(!force); }
/**
 * Change the build: an undo checkpoint, fn(), then everything re-rendered and the change sent / marked.
 * { merge: true } collapses quick successive edits (slider drags, paint strokes) into one undo step;
 * { light: true } redraws only the strips / stage and defers the list and editor (paint strokes).
 * Nested edit() calls join the outer one.
 */
function edit(fn, { merge = false, light = false } = {}) {
  if (editDepth) return fn();
  checkpoint(merge);
  editDepth++;
  let r;
  try { r = fn(); } finally { editDepth--; }
  syncSel();
  // "held": the editor keeps its controls (a slider drag, typing) and refreshes its own bits;
  // the strips / stage / draft follow at once, the layer list a moment later.
  if (light === "held") { buildVer++; drawBuild(); renderDraft(); renderListSoon(); emitSelectIfChanged(); }
  else if (light) { drawBuild(); renderAllSoon(); emitSelectIfChanged(); } else renderAll();
  changed();
  return r;
}
function restore(json) {
  const s = JSON.parse(json);
  L = (s.L || []).map(norm); selIds = new Set(s.sel || []); focusId = s.focusId ?? null;
  syncSel(); lastMark = 0; renderAll(); changed(); emitSelect();
}
function undo() {
  if (performance.now() - lastUndoAt < 40) return;     // one key press, even if two handlers catch it
  lastUndoAt = performance.now(); lastMergeTag = null;
  const h = hist.pop(); if (!h) return;
  redoHist.push(snapState()); restore(h);
}
function redo() {
  if (performance.now() - lastRedoAt < 40) return;
  lastRedoAt = performance.now(); lastMergeTag = null;
  const h = redoHist.pop(); if (!h) return;
  hist.push(snapState()); restore(h);
}
const canUndo = () => hist.length > 0, canRedo = () => redoHist.length > 0;

/** a new layer above `above` (default: the focus layer; null = top), selected */
function addLayer(partial = {}, { above = focusId } = {}) {
  const ly = normLayer({ col: [DEFAULT_COL], ...partial, id: undefined }, { count: COUNT });
  if (typeof partial.id === "string" && partial.id && !layerById(partial.id)) ly.id = partial.id;
  edit(() => {
    const i = above ? layerIndex(above) : -1;
    L.splice(i >= 0 ? i + 1 : L.length, 0, ly);
    selIds = new Set([ly.id]); focusId = ly.id;
  });
  emitSelect();
  return ly;
}
function removeLayers(ids) {
  const del = new Set(ids); if (!del.size) return;
  edit(() => {
    const keep = L.filter(l => !del.has(l.id));
    // focus moves to the layer below the top-most removed one
    const top = Math.max(...L.map((l, i) => (del.has(l.id) ? i : -1)));
    const next = L.slice(0, top).reverse().find(l => !del.has(l.id)) || keep[keep.length - 1];
    L = keep; selIds = new Set(next ? [next.id] : []); focusId = next?.id ?? null;
  });
  emitSelect();
}
function duplicateLayers(ids) {
  const set = new Set(ids), made = [];
  edit(() => {
    for (let i = L.length - 1; i >= 0; i--) if (set.has(L[i].id)) {
      const c = structuredClone(L[i]); c.id = layerUid(); if (c.n) c.n = c.n + " copy";
      L.splice(i + 1, 0, c); made.push(c.id);
    }
    selIds = new Set(made); focusId = made[made.length - 1] ?? focusId;
  });
  emitSelect();
  return made;
}
/** move a layer to index toIndex of L (paint order: higher = painted on top) */
function moveLayer(id, toIndex) {
  const i = layerIndex(id); if (i < 0) return;
  toIndex = clamp(toIndex | 0, 0, L.length - 1); if (toIndex === i) return;
  edit(() => { const [ly] = L.splice(i, 1); L.splice(toIndex, 0, ly); });
}
function setLayersOn(ids, on) { const set = new Set(ids); edit(() => { for (const l of L) if (set.has(l.id)) l.on = !!on; }); }

// ---- targets ----
function setTarget(id, target) { const l = layerById(id); if (!l) return; edit(() => { l.target = normLayer({ target }).target; }); }
function mergeTargetPart(t, part) {
  part = normLayer({ target: [part] }).target[0]; if (!part) return t;
  if (part.k === "leds") {
    const i = t.findIndex(p => p.k === "leds");
    if (i >= 0) { t[i] = { k: "leds", ranges: mergeLedRanges([...t[i].ranges, ...part.ranges]) }; return t; }
    return [...t, part];
  }
  return t.some(p => p.k === part.k && p.layout === part.layout && p.id === part.id) ? t : [...t, part];
}
function addToTarget(id, part) {
  const l = layerById(id); if (!l) return;
  edit(() => {
    // a layer covering everything ([] target) that gets a part now covers just that part
    l.target = mergeTargetPart(l.target.slice(), part);
  });
}
/** take LEDs out of a layer: linked sections/runs that lose LEDs become plain LED ranges */
function removeLedsFromTarget(id, leds) {
  const l = layerById(id); if (!l) return;
  const minus = ledsToRanges(leds); if (!minus.length) return;
  edit(() => {
    const t = l.target.length ? l.target : [{ k: "leds", ranges: [[0, COUNT]] }];
    const hit = rs => rs.some(([a, b]) => minus.some(([c, d]) => c < b && d > a));
    const keep = [], loose = [];
    for (const p of t) {
      const rs = partRanges(p, LIGHTS);
      if (p.k !== "leds" && !hit(rs)) keep.push(p); else loose.push(...rs);
    }
    const rest = subtractLedRanges(loose, minus);
    l.target = rest.length ? [...keep, { k: "leds", ranges: rest }] : keep.length ? keep : [{ k: "leds", ranges: [] }];
  });
}

// ---- painting bulbs ----
/** Paint LEDs (hex "rrggbb", or null to erase) into the focus layer if it's a paint layer, else the top-most paint layer, else a new "Paint" layer on top. */
function paintLeds(leds, hex) {
  leds = (leds || []).map(Number).filter(p => p >= 0 && (!COUNT || p < COUNT)); if (!leds.length) return null;
  hex = hex == null ? null : String(hex).replace("#", "").toLowerCase();
  let ly = focusLayer()?.kind === "paint" ? focusLayer() : [...L].reverse().find(l => l.kind === "paint");
  if (!ly && hex === null) return null;
  edit(() => {
    if (!ly) {
      ly = normLayer({ kind: "paint", n: "Paint", paint: {}, target: [], col: [[0, 0, 0]] }, { count: COUNT });
      L.push(ly);
    }
    ly.paint ||= {};
    if (hex === null) { for (const p of leds) delete ly.paint[p]; }
    else {
      for (const p of leds) ly.paint[p] = hex;
      // painting outside the layer's target extends it
      if (ly.target.length) {
        const have = resolveTarget(ly, LIGHTS, COUNT), out = leds.filter(p => !have.some(([a, b]) => p >= a && p < b));
        if (out.length) ly.target = mergeTargetPart(ly.target.slice(), { k: "leds", ranges: ledsToRanges(out) });
      }
      ly.on = true;
    }
    if (!selIds.has(ly.id)) { selIds = new Set([ly.id]); focusId = ly.id; }
  }, { merge: "paint", light: true });
  emitSelect();
  return ly;
}

// ---------- the compiled build (cached until the build changes) ----------
let buildVer = 0, compiled = null, compiledKey = "", stillCache = null, stillKey = "";
function getCompiled() {
  const key = buildVer + "|" + lightsVer + "|" + COUNT + "|" + MAXSEG;
  if (!compiled || compiledKey !== key) { compiled = compileBuild(L, { count: COUNT, maxseg: MAXSEG, lights: LIGHTS }); compiledKey = key; }
  return compiled;
}
function buildSegCount() { return getCompiled().total; }
/** the build's colors per LED (raw, no gamma): still when t is null/undefined, else animated at t seconds */
function renderBuild(t = null) {
  const comp = getCompiled();
  if (t === null || t === undefined) {
    if (stillCache && stillKey === compiledKey) return stillCache;
    stillKey = compiledKey;
    return (stillCache = renderLayerColors(L, { count: COUNT, t: null, lights: LIGHTS, compiled: comp }));
  }
  return renderLayerColors(L, { count: COUNT, t, lights: LIGHTS, compiled: comp });
}
// The animated build "now": the draft strip and the stage each repaint ~60 times a second
// from their own loops; they share one rendered frame (and its gamma-corrected copy)
// instead of each running the effect engine.
const animNow = { at: -1e9, key: "", cols: null, gcols: null };
function animatedNow() {
  const now = performance.now(); getCompiled();
  if (animNow.key !== compiledKey || now - animNow.at > 20) {
    animNow.cols = renderBuild((now - t0) / 1000); animNow.gcols = null; animNow.at = now; animNow.key = compiledKey;
  }
  return animNow;
}
const ownerAt = led => StudioModel.ownerAtIn(getCompiled(), led);
/** colors of any list of layers (pattern / effect previews): still or animated */
// Animated previews of other layer sets (the effect picker) get their own engine (WledSim.fork):
// sharing the build's would swap its segments back and forth every frame.
let prevSim = null, prevSimOf = null;
function previewSim() {
  const main = window.WledSim;
  if (!main || typeof main.fork !== "function") return main;
  if (prevSimOf !== main) { prevSimOf = main; try { prevSim = main.fork(); } catch { prevSim = null; } }
  return prevSim && prevSim.engine ? prevSim : main;     // the main one until the fork's wasm is up
}
function previewColors(layers, t = null) { return renderLayerColors(layers, { count: COUNT, t, lights: LIGHTS, sim: t === null ? null : previewSim() }); }
// v2 helpers used by older previews: color of LED p in a list of WLED-style segments
function colorAt(layers, p) { for (let i = layers.length - 1; i >= 0; i--) if (layers[i].on && layers[i].stop !== undefined && covers(layers[i], p)) return layers[i].col[0]; return null; }
const buildColorAt = p => renderBuild()[p] || null;

// ---------- this controller's lights from the layouts ----------
let lightsVer = 0, lightsLoaded = false, lightsT = 0, lastImport = null;
const lightsListeners = new Set();
function onLights(fn) { lightsListeners.add(fn); if (lightsLoaded) { try { fn(LIGHTS); } catch (e) { console.warn(e); } } return () => lightsListeners.delete(fn); }
let lightsReadyResolve;
const lightsReady = new Promise(r => { lightsReadyResolve = r; });
async function getJson(url) {
  const r = await timedFetch(url, { headers: { Accept: "application/json" }, cache: "no-store" }, 10000);
  if (!r.ok) { const e = new Error(url + " → HTTP " + r.status); e.status = r.status; throw e; }
  return r.json();
}
// The same answer as GET /api/controllers/:id/lights, put together from the layouts (older servers)
async function lightsFromLayouts(cid) {
  const list = (await getJson("/api/layouts")).layouts || [];
  const layouts = [];
  for (const s of list.filter(l => (l.controllers || []).includes(cid))) {
    try {
      const l = await getJson("/api/layouts/" + encodeURIComponent(s.id));
      layouts.push({ id: l.id, name: l.name, updatedAt: l.updatedAt,
        runs: (l.runs || []).filter(r => r.controllerId === cid).map(r => ({ id: r.id, name: r.name || "Run", start: r.start | 0, count: r.count | 0, reverse: !!r.reverse })),
        sections: (l.sections || []).filter(x => x.controllerId === cid).map(x => ({ id: x.id, name: x.name || "Section", color: x.color, ranges: x.ranges || [] })) });
    } catch {}
  }
  const all = layouts.flatMap(l => l.runs.map(r => ({ a: r.start, b: r.start + r.count, layoutId: l.id, runId: r.id }))).filter(x => x.b > x.a);
  const used = mergeLedRanges(all.map(x => [x.a, x.b]));
  const overlaps = [];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const a = Math.max(all[i].a, all[j].a), b = Math.min(all[i].b, all[j].b);
    if (b > a) overlaps.push({ a, b, runs: [all[i], all[j]].map(x => ({ layoutId: x.layoutId, runId: x.runId })) });
  }
  return { controllerId: cid, layouts, used, total: rangesCount(used), nextFree: all.reduce((n, x) => Math.max(n, x.b), 0), overlaps };
}
async function loadLights() {
  if (!SERVER_MODE || !CID) { lightsReadyResolve(null); return null; }
  let data = null;
  try { data = await getJson("/api/controllers/" + encodeURIComponent(CID) + "/lights"); }
  catch (e) { if (e.status === 404 || e.status === 405) { try { data = await lightsFromLayouts(CID); } catch {} } }
  if (!data || !Array.isArray(data.layouts)) { lightsReadyResolve(LIGHTS); return LIGHTS; }
  const before = JSON.stringify(LIGHTS);
  LIGHTS = data; lightsLoaded = true; lightsReadyResolve(LIGHTS);
  if (JSON.stringify(LIGHTS) !== before) {
    lightsVer++;
    // the build was just copied from the lights: link it to the sections now that they're known
    if (lastImport && !dirty && COUNT) { L = layersFromSegs(lastImport, { lights: LIGHTS, count: COUNT }); syncSel(); sentSnap = snapshot(); }
    for (const fn of lightsListeners) { try { fn(LIGHTS); } catch (e) { console.warn(e); } }
    if (COUNT) {
      renderAll();
      // a linked section changed under a build that's on the lights
      if (sentSnap && diffDraft().n) { dirty = true; renderSendState(); if (autoSend) { clearTimeout(pushT); pushT = setTimeout(send, 150); } }
    }
  }
  return LIGHTS;
}
function loadLightsSoon() { clearTimeout(lightsT); lightsT = setTimeout(loadLights, 400); }
if (SERVER_MODE && CID) {
  loadLights();
  import(new URL("js/sse.js", location.href).href).then(({ subscribe }) => subscribe("layouts", loadLightsSoon)).catch(() => {});
} else lightsReadyResolve(null);
const needsLights = () => L.some(l => l.target.some(p => p.k !== "leds"));

// ---------- rendering ----------
let renderSoonT = 0, listSoonT = 0;
function renderListSoon() { if (!listSoonT) listSoonT = setTimeout(() => { listSoonT = 0; callIf("renderLayers"); }, 150); }
function renderAll() {
  clearTimeout(renderSoonT); renderSoonT = 0; clearTimeout(listSoonT); listSoonT = 0;
  syncSel(); buildVer++;
  callIf("renderLayers"); callIf("renderEditor");
  drawBuild(); renderDraft(); emitSelectIfChanged();
}
// list + editor a moment later (during paint strokes / drags)
function renderAllSoon() {
  buildVer++;
  if (!renderSoonT) renderSoonT = setTimeout(() => { renderSoonT = 0; callIf("renderLayers"); callIf("renderEditor"); renderDraft(); }, 150);
}

// ---------- sending ----------
let pushT = null, sceneAsk = null;   // sceneAsk: the "Save it as a scene?" card
function changed() {
  buildVer++;
  // the draft changed again: a "Save it as a scene?" offer was for what was sent, so it goes away
  if (sceneAsk && !sceneAsk.contains(document.activeElement)) closeSceneAsk();
  dirty = true; renderSendState();
  if (autoSend) { clearTimeout(pushT); pushT = setTimeout(autoPush, 150); }
}
// Auto-send: one send at a time. Edits made while a send is on its way (a paint stroke, a
// slider drag) are sent once it's done, as a single catch-up send, instead of queueing a
// send per pause behind a slow controller.
let sending = null, sendAgain = false;
function autoPush() {
  if (!autoSend) return;
  if (sending) { sendAgain = true; return; }
  sending = send().finally(() => { sending = null; if (sendAgain) { sendAgain = false; autoPush(); } });
}
function renderSendState() {
  const s = $("#sendstate");
  if (s) {
    s.textContent = autoSend ? "Every change goes straight to the lights" : dirty ? "Not sent: the lights are showing something else" : "The lights are showing your build";
    s.classList.toggle("dirty", dirty && !autoSend);
  }
  for (const id of ["#send", "#draftsend"]) { const b = $(id); if (b) b.disabled = autoSend; }
  renderDraft();
}
// ---- the draft rollup: what's in the build, what changed since it was last sent ----
let sentSnap = new Map();   // layer id → JSON of the layer (with its resolved LEDs) as the lights last got it; null = lights show something else
const layerSnap = (l, comp) => JSON.stringify([l, (comp && comp.ranges[l.id]) || resolveTarget(l, LIGHTS, COUNT)]);
function snapshot() { return new Map(L.map(l => [l.id, layerSnap(l)])); }
function diffDraft() {
  const snap = sentSnap;
  if (snap === null) return { snap, st: new Map(), removed: [], n: 0 };
  const st = new Map();
  const comp = getCompiled();
  for (const l of L) st.set(l.id, !snap.has(l.id) ? "new" : snap.get(l.id) !== layerSnap(l, comp) ? "changed" : "");
  const ids = new Set(L.map(l => l.id)), removed = [...snap.keys()].filter(id => !ids.has(id));
  const order = L.map(l => l.id).filter(id => snap.has(id)), was = [...snap.keys()].filter(id => ids.has(id));
  const moved = order.join() !== was.join();
  const n = [...st.values()].filter(Boolean).length + removed.length + (moved ? 1 : 0);
  return { snap, st, removed, moved, n };
}
function draftRowsHtml(d) {
  return L.slice().reverse().map(s => {
    const i = L.indexOf(s), st = d.st.get(s.id) || "";
    const cols = s.kind === "paint" ? `<span class="dcols">${[...new Set(Object.values(s.paint || {}))].slice(0, 6).map(h => `<i style="background:#${h}"></i>`).join("")}</span>`
      : s.kind === "pattern" && s.pattern ? `<span class="dcols">${s.pattern.colors.map(c => `<i style="background:${c}"></i>`).join("")}</span>`
      : colorMode(s.fx) === "fixed" ? `<span class="dstrip" style="background:${fixedCss(s.fx)}"></span>`
      : (s.pal && WledSim.paletteCss(s)) ? `<span class="dstrip" style="background:${WledSim.paletteCss(s)}"></span>`
      : `<span class="dcols">${s.col.filter((c, k) => k === 0 || !isBlack(c)).map(c => `<i style="background:${hex(c)}"></i>`).join("")}</span>`;
    const what = s.kind === "paint" ? "Painted" : s.kind === "custom" ? "Custom effect" : (s.kind === "pattern" ? "Pattern · " : "") + fxName(s.fx);
    return `<div class="row${s.on ? "" : " off"}${selIds.has(s.id) ? " focus" : ""}" data-id="${esc(s.id)}" title="Click to select this layer">${cols}
      <span class="nm">${esc(layerName(s, i))}</span><span class="meta">${esc(targetSummary(s))} · ${esc(what)}</span>
      ${st ? `<span class="dtag ${st}" title="${st === "new" ? "Added since you last sent" : "Changed since you last sent"}">${st}</span>` : ""}${s.on ? "" : `<span class="dtag">hidden</span>`}</div>`;
  }).join("") + (d.removed.length ? (() => {
    // removed since the last send: their names (from the snapshot), in one row
    const names = d.removed.map(id => { try { const [l] = JSON.parse(d.snap.get(id)); return layerName(l); } catch { return ""; } }).filter(Boolean);
    const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "");
    return `<div class="row off"><span class="nm muted">${d.removed.length} layer${d.removed.length === 1 ? "" : "s"} removed${shown ? `: ${esc(shown)}` : ""}</span><span class="dtag removed" title="Removed since you last sent: the lights still show them until you send">removed</span></div>`;
  })() : "");
}
let draftT = 0;
function renderDraft() { if (!draftT) draftT = requestAnimationFrame(() => { draftT = 0; renderDraftNow(); }); }
function renderDraftNow() {
  const d = diffDraft(), comp = getCompiled();
  const changedN = [...d.st.values()].filter(x => x === "changed").length, newN = [...d.st.values()].filter(x => x === "new").length, removedN = d.removed.length;
  const sum = `<b>${L.length} layer${L.length === 1 ? "" : "s"}</b>` +
    (d.snap === null ? ` · <span class="warn">the lights are showing something else</span>`
      : d.n ? ` · <span class="warn">${[changedN && changedN + " changed", newN && newN + " new", removedN && removedN + " removed", d.moved && "reordered"].filter(Boolean).join(", ")}</span>`
      : ` · <span class="ok">✓ on the lights</span>`);
  for (const id of ["#draftsum", "#draftsum2"]) { const el = $(id); if (el) el.innerHTML = sum; }
  const segEl = $("#segcount");
  if (segEl) {
    segEl.textContent = `${comp.total} / ${MAXSEG} segments`;
    segEl.classList.toggle("over", comp.over);
    segEl.title = comp.over ? `Your build needs ${comp.total} WLED segments; this controller allows ${MAXSEG}. Combine or hide layers, or simplify patterns.` : `WLED runs each layer as one or more segments. This build uses ${comp.total} of the ${MAXSEG} this controller allows.`;
  }
  const dlg = $("#draftdlg");
  if (dlg?.open) {
    $("#draftlist").innerHTML = draftRowsHtml(d) || `<p class="muted">Your draft is empty. Add a layer, or paint some bulbs.</p>`;
    if (comp.problems.length) $("#draftlist").insertAdjacentHTML("afterbegin", `<div class="draftwarn warn">${comp.problems.slice(0, 6).map(p => `${esc(layerName(layerById(p.layerId), layerIndex(p.layerId)))}: ${esc(p.msg)}`).join("<br>")}</div>`);
    if (COUNT && $("#cvDraft")) { const [ctx, W] = sizeCanvas($("#cvDraft"), 14); const cols = renderBuild(); stripRow(ctx, W, 0, 14, p => gam(cols[p])); }
  }
  if (COUNT) cacheSet("draft", { v: 3, L, focusId, dirty: dirty && !autoSend });   // an unsent draft survives a reload
  const badge = d.snap === null ? "•" : d.n ? String(d.n) : "";
  const dot = $("#draftdot"); if (dot) { dot.hidden = !badge || autoSend; dot.textContent = badge; }
  const lbl = $("#gocartlbl"); if (lbl) lbl.textContent = dirty && !autoSend && badge && badge !== "•" ? `Review (${badge})` : "Review";
  $("#gocart")?.classList.toggle("primary", false);
  $("#send")?.classList.toggle("primary", true);
  const u = $("#undo"), r = $("#redo"); if (u) u.disabled = !canUndo(); if (r) r.disabled = !canRedo();
}
function openDraft() { const d = $("#draftdlg"); if (!d) return; if (!d.open) d.showModal(); renderDraftNow(); }
document.addEventListener("click", e => {
  const r = e.target.closest("#draftlist [data-id]"); if (r) setFocus(r.dataset.id);
});

/** Restore the draft cached in this browser (v3, or a v2 { L, focus }). → true if a dirty draft came back. */
function restoreDraft(saved = cache.draft) {
  if (!saved?.dirty || !saved.L?.length) return false;
  L = saved.L.map(norm);
  const f = saved.v === 3 ? saved.focusId : L[clamp(saved.focus || 0, 0, L.length - 1)]?.id;
  selIds = new Set(f ? [f] : []); focusId = f ?? null; syncSel();
  dirty = true; renderAll(); renderSendState();
  return true;
}
/** The build becomes what the lights show now (WLED's segments, linked to sections where they match). */
async function importState() {
  const st = await api("/json/state");
  const segs = (st.seg || []).filter(s => s.stop > s.start);
  lastImport = segs;
  L = layersFromSegs(segs, { lights: LIGHTS, count: COUNT });
  devSegs = (st.seg || []).length;
  const main = L[clamp(segs.findIndex(s => s.id === st.mainseg), 0, Math.max(0, L.length - 1))];
  selIds = new Set(main ? [main.id] : []); focusId = main?.id ?? null; checked.clear();
  power = st.on; if ($("#bri")) $("#bri").value = st.bri; if ($("#tt")) $("#tt").value = (st.transition ?? 7) / 10;
  callIf("renderPower"); if (typeof setPlaying === "function") setPlaying(st.on ? st.pl : -1);
  dirty = false; sentSnap = snapshot(); renderSendState(); renderAll(); emitSelect();
}

async function send() {
  if (SERVER_MODE && needsLights() && !lightsLoaded) { status("Loading the layout's sections…"); await Promise.race([lightsReady, sleep(8000)]); }
  const comp = compileBuild(L, { count: COUNT, maxseg: MAXSEG, lights: LIGHTS });
  if (comp.over) return status(`Your build needs ${comp.total} WLED segments; this controller allows ${MAXSEG}. Hide or combine layers, or simplify patterns`, true);
  // what is being sent: edits made while it's on its way stay unsent (dirty)
  const sentNow = snapshot(), sentSig = JSON.stringify(L);
  try {
    if (comp.segs.some(s => s._kind === "custom") && typeof sendCustom === "function") await sendCustom(comp);
    else await sendCompiled(comp);
    lastImport = null;
    power = true; dirty = JSON.stringify(L) !== sentSig; sentSnap = sentNow; callIf("renderPower"); renderSendState();
    // The lights now show the build: watch the real thing instead of the preview.
    if (livePaused) setLivePaused(false);
    callIf("stopPreview");
    return true;
  } catch (e) { status("Couldn't send: " + e.message, true); return false; }
}
/**
 * Put compiled segments on the lights. WLED only keeps per-LED colors ("i") on a
 * segment that already exists, so the segments go first and painted colors
 * follow in a second message. Segments the controller had beyond these are cleared.
 */
async function sendCompiled(comp, extra = {}) {
  const fseg = Math.max(0, comp.owners.indexOf(focusId));
  const seg = comp.segs.map((s, i) => { const o = { id: i, ...wledSeg(s), sel: i === fseg }; if (o.i) { delete o.i; o.frz = false; } return o; });
  for (let k = seg.length; k < devSegs; k++) seg.push({ id: k, stop: 0 });
  await api("/json/state", { on: true, mainseg: comp.segs.length ? fseg : 0, ...extra, seg });
  const painted = comp.segs.map((s, i) => (s.i ? { id: i, i: s.i } : null)).filter(Boolean);
  if (painted.length) await api("/json/state", { seg: painted });
  devSegs = comp.segs.length;
}
/** the build as WLED segments for a preset (scenes): [{id, …}] padded with cleared slots up to MAXSEG */
function buildSegs({ pad = true } = {}) {
  const comp = compileBuild(L, { count: COUNT, maxseg: MAXSEG, lights: LIGHTS });
  const fseg = Math.max(0, comp.owners.indexOf(focusId));
  const seg = comp.segs.map((s, i) => ({ id: i, ...wledSeg(s), sel: i === fseg }));
  if (pad) for (let k = seg.length; k < MAXSEG; k++) seg.push({ id: k, stop: 0 });
  return { seg, mainseg: seg.length ? fseg : 0, comp };
}

// ---------- the strips ----------
const cvLive = $("#cvLive"), cvBuild = $("#cvBuild");
const STRIP_H = 22, SEL_H = 3, TICK_H = 0;   // the stage shows LED numbers; the strip only marks the selected layers under it
// Canvas widths come from a ResizeObserver, so drawing a strip each animation frame
// doesn't force the browser to lay out the page to read clientWidth.
const cvWidth = new WeakMap();
const cvRO = typeof ResizeObserver === "function" ? new ResizeObserver(es => {
  let strips = false;
  for (const e of es) { const was = cvWidth.get(e.target); cvWidth.set(e.target, e.contentRect.width); if (was !== e.contentRect.width && (e.target === cvLive || e.target === cvBuild)) strips = true; }
  if (strips) { drawLive(); if (!rafB) rafB = requestAnimationFrame(() => { rafB = 0; drawBuildNow(); }); }
}) : null;
function canvasWidth(cv) {
  let w = cvWidth.get(cv);
  if (w === undefined) { cvRO?.observe(cv); w = cv.clientWidth; cvWidth.set(cv, w); }
  else if (!w) { w = cv.clientWidth; if (w) cvWidth.set(cv, w); }        // was hidden: read it again (cheap while hidden)
  return w || cv.parentElement?.clientWidth || 300;
}
function sizeCanvas(cv, H) {
  const W = canvasWidth(cv), dpr = devicePixelRatio || 1, ctx = cv.getContext("2d");
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.height = H + "px"; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  return [ctx, W];
}
// theme colors for the canvases (tokens.css); re-read when the theme changes
let themeTok = null;
function tok(k) {
  if (!themeTok) {
    const cs = getComputedStyle(document.documentElement), v = (n, f) => cs.getPropertyValue(n).trim() || f;
    themeTok = { strip: v("--strip-bg", "#000"), row: v("--canvas-row", "#1b1f27"), rowFocus: v("--canvas-row-focus", "#24365a"),
      select: v("--canvas-select", "#6aa8ff"), text: v("--canvas-text", "#8a91a0") };
  }
  return themeTok[k];
}
document.addEventListener("themechange", () => { themeTok = null; draw(); });
// One row of LED colors: written into a COUNT×1 image and stretched (no smoothing), instead
// of a fillRect + color string per LED. Dark (null) LEDs show the strip background.
// One scratch image per strip: Safari copies a canvas source lazily (when it paints), so a
// scratch shared by the live and draft strips showed the live colors on the draft (flicker).
const stripImgs = new WeakMap();
// The LEDs the strips show, in order. A controller can be set up for more LEDs than its layouts
// draw (300 set up, 157 hung): showing all of them left the strips half dark however the
// layers were set. With layouts, the strips show the LEDs the layouts use plus any LED a layer
// covers (an "All lights" layer still shows them all). null: every LED, 0…COUNT-1.
let stripMapKey = "", stripMap = null;
function stripLeds() {
  const comp = getCompiled();
  if (stripMapKey === compiledKey) return stripMap;
  stripMapKey = compiledKey; stripMap = null;
  const used = LIGHTS?.used;
  if (!COUNT || !Array.isArray(used) || !used.length) return null;
  const on = new Uint8Array(COUNT);
  const mark = rs => { for (const [a, b] of rs || []) for (let p = Math.max(0, a); p < Math.min(COUNT, b); p++) on[p] = 1; };
  mark(used);
  for (const l of L) mark(comp.ranges[l.id] || resolveTarget(l, LIGHTS, COUNT));     // hidden layers too: hiding one doesn't resize the strip
  let n = 0; for (let p = 0; p < COUNT; p++) n += on[p];
  if (!n || n === COUNT) return null;
  stripMap = new Int32Array(n);
  for (let p = 0, j = 0; p < COUNT; p++) if (on[p]) stripMap[j++] = p;
  return stripMap;
}
// first index in the strip at or after LED p
function stripIndex(map, p) { let lo = 0, hi = map.length; while (lo < hi) { const m = (lo + hi) >> 1; if (map[m] < p) lo = m + 1; else hi = m; } return lo; }
// the LED under x (CSS pixels from the strip's left edge) of a strip w wide
function stripLedAt(x, w) { const map = stripLeds(), n = map ? map.length : COUNT, j = clamp(Math.floor(x / w * n), 0, n - 1); return map ? map[j] : j; }
function stripRow(ctx, W, y, h, colorAt) {
  ctx.fillStyle = tok("strip"); ctx.fillRect(0, y, W, h);
  if (!COUNT) return;
  const map = stripLeds(), N = map ? map.length : COUNT;
  let stripImg = stripImgs.get(ctx.canvas);
  if (!stripImg || stripImg.n !== N) {
    stripImg = { cv: document.createElement("canvas"), n: N };
    stripImg.cv.width = N; stripImg.cv.height = 1;
    stripImg.img = stripImg.cv.getContext("2d").createImageData(N, 1);
    stripImgs.set(ctx.canvas, stripImg);
  }
  const d = stripImg.img.data;
  for (let k = 0, j = 0; k < N; k++, j += 4) {
    const c = colorAt(map ? map[k] : k);
    if (c) { d[j] = c[0]; d[j + 1] = c[1]; d[j + 2] = c[2]; d[j + 3] = 255; } else d[j + 3] = 0;
  }
  stripImg.cv.getContext("2d").putImageData(stripImg.img, 0, 0);
  const sm = ctx.imageSmoothingEnabled; ctx.imageSmoothingEnabled = false;
  ctx.drawImage(stripImg.cv, 0, 0, N, 1, 0, y, W, h);
  ctx.imageSmoothingEnabled = sm;
}
let rafL = 0, rafB = 0;
function drawLive() { if (cvLive && !rafL) rafL = requestAnimationFrame(() => { rafL = 0; drawLiveNow(); }); }
function drawBuild() { buildVer++; redrawBuild(); }
// redraw the strip / stage without invalidating the compiled build (selection changes: the bar under the strip, the stage outline)
function redrawBuild() { if (!rafB) rafB = requestAnimationFrame(() => { rafB = 0; drawBuildNow(); emitBuild(); }); }
function draw() { drawLive(); redrawBuild(); }   // resize / theme: same build, just repaint
function drawLiveNow() {
  if (!cvLive || (cvWidth.has(cvLive) && !cvWidth.get(cvLive))) return;   // hidden (phones: the stage shows the live view)
  const [ctx, W] = sizeCanvas(cvLive, STRIP_H); if (!COUNT) return;
  if (!frame) { ctx.fillStyle = tok("strip"); ctx.fillRect(0, 0, W, STRIP_H); return; }
  const m = frame.length / 3;
  stripRow(ctx, W, 0, STRIP_H, p => { const j = Math.min(m - 1, Math.floor(p * m / COUNT)) * 3; return [frame[j], frame[j + 1], frame[j + 2]]; });
}
// The draft strip: the build (animated by the wasm engine when Animate is on),
// a thin bar under the LEDs of the selected layers, and LED numbers.
let effPrev = null, playingPl = -1;   // saved effect previewed on this strip; playlist running on the lights (custom-effects.js)
let animate = false, t0 = performance.now();
function drawBuildNow() {
  if (!cvBuild || (cvWidth.has(cvBuild) && !cvWidth.get(cvBuild))) return;   // hidden: the ResizeObserver redraws it when it shows
  const H = STRIP_H + SEL_H + TICK_H;
  const [ctx, W] = sizeCanvas(cvBuild, H); if (!COUNT) return;
  if (effPrev && typeof effMixer === "function") { const mix = effMixer(effPrev.e, (performance.now() - effPrev.t0) / 1000)[2], P = effPrev.e.block + effPrev.e.gap; stripRow(ctx, W, 0, STRIP_H, p => gam(mix(p % P))); }
  else { const cols = animate ? animatedNow().cols : renderBuild(); stripRow(ctx, W, 0, STRIP_H, p => gam(cols[p])); }
  const comp = getCompiled(), map = stripLeds(), px = W / (map ? map.length : COUNT);
  ctx.fillStyle = tok("select");
  for (const id of selIds) {
    ctx.globalAlpha = id === focusId ? .85 : .4;
    for (let [a, b] of comp.ranges[id] || resolveTarget(layerById(id) || {}, LIGHTS, COUNT)) {
      if (map) { a = stripIndex(map, a); b = stripIndex(map, b); }
      if (b > a) ctx.fillRect(a * px, STRIP_H + 1, Math.max((b - a) * px, 1), SEL_H - 1);
    }
  }
  ctx.globalAlpha = 1;
}
// click the draft strip: select the layer lighting that LED (Shift / ⌘: add to the selection)
cvBuild?.addEventListener("click", e => {
  if (!COUNT) return;
  const r = cvBuild.getBoundingClientRect(), p = stripLedAt(e.clientX - r.left, r.width);
  const id = ownerAt(p); if (!id) return;
  if (e.shiftKey || e.metaKey || e.ctrlKey) { const s = new Set(selIds); s.has(id) && s.size > 1 ? s.delete(id) : s.add(id); selectLayers([...s], s.has(id) ? id : focusId); }
  else setFocus(id);
});
// hover: which LED and layer is under the pointer (the strip has no numbers)
cvBuild?.addEventListener("pointermove", e => {
  if (!COUNT) return;
  const r = cvBuild.getBoundingClientRect(), p = stripLedAt(e.clientX - r.left, r.width);
  const id = ownerAt(p), ly = id && layerById(id);
  cvBuild.title = `LED ${p}` + (ly ? ` · ${layerName(ly, L.indexOf(ly))} (click to select it)` : " · dark");
});
addEventListener("resize", draw);
// ~60 fps animation of the draft strip, only while Animate is on and the page is visible
// (no idle rAF wake-ups; the effect picker's preview has its own loop in editor.js).
let lastAnim = 0, animRaf = 0;
function animLoop(ts) {
  animRaf = 0;
  if (document.hidden || !(animate || effPrev)) return;          // visibilitychange / setAnimate restart it
  animRaf = requestAnimationFrame(animLoop);
  if (!COUNT || ts - lastAnim < 12) return;          // every frame at 60 Hz, every 2nd at 120 Hz
  lastAnim = ts;
  // (the stage keeps its own ~60 fps loop while studioBuild.animating: no per-frame change event)
  drawBuildNow();
}
function startAnimLoop() { if (!animRaf && (animate || effPrev) && !document.hidden) animRaf = requestAnimationFrame(animLoop); }
document.addEventListener("visibilitychange", startAnimLoop);
function setAnimate(v) { animate = !!v; if ($("#anim")) $("#anim").checked = animate; redrawBuild(); startAnimLoop(); }
if ($("#anim")) $("#anim").onchange = e => { setAnimate(e.target.checked); setAnimPref(e.target.checked); if (typeof animFx !== "undefined") { animFx = e.target.checked; if ($("#fxanim")) $("#fxanim").checked = animFx; } };
setAnimate(animPref());   // on unless turned off in Settings → Appearance

// ---------- draft bar buttons ----------
const onClick = (sel, fn) => { const el = $(sel); if (el) el.onclick = fn; };
// Send to lights straight from the bar (not from the Review window): a small card offers to keep it as a scene
onClick("#send", async () => { if (await send()) offerScene(); });
onClick("#draftsend", () => send());
onClick("#undo", () => undo());
onClick("#redo", () => redo());
onClick("#gocart", () => openDraft());
onClick("#draftclose", () => $("#draftdlg")?.close());
$("#draftdlg")?.addEventListener("click", e => { if (e.target.id === "draftdlg") e.target.close(); });
onClick("#draftsave", () => {
  $("#draftdlg")?.close();
  if (typeof openLibrary === "function") return openLibrary("scenes");
  const name = prompt("Scene name"); if (name && typeof saveScene === "function") saveScene(0, name).catch(e => status("Couldn't save: " + e.message, true));
});
// ---------- "Save it as a scene?" card (bottom right) ----------
// Quiet: no card for an empty build, one that's already a saved scene, or after "Don't ask again".
function buildIsSavedScene() {
  if (typeof presets === "undefined" || !presets) return false;
  const cur = JSON.stringify(L);
  return Object.values(presets).some(p => p?.studio?.layers && JSON.stringify(p.studio.layers.map(norm)) === cur);
}
function closeSceneAsk() { const el = sceneAsk; sceneAsk = null; if (!el) return; clearTimeout(el._t); el.classList.add("leaving"); setTimeout(() => el.remove(), 220); }
function offerScene() {
  if (ui.noSceneAsk || autoSend || !L.length || typeof saveScene !== "function" || buildIsSavedScene()) return;
  closeSceneAsk();
  const el = document.createElement("div");
  el.className = "toast scene-ask"; el.setAttribute("role", "dialog"); el.setAttribute("aria-label", "Save as a scene");
  el.innerHTML = `<div class="sa-body">
      <div class="sa-title">Sent to the lights</div>
      <div class="sa-text muted">Save it as a scene to use again (and in schedules)?</div>
      <form class="sa-form"><input type="text" class="sa-name" placeholder="Scene name" maxlength="60" aria-label="Scene name" required><button type="submit" class="primary mini">Save</button></form>
      <div class="sa-foot"><button type="button" class="linkish" data-sa="x" title="Close this card">Not now</button><button type="button" class="linkish" data-sa="never" title="Stop offering this after sending (Review → Save as scene… still works)">Don't ask again</button></div>
    </div>
    <button type="button" class="icon-btn icon-btn-sm ghost toast-x" data-sa="x" aria-label="Not now" title="Not now">✕</button>`;
  document.body.append(el); sceneAsk = el;
  const arm = () => { clearTimeout(el._t); el._t = setTimeout(() => { if (sceneAsk === el && !el.contains(document.activeElement)) closeSceneAsk(); }, 12000); };
  el.addEventListener("pointerenter", () => clearTimeout(el._t));
  el.addEventListener("pointerleave", arm);
  el.addEventListener("focusin", () => clearTimeout(el._t));
  el.addEventListener("click", e => {
    const a = e.target.closest("[data-sa]")?.dataset.sa; if (!a) return;
    if (a === "never") { ui.noSceneAsk = true; saveUi(); status("OK. You can still save scenes from Review or the Library"); }
    closeSceneAsk();
  });
  el.addEventListener("keydown", e => { if (e.key === "Escape") { e.stopPropagation(); closeSceneAsk(); } });
  el.querySelector("form").addEventListener("submit", async e => {
    e.preventDefault();
    const name = el.querySelector(".sa-name").value.trim(); if (!name) return;
    if (typeof presetsReady === "function" && !presetsReady()) return;
    const b = el.querySelector("button[type=submit]"); b.disabled = true; b.textContent = "Saving…";
    try { await saveScene(0, name); closeSceneAsk(); window.studioToast?.(`Saved scene “${name}”`, { kind: "success" }); }
    catch (err) { status("Couldn't save: " + err.message, true); b.disabled = false; b.textContent = "Save"; }
  });
  arm();
}

onClick("#grab", async () => {
  const ok = typeof confirmDiscard === "function" ? confirmDiscard() : (!dirty || confirm("Your draft has unsent changes. Replace it with what the lights show?"));
  if (!ok) return;
  checkpoint(false);
  try { await importState(); status("Your draft now matches the lights"); } catch (e) { status(e.message, true); }
});
if ($("#auto")) $("#auto").onchange = e => { autoSend = e.target.checked; if (autoSend && dirty) send(); renderSendState(); };
addEventListener("keydown", e => {
  if (!(e.metaKey || e.ctrlKey) || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || "") || document.querySelector("dialog[open]")) return;
  const k = e.key.toLowerCase();
  if (k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
  else if ((k === "z" && e.shiftKey) || k === "y") { e.preventDefault(); redo(); }
});

// ---------- the build for other modules (the stage, layouts) ----------
//   studioBuild.layers / getLayers() → the layers (live array / a copy)
//   .count, .focus (index), .focusId, .selIds, .maxseg, .ready, .animating, .controllerId, .lights
//   .onChange(fn) → unsub (rAF-batched, after every build change), .onSelect(fn(ids, focusId)) → unsub
//   .colors(tSec?) → [[r,g,b]|null] per LED as the strips show them (gamma applied; animated when Animate is on)
//   .live() → latest live-view RGB bytes, .onLive(fn) → unsub
//   .replaceLayers(list) (undoable), .status(msg, err), .mount
const sbBuildListeners = new Set(), sbLiveListeners = new Set();
const stillGam = { key: "", lut: null, cols: null };   // the still build, gamma applied (studioBuild.colors())
function emitBuild() { for (const fn of sbBuildListeners) { try { fn(window.studioBuild); } catch (e) { console.warn(e); } } }
function emitLive() { for (const fn of sbLiveListeners) { try { fn(frame); } catch (e) { console.warn(e); } } }
const SB = {
  get layers() { return L; },
  getLayers: () => structuredClone(L),
  get count() { return COUNT; },
  get focus() { return focus; },
  get focusId() { return focusId; },
  get selIds() { return [...selIds]; },
  get animating() { return animate || !!effPrev; },
  get maxseg() { return MAXSEG; },
  get ready() { return !!COUNT; },
  get lights() { return LIGHTS; },
  controllerId: CID,
  mount: $("#studio-layout"),
  onChange(fn) { sbBuildListeners.add(fn); return () => sbBuildListeners.delete(fn); },
  onSelect(fn) { sbSelectListeners.add(fn); return () => sbSelectListeners.delete(fn); },
  onLive(fn) { sbLiveListeners.add(fn); return () => sbLiveListeners.delete(fn); },
  onLights,
  live: () => frame,
  replaceLayers(list) {
    edit(() => { L = list.map(o => newLayer(o)); selIds = new Set(L[0] ? [L[0].id] : []); focusId = L[0]?.id ?? null; });
    emitSelect();
  },
  status: (msg, err) => status(msg, err),
  colors(t) {
    if (!COUNT) return [];
    if (effPrev && typeof effMixer === "function") { const mix = effMixer(effPrev.e, (performance.now() - effPrev.t0) / 1000)[2], P = effPrev.e.block + effPrev.e.gap; return Array.from({ length: COUNT }, (_, p) => gam(mix(p % P))); }
    if (animate && t == null) { const a = animatedNow(); return a.gcols || (a.gcols = a.cols.map(c => c && gam(c))); }
    if (!animate) { getCompiled(); if (stillGam.key !== compiledKey || stillGam.lut !== gLut) { stillGam.cols = renderBuild().map(c => c && gam(c)); stillGam.key = compiledKey; stillGam.lut = gLut; } return stillGam.cols; }
    return renderBuild(t).map(c => c && gam(c));
  },
};
// Older code assigns window.studioBuild = {…}: keep this object, and only take over keys it doesn't have.
Object.defineProperty(window, "studioBuild", {
  configurable: true, enumerable: true,
  get: () => SB,
  set: v => { if (v && typeof v === "object") for (const k of Object.keys(v)) if (!(k in SB)) SB[k] = v[k]; },
});

// live view over WLED's websocket ({"lv":true} → binary 'L' frames of RGB)
let ws = null;
let lastWsMsg = 0, lastFrame = 0, liveElsewhere = false, lastProbe = 0;
function takeLive() { if (ws && ws.readyState === 1) { ws.send(JSON.stringify({ lv: true })); lastFrame = performance.now(); } liveElsewhere = false; renderLivePause(); }
function connectWs() {
  if (ws) return;
  let me;
  try { me = ws = new WebSocket(WS_URL); } catch { return; }
  lastWsMsg = lastFrame = performance.now(); liveElsewhere = false;
  ws.binaryType = "arraybuffer";
  ws.onopen = () => { if (ws !== me) return; if (!livePaused) ws.send(JSON.stringify({ lv: true })); renderLivePause(); };
  ws.onmessage = ev => {
    if (ws !== me) return;
    lastWsMsg = performance.now();
    if (typeof ev.data === "string") {
      try {
        const d = JSON.parse(ev.data);
        if (d.state) { power = d.state.on; if ($("#bri")) $("#bri").value = d.state.bri; callIf("renderPower"); if (typeof setPlaying === "function") setPlaying(d.state.on ? d.state.pl : -1); }
        if (d.info) {
          renderPowerChip(d.info);
          // frames stopped but the socket answers: the live view went to another device. Take it back once that one's gone.
          if (performance.now() - lastFrame > 6000 && !livePaused) {
            if (d.info.ws <= 1) takeLive(); else if (!liveElsewhere) { liveElsewhere = true; renderLivePause(); }
          }
        }
      } catch {}
      return;
    }
    lastFrame = performance.now();
    if (liveElsewhere) { liveElsewhere = false; renderLivePause(); }
    const b = new Uint8Array(ev.data);
    if (b[0] !== 76 || livePaused) return;       // 'L'
    frame = b.subarray(b[1] === 2 ? 4 : 2);      // v2 = 2D header with width/height
    drawLive();
    emitLive();
  };
  const opened = performance.now();
  // The server ends the live view every few minutes; reconnect straight away
  // after a long session, and wait a little after a quick failure.
  ws.onclose = () => {
    if (ws !== me) return; ws = null;
    const longLived = performance.now() - opened > 60000;
    if (!longLived) { $("#livedot")?.classList.remove("ok"); if ($("#livenote")) $("#livenote").textContent = "reconnecting…"; }
    setTimeout(() => { if (!document.hidden && !studioPoweredOff) connectWs(); }, longLived ? 0 : 3000);
  };
}
function dropWs() { const old = ws; ws = null; if (old) { old.onclose = null; try { old.close(); } catch {} } }
// A phone that slept can leave the socket looking open but dead. WLED streams
// the live view to one device at a time, so when frames stop, first ask
// whether the socket is alive ({"v":true}) instead of reconnecting, which would
// grab the stream back from whoever is watching. No reply at all: reconnect.
setInterval(() => {
  if (document.hidden || !ws || ws.readyState !== 1 || livePaused) return;
  const now = performance.now();
  if (now - lastWsMsg > 15000) { dropWs(); connectWs(); return; }
  if (now - lastFrame > 6000 && now - lastProbe > (liveElsewhere ? 10000 : 5000)) { lastProbe = now; ws.send('{"v":true}'); }
}, 3000);
// Changes made on other devices: presets.json's modified time is in /json/info
// (cheap to check); the studio file is small, so it's simply re-read.
let lastPmt = null;
setInterval(async () => {
  if (document.hidden || !COUNT || lockDepth || storeFlushing) return;
  try {
    const info = await api("/json/info"); renderPowerChip(info);
    const pmt = info.fs?.pmt;
    if (lastPmt !== null && pmt !== lastPmt && typeof loadPresets === "function") await loadPresets();
    lastPmt = pmt;
    const before = JSON.stringify(store);
    if (await loadStore() && JSON.stringify(store) !== before) renderStoreViews();
  } catch {}
}, 45000);
let hiddenAt = 0;
// The live view's connection is closed while the page is hidden: the
// controller only has room for a few connections.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { hiddenAt = Date.now(); dropWs(); $("#livedot")?.classList.remove("ok"); if ($("#livenote")) $("#livenote").textContent = "paused while hidden"; return; }
  if (!ws || ws.readyState > 1) { dropWs(); connectWs(); }
  if (COUNT && Date.now() - hiddenAt > 60000) { callIf("loadPresets"); loadStore().then(renderStoreViews); loadLights(); }   // back after a while: catch up
});
// Pausing stops the controller streaming frames to this page; the lights are unaffected.
let livePaused = false;
function renderLivePause() {
  const up = ws && ws.readyState === 1;
  $("#livedot")?.classList.toggle("ok", up && !livePaused && !liveElsewhere);
  if ($("#livenote")) $("#livenote").textContent = !up ? "reconnecting…" : livePaused ? "paused" : liveElsewhere ? "showing on another device" : "live";
  if ($("#livetake")) $("#livetake").hidden = !(up && liveElsewhere && !livePaused);
  if ($("#livepause")) { $("#livepause").textContent = livePaused ? "Resume" : "Pause"; $("#livepause").classList.toggle("on", livePaused); }
}
function setLivePaused(v) {
  livePaused = v;
  if (ws && ws.readyState === 1 && (!v || !liveElsewhere)) ws.send(JSON.stringify({ lv: !v }));
  if (!v) { lastFrame = performance.now(); liveElsewhere = false; }
  renderLivePause();
}
onClick("#livepause", () => setLivePaused(!livePaused));
onClick("#livetake", takeLive);
