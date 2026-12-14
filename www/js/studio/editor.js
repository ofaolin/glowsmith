// Glowsmith — studio page: the layer list (left panel), the layer editor
// (right panel), the "Lights" picker and the effect picker.
// Classic script: the studio files share one global scope and load in order
// (see studio.html). The build itself (L, selIds, focusId, edit(), addLayer(),
// compileBuild(), …) belongs to model.js / build.js — see docs/STUDIO-V3.md.
"use strict";

// ---------- small helpers ----------
const isFn = n => typeof globalThis[n] === "function";
const edLayers = () => (typeof L !== "undefined" && Array.isArray(L) ? L : []);
const edLights = () => (typeof LIGHTS !== "undefined" ? LIGHTS : null);
const edSel = () => (isFn("selectedLayers") ? selectedLayers() : []);
const edSelIds = () => (typeof selIds !== "undefined" && selIds ? selIds : new Set());
const edFocusId = () => (typeof focusId !== "undefined" ? focusId : null);
const edIndex = id => edLayers().findIndex(l => l.id === id);
function edRanges(layer) {
  if (!layer || !COUNT) return [];
  try { return isFn("resolveTarget") ? resolveTarget(layer, edLights(), COUNT) : [[0, COUNT]]; } catch { return []; }
}
const rangesLen = rs => rs.reduce((n, [a, b]) => n + Math.max(0, b - a), 0);
const fmtRanges = (rs, max = 3) => rs.slice(0, max).map(([a, b]) => (b - a > 1 ? `${a}–${b - 1}` : `${a}`)).join(", ") + (rs.length > max ? ` +${rs.length - max}` : "");
// "0-49, 60, 70–80" → [[0,50],[60,61],[70,81]] (LED numbers as shown, stop exclusive); null if it doesn't parse
function parseLedText(text) {
  const out = [];
  for (const raw of String(text).split(/[,;\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:\s*[-–—]\s*(\d+))?$/.exec(raw);
    if (!m) return null;
    const a = +m[1], b = m[2] === undefined ? a : +m[2];
    out.push([Math.min(a, b), Math.max(a, b) + 1]);
  }
  return out.length ? mergeRs(out) : null;
}
function mergeRs(rs) {
  const out = [];
  for (const [a, b] of rs.filter(([a, b]) => b > a).map(r => r.slice()).sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}
// the layout section/run a target part points to (null = missing, undefined = can't tell yet)
function partRef(part) {
  if (part.k === "leds") return part;
  const lt = edLights(); if (!lt) return undefined;
  const lay = (lt.layouts || []).find(l => l.id === part.layout); if (!lay) return null;
  return (part.k === "sec" ? lay.sections : lay.runs)?.find(x => x.id === part.id) || null;
}
function partLabel(part) {
  if (isFn("targetLabel")) { try { return targetLabel(part, edLights()); } catch {} }
  if (part.k === "leds") return "LEDs " + fmtRanges(part.ranges || []);
  const r = partRef(part); return r ? r.name || (part.k === "sec" ? "Section" : "Run") : part.k === "sec" ? "Missing section" : "Missing run";
}
function partRanges(part) {
  if (part.k === "leds") return mergeRs(part.ranges || []);
  const r = partRef(part); if (!r) return [];
  return part.k === "sec" ? mergeRs(r.ranges || []) : [[r.start | 0, (r.start | 0) + (r.count | 0)]];
}
const partKey = p => p.k === "leds" ? "leds:" + JSON.stringify(p.ranges) : `${p.k}:${p.layout}:${p.id}`;
function lname(layer) {
  const i = edIndex(layer.id);
  if (isFn("layerName")) { try { return layerName(layer, i); } catch {} }
  return layer.n || (layer.target?.length === 1 && layer.target[0].k !== "leds" ? partLabel(layer.target[0]) : "Layer " + (i + 1));
}
function flashRanges(rs) { try { window.studioStage?.flash?.(rs); } catch {} }
const KIND_LABEL = { effect: "Effect", pattern: "Pattern", paint: "Paint", custom: "Custom" };
const kindOf = l => l.kind || "effect";
function customEffect(l) { const id = l.custom?.effectId; return id && typeof EFFECTS_LIB !== "undefined" ? (EFFECTS_LIB || []).find(e => e.id === id) : null; }
function paintColors(l) { const seen = new Map(); for (const v of Object.values(l.paint || {})) seen.set(v.toLowerCase(), (seen.get(v.toLowerCase()) || 0) + 1); return [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => "#" + c); }

// Tiny pixel icons (16×16 grid, same style as the rest of the app)
const PXI = (d, w = 16) => `<svg class="icon" aria-hidden="true" width="${w}" height="${w}" viewBox="0 0 16 16" fill="currentColor" shape-rendering="crispEdges"><path d="${d}"/></svg>`;
const ICO = {
  grip: PXI("M5 3h2v2H5zM9 3h2v2H9zM5 7h2v2H5zM9 7h2v2H9zM5 11h2v2H5zM9 11h2v2H9z"),
  eye: PXI("M5 4h6v1H5zM3 5h2v1H3zM11 5h2v1h-2zM2 6h1v1H2zM13 6h1v1h-1zM1 7h1v2H1zM14 7h1v2h-1zM2 9h1v1H2zM13 9h1v1h-1zM3 10h2v1H3zM11 10h2v1h-2zM5 11h6v1H5zM7 6h2v4H7zM6 7h4v2H6z"),
  eyeOff: PXI("M2 2h1v1H2zM3 3h1v1H3zM4 4h1v1H4zM5 5h1v1H5zM6 6h1v1H6zM7 7h1v1H7zM8 8h1v1H8zM9 9h1v1H9zM10 10h1v1h-1zM11 11h1v1h-1zM12 12h1v1h-1zM13 13h1v1h-1zM6 4h5v1H6zM11 5h2v1h-2zM13 6h1v1h-1zM14 7h1v2h-1zM1 7h1v2H1zM2 9h1v1H2zM3 10h2v1H3zM5 11h5v1H5z"),
  plus: PXI("M7 3h2v10H7zM3 7h10v2H3z"),
  dup: PXI("M2 2h8v1H2zM2 3h1v7H2zM9 3h1v2H9zM2 10h3v1H2zM5 5h9v1H5zM5 6h1v8H5zM13 6h1v8h-1zM5 13h9v1H5z"),
  trash: PXI("M6 1h4v1H6zM2 3h12v2H2zM3 5h1v10H3zM12 5h1v10h-1zM4 14h8v1H4zM6 7h1v5H6zM9 7h1v5H9z"),
  x: PXI("M3 3h2v2H3zM5 5h2v2H5zM7 7h2v2H7zM9 9h2v2H9zM11 11h2v2h-2zM11 3h2v2h-2zM9 5h2v2H9zM5 9h2v2H5zM3 11h2v2H3z"),
  pick: PXI("M2 2h5v1H2zM2 3h1v4H2zM9 2h5v1H9zM13 3h1v4h-1zM2 9h1v4H2zM2 13h5v1H2zM13 9h1v4h-1zM9 13h5v1H9zM7 7h2v2H7z"),
  brush: PXI("M12 1h2v1h-2zM11 2h3v1h-3zM10 3h3v1h-3zM9 4h3v1H9zM8 5h3v1H8zM7 6h3v1H7zM5 8h3v1H5zM4 9h3v1H4zM3 10h3v2H3zM2 12h3v1H2zM1 13h3v2H1z"),
  eraser: PXI("M9 2h2v1H9zM8 3h4v1H8zM7 4h6v1H7zM6 5h6v1H6zM5 6h6v1H5zM4 7h6v1H4zM3 8h5v1H3zM2 9h5v2H2zM3 11h4v1H3zM4 12h8v1H4z"),
  warn: PXI("M7 1h2v2H7zM6 3h4v2H6zM5 5h6v2H5zM4 7h8v2H4zM3 9h10v2H3zM2 11h12v3H2z"),
};

// ---------- the layer list ----------
// Shown top-most first (later layers paint over earlier ones, like WLED segments).
function swatchCss(l) {
  const k = kindOf(l);
  if (k === "pattern" && l.pattern?.cells?.length) {
    const cs = l.pattern.cells, n = cs.length;
    return `linear-gradient(90deg,${cs.map((c, i) => { const col = c >= 0 ? l.pattern.colors[c] || "#000" : "#0000"; return `${col} ${(i * 100 / n).toFixed(1)}% ${((i + 1) * 100 / n).toFixed(1)}%`; }).join(",")})`;
  }
  if (k === "paint") { const cs = paintColors(l).slice(0, 6); return cs.length > 1 ? `linear-gradient(90deg,${cs.map((c, i) => `${c} ${(i * 100 / cs.length).toFixed(1)}% ${((i + 1) * 100 / cs.length).toFixed(1)}%`).join(",")})` : cs[0] || "repeating-linear-gradient(45deg,#ffffff14 0 3px,#0000 3px 6px)"; }
  if (k === "custom") { const e = customEffect(l), cs = (e?.colors || []).filter(c => c && c !== "off"); if (cs.length) return `linear-gradient(90deg,${cs.map((c, i) => `${c} ${(i * 100 / cs.length).toFixed(1)}% ${((i + 1) * 100 / cs.length).toFixed(1)}%`).join(",")})`; }
  if (FXM.length && colorMode(l.fx) === "fixed") return fixedCss(l.fx);
  try { const css = l.pal && WledSim.paletteCss(l); if (css) return css; } catch {}
  const cs = (l.col || []).filter((c, i) => i === 0 || !isBlack(c)).map(c => hex(c));
  return cs.length > 1 ? `linear-gradient(90deg,${cs.map((c, i) => `${c} ${(i * 100 / cs.length).toFixed(1)}% ${((i + 1) * 100 / cs.length).toFixed(1)}%`).join(",")})` : cs[0] || "#000";
}
function kindMeta(l) {
  const k = kindOf(l);
  if (k === "pattern") { const n = l.pattern?.colors?.length || 0; return `Pattern · ${n} color${n === 1 ? "" : "s"}${l.fx ? " · " + fxName(l.fx) : ""}`; }
  if (k === "paint") { const n = Object.keys(l.paint || {}).length; return `Paint · ${n} bulb${n === 1 ? "" : "s"}`; }
  if (k === "custom") { const e = customEffect(l); return e ? "Custom · " + e.name : l.custom?.effectId ? "Custom · missing effect" : "Custom · none picked"; }
  return fxName(l.fx) + (is2D(l.fx) ? " (2D)" : "") + (l.spc ? ` · ${l.grp} of ${l.grp + l.spc}` : "");
}
function chipsHtml(l, max = 2) {
  const t = l.target || [];
  if (!l.n && t.length === 1 && t[0].k !== "leds" && partRef(t[0])) return "";   // the name already says it
  if (!t.length) return `<span class="tchip all">All lights</span>`;
  const out = t.slice(0, max).map(p => { const miss = partRef(p) === null; return `<span class="tchip${miss ? " miss" : ""}${p.k === "sec" ? " sec" : ""}" ${p.k === "sec" && !miss ? `style="--tc:${esc(partRef(p)?.color || "")}"` : ""} title="${miss ? "This part of the layout no longer exists" : esc(partLabel(p))}">${miss ? ICO.warn : ""}${esc(partLabel(p))}</span>`; });
  if (t.length > max) out.push(`<span class="tchip more">+${t.length - max}</span>`);
  return out.join("");
}
function rowHtml(l, sel, foc) {
  return `<div class="lrow${sel ? " sel" : ""}${foc ? " focus" : ""}${l.on ? "" : " off"}" data-id="${esc(l.id)}" role="option" aria-selected="${sel}" tabindex="${foc ? 0 : -1}">
    <span class="lgrip" title="Drag to move this layer up or down (higher paints over lower)">${ICO.grip}</span>
    <input type="checkbox" class="lchk" ${sel ? "checked" : ""} aria-label="Select ${esc(lname(l))}" title="Select (to change several layers together)">
    <span class="lsw" style="background:${swatchCss(l)}"></span>
    <span class="lmain"><span class="lnm">${esc(lname(l))}</span><span class="lchips">${chipsHtml(l)}</span></span>
    <span class="lmeta" title="${esc(kindMeta(l))}">${esc(kindMeta(l))}</span>
    <button class="leye mini" type="button" title="${l.on ? "Hide this layer (keeps it in your build)" : "Show this layer again"}" aria-pressed="${!l.on}" aria-label="${l.on ? "Hide" : "Show"} ${esc(lname(l))}">${l.on ? ICO.eye : ICO.eyeOff}</button>
  </div>`;
}
function renderLayers() {
  const list = $("#layers"); if (!list) return;
  const layers = edLayers(), sel = edSelIds(), foc = edFocusId();
  if (!ED.drag) {
    list.innerHTML = layers.length ? layers.slice().reverse().map(l => rowHtml(l, sel.has(l.id), l.id === foc)).join("")
      : `<div class="st-empty"><p>Your build is empty.</p><p class="muted">Add a layer, or start from your layout's sections.</p>
         <div class="btns"><button type="button" class="primary mini" data-empty="add">+ Layer</button>${edSectionsAll().length ? `<button type="button" class="mini" data-empty="persec">One layer per section</button>` : ""}${edRunsAll().length ? `<button type="button" class="mini" data-empty="perrun">One layer per run</button>` : ""}<button type="button" class="mini" data-empty="grab">Copy the lights</button></div></div>`;
  }
  $("#lcount").textContent = layers.length ? String(layers.length) : "";
  const all = $("#selall");
  if (all) { all.checked = layers.length > 0 && layers.every(l => sel.has(l.id)); all.indeterminate = !all.checked && sel.size > 1; all.disabled = !layers.length; }
  renderSegCount(); renderBulkBar();
}
function renderSegCount() {
  const el = $("#segcount"); if (!el) return;
  let n = 0; try { n = isFn("buildSegCount") ? buildSegCount() : edLayers().length; } catch {}
  el.textContent = `${n} / ${MAXSEG} segments`;
  el.classList.toggle("over", n > MAXSEG);
  el.title = n > MAXSEG ? `Your build needs ${n} WLED segments, but this controller runs at most ${MAXSEG}. Remove layers, simplify patterns or merge what they cover.` : `WLED runs your build as ${n} segment${n === 1 ? "" : "s"} (this controller allows ${MAXSEG}). Layers covering several separate pieces, and patterns, use more than one.`;
}
function renderBulkBar() {
  const bar = $("#bulkbar"); if (!bar) return;
  const n = edSelIds().size;
  bar.hidden = n < 2;
  if (n < 2) return;
  // one tidy row: count, then icon buttons (labels on hover); "Edit" only matters on phones, where the editor is a tab
  bar.innerHTML = `<span class="st-bulkn"><b>${n}</b> selected</span><span class="st-bulkbtns">
    <button type="button" class="mini st-bulkedit" data-bulk="edit" title="Change them together in the editor">Edit</button>
    <button type="button" class="mini" data-bulk="on" title="Show them all" aria-label="Show">${ICO.eye}</button>
    <button type="button" class="mini" data-bulk="off" title="Hide them all (they stay in your build)" aria-label="Hide">${ICO.eyeOff}</button>
    <button type="button" class="mini" data-bulk="dup" title="Duplicate them" aria-label="Duplicate">${ICO.dup}</button>
    <button type="button" class="mini danger" data-bulk="del" title="Delete them" aria-label="Delete">${ICO.trash}</button>
    <button type="button" class="mini" data-bulk="none" title="Clear the selection" aria-label="Clear selection">${ICO.x}</button></span>`;
}
// compat for older callers
function renderList() { renderLayers(); }
function updateRow() { renderLayers(); }

function selectOnly(id) { if (isFn("selectLayers")) selectLayers([id], id); }
function toggleSel(id) {
  const s = new Set(edSelIds());
  if (s.has(id) && s.size > 1) { s.delete(id); selectLayers([...s], edFocusId() === id ? [...s][0] : edFocusId()); }
  else if (!s.has(id)) { s.add(id); selectLayers([...s], id); }
}
function rangeSel(id) {
  const order = edLayers().slice().reverse().map(l => l.id), a = order.indexOf(edFocusId()), b = order.indexOf(id);
  if (a < 0 || b < 0) return selectOnly(id);
  const ids = order.slice(Math.min(a, b), Math.max(a, b) + 1);
  selectLayers(ids, edFocusId());
}
function askDelete(ids) {
  if (!ids.length) return;
  if (ids.length > 1 && !confirm(`Delete ${ids.length} layers? (You can undo this.)`)) return;
  removeLayers(ids);
}
$("#layers").addEventListener("click", e => {
  const em = e.target.closest("[data-empty]");
  if (em) { const a = em.dataset.empty; if (a === "add") addLayer({}); else if (a === "persec") layersPerSection(); else if (a === "perrun") layersPerRun(); else $("#grab")?.click(); return; }
  const row = e.target.closest(".lrow"); if (!row) return;
  const id = row.dataset.id;
  if (e.target.closest(".leye")) { const l = layerById(id); if (l) setLayersOn([id], !l.on); return; }
  if (e.target.closest(".lgrip")) return;
  if (e.target.classList.contains("lchk")) { toggleSel(id); return; }
  if (e.shiftKey) return rangeSel(id);
  if (e.metaKey || e.ctrlKey) return toggleSel(id);
  selectOnly(id);
});
$("#layers").addEventListener("dblclick", e => { const row = e.target.closest(".lrow"); if (row && !e.target.closest("button,input,.lgrip")) { selectOnly(row.dataset.id); showEditPanel(); setTimeout(() => $("#editor [data-k=n]")?.focus(), 30); } });
$("#layers").addEventListener("pointerover", e => {
  const row = e.target.closest(".lrow"); if (!row || ED.drag || e.pointerType === "touch") return;
  if (row.dataset.id !== ED.hoverId) { ED.hoverId = row.dataset.id; flashRanges(edRanges(layerById(row.dataset.id))); }
});
$("#layers").addEventListener("pointerleave", () => { ED.hoverId = null; });
$("#layers").addEventListener("keydown", e => {
  const row = e.target.closest(".lrow"); if (!row || e.target.tagName === "INPUT") return;
  const rows = [...$("#layers").querySelectorAll(".lrow")], i = rows.indexOf(row);
  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && e.altKey) {     // Alt+↑/↓ moves the layer
    e.preventDefault(); const li = edIndex(row.dataset.id), to = li + (e.key === "ArrowUp" ? 1 : -1);
    if (to >= 0 && to < edLayers().length) { moveLayer(row.dataset.id, to); focusRow(row.dataset.id); }
    return;
  }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault(); const nx = rows[i + (e.key === "ArrowDown" ? 1 : -1)]; if (!nx) return;
    if (e.shiftKey) toggleSel(nx.dataset.id); else selectOnly(nx.dataset.id);
    focusRow(nx.dataset.id);
  } else if (e.key === " ") { e.preventDefault(); toggleSel(row.dataset.id); focusRow(row.dataset.id); }
  else if (e.key === "Enter") { e.preventDefault(); showEditPanel(); $("#editor")?.querySelector("input,button,select")?.focus(); }
});
const focusRow = id => requestAnimationFrame(() => $(`#layers .lrow[data-id="${CSS.escape(id)}"]`)?.focus());
$("#selall").addEventListener("change", e => {
  const ls = edLayers(); if (!ls.length) return;
  if (e.target.checked) selectLayers(ls.map(l => l.id), edFocusId() || ls[ls.length - 1].id);
  else { const f = edFocusId() || ls[ls.length - 1].id; selectLayers([f], f); }
});
$("#bulkbar").addEventListener("click", e => {
  const b = e.target.closest("[data-bulk]"); if (!b) return;
  const ids = [...edSelIds()], a = b.dataset.bulk;
  if (a === "edit") return showEditPanel();
  if (a === "on" || a === "off") return setLayersOn(ids, a === "on");
  if (a === "dup") return duplicateLayers(ids);
  if (a === "del") return askDelete(ids);
  if (a === "none") { const f = edFocusId(); if (f) selectLayers([f], f); }
});
// Delete / Backspace deletes the selected layers (not while typing, not while bulbs are selected on the drawing)
addEventListener("keydown", e => {
  if (e.defaultPrevented || (e.key !== "Delete" && e.key !== "Backspace")) return;
  const a = document.activeElement;
  if (a && (/INPUT|SELECT|TEXTAREA/.test(a.tagName) || a.isContentEditable) || document.querySelector("dialog[open]")) return;
  if (a && a !== document.body && !a.closest?.("#panel-layers, #panel-editor")) return;
  if (window.studioStage?.selection?.().length) return;
  const ids = [...edSelIds()]; if (!ids.length) return;
  e.preventDefault(); askDelete(ids);
});

// ---- drag to reorder (pointer events: mouse, pen and touch) ----
const ED = { drag: null, hoverId: null, hold: false, colSlot: 0, patPaint: 0, brush: "ff0000", tg: null, kindTab: null };
$("#layers").addEventListener("pointerdown", e => {
  const grip = e.target.closest(".lgrip"); if (!grip || e.button > 0) return;
  const row = grip.closest(".lrow"), list = $("#layers");
  e.preventDefault();
  const rows = [...list.querySelectorAll(".lrow")], r = row.getBoundingClientRect();
  ED.drag = { id: row.dataset.id, row, rows, startY: e.clientY, k: rows.indexOf(row), from: rows.indexOf(row), h: r.height, pid: e.pointerId };
  row.classList.add("dragging"); list.classList.add("dragging");
  try { grip.setPointerCapture(e.pointerId); } catch {}
});
$("#layers").addEventListener("pointermove", e => {
  const d = ED.drag; if (!d || e.pointerId !== d.pid) return;
  const list = $("#layers"), lr = list.getBoundingClientRect();
  // autoscroll near the edges
  if (e.clientY < lr.top + 28) list.scrollTop -= 8; else if (e.clientY > lr.bottom - 28) list.scrollTop += 8;
  const dy = e.clientY - d.startY;
  d.row.style.transform = `translateY(${dy}px)`;
  // where it would land: count the other rows whose middle it has passed
  const mid = d.row.getBoundingClientRect().top + d.h / 2;
  let k = 0; d.rows.forEach(r => { if (r === d.row) return; const b = r.getBoundingClientRect(); if (mid > b.top + b.height / 2) k++; });
  if (k !== d.k) {
    d.k = k;
    const others = d.rows.filter(r => r !== d.row);
    others.forEach((r, i) => { const shift = (i >= d.from && i < k) ? -d.h : (i < d.from && i >= k) ? d.h : 0; r.style.transform = shift ? `translateY(${shift}px)` : ""; });
  }
});
function endDrag(e, cancel) {
  const d = ED.drag; if (!d || (e && e.pointerId !== d.pid)) return;
  ED.drag = null;
  $("#layers").classList.remove("dragging");
  d.rows.forEach(r => { r.style.transform = ""; r.classList.remove("dragging"); });
  const n = edLayers().length;
  if (!cancel && d.k !== d.from) moveLayer(d.id, n - 1 - d.k);
  else renderLayers();
  focusRow(d.id);
}
$("#layers").addEventListener("pointerup", e => endDrag(e, false));
$("#layers").addEventListener("pointercancel", e => endDrag(e, true));
addEventListener("keydown", e => { if (e.key === "Escape" && ED.drag) endDrag(null, true); });

// ---- + Layer menu ----
function edSectionsAll() {
  const lt = edLights(); if (!lt) return [];
  return (lt.layouts || []).flatMap(lay => (lay.sections || []).filter(s => (s.ranges || []).length).map(s => ({ lay, s })));
}
function layersPerSection() {
  const secs = edSectionsAll(); if (!secs.length) return status("No sections on this controller yet. Make some in Layouts → Sections", true);
  // one layer per distinct section name per layout; the same lights drawn in two layouts make two layers (you can delete one)
  if (secs.length > 8 && !confirm(`Add ${secs.length} layers, one for each section?`)) return;
  edit(() => { for (const { lay, s } of secs)
    addLayer({ n: "", target: [{ k: "sec", layout: lay.id, id: s.id }], col: [rgb(/^#[0-9a-f]{6}$/i.test(s.color || "") ? s.color : "#ffa040"), [0, 0, 0], [0, 0, 0]] }, { above: null }); });
  status(`${secs.length} layer${secs.length === 1 ? "" : "s"}, one for each section. They follow the sections if you change them in Layouts`);
}
function edRunsAll() {
  const lt = edLights(); if (!lt) return [];
  return (lt.layouts || []).flatMap(lay => (lay.runs || []).filter(r => r.count > 0).map(r => ({ lay, r })));
}
function layersPerRun() {
  const runs = edRunsAll(); if (!runs.length) return status("No runs on this controller yet. Draw your lights in Layouts", true);
  if (runs.length > 8 && !confirm(`Add ${runs.length} layers, one for each run?`)) return;
  edit(() => { for (const { lay, r } of runs) addLayer({ n: "", target: [{ k: "run", layout: lay.id, id: r.id }] }, { above: null }); });
  status(`${runs.length} layer${runs.length === 1 ? "" : "s"}, one for each run. They follow the runs if you change them in Layouts`);
}
function renderAddMenu() {
  const m = $("#addmenu"), secs = edSectionsAll(), runs = edRunsAll(), selN = window.studioStage?.selection?.().length || 0;
  const it = (act, label, sub, dis) => `<button class="menu-item" role="menuitem" type="button" data-add="${act}"${dis ? " disabled" : ""}><span>${label}</span>${sub ? `<small>${sub}</small>` : ""}</button>`;
  m.innerHTML = it("empty", "Empty layer", "All lights; choose which lights after") +
    it("pick", "From sections or runs…", edLights() ? "Pick parts of your layouts" : "No layouts use this controller", !edLights()) +
    it("persec", "One layer per section", secs.length ? `${secs.length} section${secs.length === 1 ? "" : "s"}` : "No sections yet", !secs.length) +
    it("perrun", "One layer per run", runs.length ? `${runs.length} run${runs.length === 1 ? "" : "s"} of lights` : "No runs yet", !runs.length) +
    it("selbulbs", "From selected bulbs", selN ? `${selN} bulb${selN === 1 ? "" : "s"} selected on the drawing` : "Select bulbs on the drawing first", !selN) +
    `<div class="menu-sep"></div>` +
    it("paint", "Paint layer", "Paint bulbs one by one on the drawing");
}
function openAddMenu(open) {
  const m = $("#addmenu"), b = $("#addlayer");
  if (open) renderAddMenu();
  m.hidden = !open; b.setAttribute("aria-expanded", String(open));
  if (open) m.querySelector(".menu-item:not(:disabled)")?.focus();
}
$("#addlayer").addEventListener("click", e => { e.stopPropagation(); openAddMenu($("#addmenu").hidden); });
document.addEventListener("click", e => { if (!e.target.closest(".st-menuwrap")) openAddMenu(false); });
$("#addmenu").addEventListener("keydown", e => { if (e.key === "Escape") { openAddMenu(false); $("#addlayer").focus(); } });
$("#addmenu").addEventListener("click", e => {
  const b = e.target.closest("[data-add]"); if (!b || b.disabled) return;
  openAddMenu(false);
  const a = b.dataset.add;
  if (a === "empty") addLayer({});
  else if (a === "pick") openTargetDlg({ mode: "new" });
  else if (a === "persec") layersPerSection();
  else if (a === "perrun") layersPerRun();
  else if (a === "selbulbs") {
    const leds = window.studioStage.selection(); if (!leds.length) return;
    addLayer({ target: [{ k: "leds", ranges: ledsToRs(leds) }] }, { above: null });
    window.studioStage.clearSelection?.();
  } else if (a === "paint") {
    addLayer({ kind: "paint", n: "Paint", paint: {} }, { above: null });   // paint goes on top: what you paint is what you see
    setStageTool("paint");
  }
  showEditPanel();
});
function ledsToRs(leds) { const s = [...new Set(leds)].sort((a, b) => a - b), out = []; for (const p of s) { const l = out[out.length - 1]; if (l && p === l[1]) l[1]++; else out.push([p, p + 1]); } return out; }

// ---------- the layer editor (right panel) ----------
// Every change goes through edit() (undoable). While typing or dragging a
// slider the panel isn't rebuilt (ED.hold), so the control keeps working; it is
// rebuilt when the change is done (change events, clicks).
function edEdit(fn, { merge = true, rerender = false } = {}) {
  ED.hold = !rerender;
  // held: no list / editor rebuild per input event (a slider drag sends dozens a second; phones feel it)
  try { edit(fn, { merge, light: rerender ? false : "held" }); } finally { ED.hold = false; }
  if (!rerender) lightRefresh();
}
function forSel(fn) { return () => { for (const l of edSel()) fn(l); }; }
function setField(key, val, idx) {
  edEdit(() => {
    const ls = edSel();
    for (const l of ls) { if (key === "col") { l.col = l.col.map(c => c.slice()); l.col[idx] = val; } else l[key] = val; }
    if (key !== "fx") return;
    spreadSet(ls);       // a new effect may show more or fewer of the set's colors
    for (const l of ls) { if (l.cset && kindOf(l) === "effect") csetToEffect(l); adaptColors(l); }
  }, { rerender: key === "fx" || key === "pal" });
}
// after a held edit: the parts of the panel that show derived things
function lightRefresh() {
  const sel = edSel(), f = sel[0]; if (!f) return;
  const h = $("#editor .ed-sub"); if (h) h.innerHTML = subtitle(sel);
  const sw = $("#editor .ed-head .lsw"); if (sw) sw.style.background = swatchCss(f);
  renderPalbar(); refreshExplain();
}
function subtitle(sel) {
  if (sel.length > 1) return `${sel.length} layers · changes apply to all of them`;
  const f = sel[0], i = edIndex(f.id), rs = edRanges(f), n = edLayers().length;
  let segs = ""; try { const c = isFn("getCompiled") ? getCompiled() : isFn("compileBuild") ? compileBuild(edLayers(), { count: COUNT, maxseg: MAXSEG, lights: edLights() }) : null; if (c) { const k = c.owners.filter(o => o === f.id).length; segs = ` · ${k} segment${k === 1 ? "" : "s"}`; } } catch {}
  return `Layer ${n - i} of ${n} from the top · ${rangesLen(rs)} LED${rangesLen(rs) === 1 ? "" : "s"}${segs}`;
}
const same = (sel, get) => { const v = JSON.stringify(get(sel[0])); return sel.every(l => JSON.stringify(get(l)) === v); };

function renderEditor() {
  const box = $("#editor"); if (!box) return;
  if (ED.hold) return lightRefresh();
  const sel = edSel();
  const a = document.activeElement, fkey = a && box.contains(a) ? a.dataset?.fkey : null;
  if (!sel.length) {
    box.innerHTML = `<div class="ed-empty"><span class="px-label">Layer</span><p>Select a layer to choose its lights and how it looks.</p>
      <p class="muted">Or select bulbs on the drawing and paint them, or make a layer from them.</p></div>`;
    return;
  }
  const f = sel[0], multi = sel.length > 1, kinds = new Set(sel.map(kindOf)), kind = kinds.size === 1 ? kindOf(f) : null;
  box.innerHTML = `
    <div class="ed-head">
      <span class="lsw" style="background:${swatchCss(f)}"></span>
      <div class="ed-ht"><div class="ed-title">${multi ? `${sel.length} layers` : esc(lname(f))}</div><div class="ed-sub">${subtitle(sel)}</div></div>
      ${multi ? "" : `<button class="leye mini" type="button" data-act="eye" title="${f.on ? "Hide this layer" : "Show this layer"}" aria-pressed="${!f.on}">${f.on ? ICO.eye : ICO.eyeOff}</button>`}
    </div>
    ${multi ? `<div class="editall">Editing ${sel.length} layers together. Only the setting you change is copied to all of them.</div>` : ""}
    ${multi ? "" : `<div class="f" title="A name to tell layers apart (also shown in WLED's UI). Empty: named after what it covers"><label for="ed-n">Name</label><input id="ed-n" type="text" data-k="n" data-fkey="n" value="${esc(f.n || "")}" placeholder="${esc(lname({ ...f, n: "" }))}"></div>`}
    <div class="ed-sec"><div class="ed-sh"><span class="px-label">Lights</span><span class="grow"></span><span class="muted ed-cov">${coverSummary(sel)}</span></div>${coversHtml(sel)}</div>
    <div class="ed-sec"><div class="ed-sh"><span class="px-label">Look</span><span class="grow"></span>
      <button type="button" class="mini ed-setsbtn" data-act="sets" title="Holidays, teams, everyday and your own color sets${kind === "pattern" ? "" : ", and WLED's palettes"}">${setsIcon()} Color sets${curSetName(sel) ? `<small>${esc(curSetName(sel))}</small>` : ""}</button></div>
      <div class="segmented ed-kinds" role="group" aria-label="Kind of look">${["effect", "pattern", "paint", "custom"].map(k => `<button type="button" data-kind="${k}" aria-pressed="${kind === k}" title="${esc(KIND_TIP[k])}">${KIND_LABEL[k]}</button>`).join("")}</div>
      ${kind ? kindBody(kind, sel) : `<p class="muted">These layers have different kinds of looks. Pick one above to give them all the same kind.</p>`}
    </div>
    ${kind !== "paint" || !kind ? optionsHtml(sel, kind) : ""}
    <div class="ed-actions">
      <button type="button" class="mini" data-act="dup" title="Make a copy right above">${ICO.dup} Duplicate</button>
      <button type="button" class="mini danger" data-act="del" title="Remove ${multi ? "these layers" : "this layer"} from your build">${ICO.trash} Delete</button>
    </div>`;
  renderPalbar(); renderFxChips(); renderEdFavs();
  if (kind === "pattern") renderPatCells();
  if (fkey) { const el = box.querySelector(`[data-fkey="${CSS.escape(fkey)}"]`); if (el && el !== a) { a.id = el.id; el.replaceWith(a); a.focus({ preventScroll: true }); } }
}
const KIND_TIP = {
  effect: "One WLED effect with your colors, over everything this layer covers",
  pattern: "A repeating pattern of colors (e.g. red-green-white) along what it covers; every color can run the effect",
  paint: "Paint bulbs one by one on the drawing (still colors)",
  custom: "One of your custom animations from the Effects library",
};
// the color set the selected layers share (l.cset), if any
function curSetName(sel) { const c = sel[0]?.cset; return c && same(sel, l => l.cset?.name || "") ? c.name : ""; }
const setsIcon = () => `<span class="setsico" aria-hidden="true"><i></i><i></i><i></i></span>`;
// The layer's color set as quick picks: into the highlighted color slot (effects), or as the paint color
function setRowHtml(sel, mode) {
  const c = sel[0]?.cset; if (!c || !same(sel, l => l.cset && [l.cset.name, l.cset.colors])) return "";
  const cur = mode === "brush" ? "#" + ED.brush : null;
  return `<div class="f"><label title="Colors from the ${esc(c.name || "chosen")} color set: tap one to use it${mode === "slot" ? " in the highlighted color" : ""}">${esc(c.name || "Set")}</label><div class="favs edset" data-setmode="${mode}">${c.colors.map(h => `<button type="button" class="bsw${cur && cur.toLowerCase() === h.toLowerCase() ? " sel" : ""}" data-setc="${h}" style="background:${h}" title="${h}: ${mode === "slot" ? "put it in the highlighted color" : "paint with it"}"></button>`).join("")}</div></div>`;
}
// The visible layers above layer l that paint over its LEDs in ranges rs (default: all of l's):
// → { n: LEDs covered, by: Map(layerId → LEDs) }, or null. Layers higher in the list paint on top,
// so lights added to a layer can be hidden by another layer that already shows them.
function coveredAbove(l, rs) {
  if (!l || l.on === false || !isFn("getCompiled")) return null;
  const comp = getCompiled(); rs ||= comp.ranges[l.id]; if (!rs) return null;
  const me = edIndex(l.id), by = new Map(); let n = 0;
  for (const [a, b] of rs) for (let p = a; p < b; p++) { const o = ownerAt(p); if (o && o !== l.id && edIndex(o) > me) { n++; by.set(o, (by.get(o) || 0) + 1); } }
  return n ? { n, by } : null;
}
const coverNames = by => { const ns = [...by.keys()].map(id => `“${esc(lname(layerById(id)))}”`); return ns.length > 2 ? `${ns.slice(0, 2).join(", ")} and ${ns.length - 2} more` : ns.join(" and "); };
function hiddenHtml(f) {
  const h = coveredAbove(f); if (!h) return "";
  const all = h.n >= rangesLen(edRanges(f));
  return `<p class="cnote ed-hid">${all ? "All of its" : `${h.n} of its`} LEDs are covered by ${coverNames(h.by)}, higher in the list, so ${all ? "this layer doesn't show" : "its look doesn't show there"}. <button type="button" class="mini" data-act="raise" title="Move this layer above the layers covering it, so it shows on all of its lights">Move it above</button></p>`;
}
function coverSummary(sel) {
  if (sel.length > 1) return "";
  const rs = edRanges(sel[0]); if (!rs.length) return `<span class="warn">no LEDs</span>`;
  return `${rangesLen(rs)} LEDs${rs.length > 1 ? ` in ${rs.length} pieces` : ""}`;
}
function coversHtml(sel) {
  const f = sel[0], multi = sel.length > 1;
  if (multi && !same(sel, l => l.target || [])) return `<p class="muted ed-note">These layers use different lights.</p>
    <div class="btns"><button type="button" class="mini" data-act="tgt">Set the same for all…</button></div>`;
  const t = f.target || [];
  const chips = t.length ? t.map((p, i) => { const miss = partRef(p) === null, ref = partRef(p);
    return `<span class="tchip big${miss ? " miss" : ""}${p.k === "sec" ? " sec" : ""}" data-part="${i}" ${p.k === "sec" && ref ? `style="--tc:${esc(ref.color || "")}"` : ""} title="${miss ? "This section or run was deleted from its layout" : esc(partLabel(p) + " · LEDs " + fmtRanges(partRanges(p), 6))}">${miss ? ICO.warn : ""}<span>${esc(partLabel(p))}</span>${p.k !== "leds" && !miss ? `<small>${esc(layoutName(p.layout))}</small>` : ""}<button type="button" class="tx" data-rmpart="${i}" aria-label="Remove ${esc(partLabel(p))}" title="Remove">×</button></span>`; }).join("")
    : `<span class="tchip big all" title="Every LED on the controller (0–${COUNT - 1})">All lights</span>`;
  return `<div class="tchips">${chips}</div>
    <div class="btns ed-tbtns">
      <button type="button" class="mini" data-act="tgt" ${edLights() ? "" : `title="Pick LED ranges (draw your lights in Layouts to pick sections here)"`}>${ICO.plus} ${edLights() ? "Sections & runs…" : "LED ranges…"}</button>
      ${window.studioStage ? `<button type="button" class="mini" data-act="pick" title="Pick bulbs on the drawing (or the strip) to add to this layer's lights">${ICO.pick} Add bulbs</button>` : ""}
    </div>
    ${multi ? "" : hiddenHtml(f)}
    <div class="ed-ledadd"><input type="text" data-fkey="ledadd" id="ed-ledadd" placeholder="Add LEDs, e.g. 0-49, 60" inputmode="numeric" aria-label="Add LED numbers" title="Type LED numbers or ranges (from 0), then press Enter"><button type="button" class="mini" data-act="ledadd">Add</button></div>`;
}
function layoutName(id) { return (edLights()?.layouts || []).find(l => l.id === id)?.name || ""; }

function kindBody(kind, sel) {
  if (kind === "pattern") return patternHtml(sel) + effectHtml(sel, { colors: false, spacing: false, title: "Effect for every color" });
  if (kind === "paint") return paintHtml(sel);
  if (kind === "custom") return customHtml(sel);
  return effectHtml(sel, { colors: true, spacing: true });
}
function effectHtml(sel, { colors = true, spacing = true, title = "" } = {}) {
  const s = sel[0], m = meta(s.fx), cmode = colorMode(s.fx), mixed = !same(sel, l => l.fx);
  // a palette made from the layer's color slots needs a picker for each slot it uses, even when the effect has fewer
  if (MYPALS().includes(s.pal)) { const n = PAL[s.pal] === "* Color 1" ? 1 : PAL[s.pal] === "* Colors 1&2" ? 2 : 3; for (let i = 0; i < n; i++) if (!m.colors[i]) m.colors[i] = "Color " + (i + 1); }
  const slTip = { sx: "How fast the effect moves", ix: "How strong the effect is: size, density or amount, depending on the effect" };
  const per = s.grp + s.spc, repeating = s.spc > 0;
  return `${title ? `<h3>${esc(title)}</h3>` : ""}
    <div class="f" title="The animation this layer runs"><label>Effect</label><div>
      <div class="inl"><button class="fxbtn" type="button" data-act="pickfx" title="Browse effects by group, search, and try them out">${mixed ? "Mixed" : esc(fxName(s.fx))}${!mixed && is2D(s.fx) ? " " + TAG_2D : ""} ▾</button>
        <button class="star${store.favFx.includes(s.fx) ? " on" : ""}" type="button" data-act="favfx" title="${store.favFx.includes(s.fx) ? "Remove from favorite effects" : "Add to favorite effects"}">${store.favFx.includes(s.fx) ? "★" : "☆"}</button></div>
      <div class="fxchips"></div></div></div>
    ${!mixed && is2D(s.fx) ? `<div class="f"><span></span><span class="cnote">${TAG_2D} ${esc(fxName(s.fx))} is made for 2D matrix panels. On a strip it shows only one line of it.</span></div>` : ""}
    ${!colors && !mixed && patternNo(s.fx) && !is2D(s.fx) ? `<div class="f"><span></span><span class="cnote fixed ed-nopat" title="${esc(PAT_LOCK_TIP)}">${esc(fxName(s.fx))} doesn't show your pattern: ${colorMode(s.fx) === "fixed" || !PAT_NO.has(fxName(s.fx)) ? "it has its own built-in colors" : "it brings its own colors, or its only motion is a change of color"}. Pick an effect without 🔒.</span></div>`
      : cmode === "fixed" ? `<div class="f"><span></span><span class="cnote fixed" title="${esc(MODE_TIP.fixed)}">${esc(fxName(s.fx))} has its own built-in colors${colors ? ", so the colors you pick aren't used" : ""}.</span></div>` : ""}
    ${cmode === "palette" && !(!colors && patternNo(s.fx)) ? `<div class="f"><span></span><span class="cnote" title="${esc(MODE_TIP.palette)}">${MYPALS().includes(s.pal)
        ? `Using <b>your colors</b> through the “${esc(PAL[s.pal])}” palette. <button class="mini" type="button" data-act="owncol" title="Let the effect use its own palette instead">Use its own colors</button>`
        : `Using the <b>${esc(PAL[s.pal] || "Default")}</b> palette's colors, not yours. <button class="mini" type="button" data-act="mycol" title="Switch to a palette made from your colors">Use my colors</button>`}</span></div>` : ""}
    ${m.pal ? `<div class="f" title="Where the effect gets its colors. Default uses this layer's own colors; others use a ready-made gradient"><label>Palette</label><div>
      <button type="button" class="palbtn" data-act="palpick" title="Choose a palette, with previews (in Color sets → WLED palettes)"><span class="palbar"></span><span class="nm">${same(sel, l => l.pal) ? esc(PAL[s.pal] || "Default") : "Mixed"}</span><span aria-hidden="true">▾</span></button></div></div>` : ""}
    ${colors && m.colors.length ? `<div class="f" title="The colors this effect uses"><label>Colors</label><div class="inl">${m.colors.map((c, i) => c ? `<label class="slot${i === ED.colSlot ? " sel" : ""}" data-slot="${i}" title="${esc(c)} color: click to change. Favorites below go into the highlighted color"><input type="color" data-k="col" data-idx="${i}" data-fkey="col${i}" value="${hex(s.col[i])}"> ${esc(c)}</label>` : "").join("")}</div></div>
    ${setRowHtml(sel, "slot")}
    <div class="f"><label title="Your favorite colors, shared with every device">Favorites</label><div class="favs edfavs"></div></div>` : ""}
    ${m.sliders.map(x => `<div class="f" title="${esc(slTip[x.key] || x.label + ": a setting specific to this effect")}"><label>${esc(x.label)}</label><div class="sl"><input type="range" data-k="${x.key}" data-fkey="${x.key}" min="0" max="${x.max}" value="${s[x.key]}"><output>${s[x.key]}</output></div></div>`).join("")}
    ${m.opts.length ? `<div class="f"><label>Options</label><div class="inl">${m.opts.map(o => `<label title="${esc(o.label)}: an option specific to this effect"><input type="checkbox" data-k="${o.key}"${s[o.key] ? " checked" : ""}> ${esc(o.label)}</label>`).join("")}</div></div>` : ""}
    ${spacing ? `<div class="f" title="Light every LED it covers, or only some of them in a repeating pattern"><label>Spacing</label><div class="inl">
      <select data-k="mode" aria-label="Spacing"><option value="all"${repeating ? "" : " selected"}>every LED</option><option value="rep"${repeating ? " selected" : ""}>some LEDs…</option></select>
      ${repeating ? `<input type="number" data-k="w" data-fkey="w" min="1" max="255" value="${s.grp}" style="width:52px" title="How many LEDs in a row it lights" aria-label="LEDs lit"><span class="muted">of every</span><input type="number" data-k="per" data-fkey="per" min="2" max="255" value="${per}" style="width:52px" title="How long one repeat is, in LEDs" aria-label="Repeat length">` : ""}
    </div></div>${repeating ? `<div class="explain">${explain(s)}</div>` : ""}` : ""}`;
}
function explain(s) {
  if (!s.spc) return "";
  const per = s.grp + s.spc;
  return `Lights <b>${s.grp} LED${s.grp > 1 ? "s" : ""} out of every ${per}</b>, starting with the first LED of each piece it covers.`;
}
function refreshExplain() { const f = edSel()[0]; if (f) document.querySelectorAll("#editor .explain").forEach(x => x.innerHTML = explain(f)); }
function optionsHtml(sel, kind) {
  const s = sel[0];
  return `<details class="ed-sec ed-more"${ui.edMore ? " open" : ""}><summary><span class="px-label">More</span></summary>
    <div class="f" title="This layer's own brightness, on top of the overall brightness"><label>Brightness</label><div class="sl"><input type="range" data-k="bri" data-fkey="bri" min="0" max="255" value="${s.bri}"><output>${s.bri}</output></div></div>
    ${kind === "paint" ? "" : `<div class="f"><label>Direction</label><div class="inl">
      <label title="Run the effect in the other direction"><input type="checkbox" data-k="rev"${s.rev ? " checked" : ""}> Reverse</label>
      <label title="Run the effect from the middle out, mirrored on both halves"><input type="checkbox" data-k="mi"${s.mi ? " checked" : ""}> Mirror</label></div></div>`}
    <div class="btns"><button type="button" class="mini" data-act="lookall" title="Copy this layer's effect, palette and sliders to ${sel.length > 1 ? "the other selected layers" : "every layer"}">Copy look to ${sel.length > 1 ? "selected" : "all layers"}</button></div>
  </details>`;
}
function paintHtml(sel) {
  const f = sel[0], n = Object.keys(f.paint || {}).length, tool = window.studioStage?.tool;
  const used = paintColors(f).slice(0, 12), favs = store.favColors || [];
  const brush = "#" + ED.brush;
  return `<p class="muted ed-note">Click or drag over bulbs on the drawing to paint them. Bulbs you don't paint show the layers below.</p>
    <div class="segmented ed-tools" role="group" aria-label="Paint tool">
      <button type="button" data-tool="paint" aria-pressed="${tool !== "erase"}">${ICO.brush} Paint</button>
      <button type="button" data-tool="erase" aria-pressed="${tool === "erase"}">${ICO.eraser} Erase</button>
    </div>
    <div class="f"><label>Color</label><div class="inl ed-brushes">
      <label class="brushnow" title="The paint color: click to pick any color"><input type="color" data-k="brush" data-fkey="brush" value="${brush}"><span style="background:${brush}"></span></label>
      ${used.map(c => `<button type="button" class="bsw${c.toLowerCase() === brush.toLowerCase() ? " sel" : ""}" data-brush="${c}" style="background:${c}" title="${c} (used in this layer)"></button>`).join("")}
    </div></div>
    ${setRowHtml(sel, "brush")}
    <div class="f"><label title="Your favorite colors, shared with every device">Favorites</label><div class="favs edfavs" data-favmode="brush"></div></div>
    <div class="btns"><button type="button" class="mini" data-act="fillpaint" title="Paint every one of this layer's lights with the paint color">Fill all its lights</button>
      <button type="button" class="mini danger" data-act="clearpaint" ${n ? "" : "disabled"} title="Remove all paint from this layer">Clear paint</button>
      <span class="muted">${n} bulb${n === 1 ? "" : "s"} painted</span></div>`;
}
function customHtml(sel) {
  const f = sel[0], lib = typeof EFFECTS_LIB !== "undefined" ? EFFECTS_LIB || [] : [], cur = f.custom?.effectId;
  const dots = e => (e.colors || []).filter(c => c && c !== "off").slice(0, 6).map(c => `<i style="background:${esc(c)}"></i>`).join("");
  return `<p class="muted ed-note">Your own frame-by-frame animations, saved in Glowsmith. It plays in every block along this layer's lights.</p>
    <div class="ed-efflist" role="listbox" aria-label="Custom effects">${lib.length ? lib.map(e => `<button type="button" class="ed-eff${e.id === cur ? " sel" : ""}" data-eff="${esc(e.id)}" role="option" aria-selected="${e.id === cur}"><span class="dcols">${dots(e)}</span><span class="nm">${esc(e.name || "Untitled")}</span><span class="muted">${e.block || ""}${e.block ? " LEDs" : ""}</span></button>`).join("")
      : `<p class="muted">No custom effects yet.</p>`}</div>
    ${cur && !lib.some(e => e.id === cur) ? `<p class="cnote">The effect this layer used was deleted. Pick another one.</p>` : ""}
    <div class="btns">
      ${cur && lib.some(e => e.id === cur) ? `<button type="button" class="mini" data-act="effedit">Edit “${esc(lib.find(e => e.id === cur).name || "effect")}”…</button>` : ""}
      <button type="button" class="mini${lib.length ? "" : " primary"}" data-act="effnew">${ICO.plus} New custom effect…</button>
      <button type="button" class="mini" data-act="efflib" title="Open the Library on your effects">Browse effects…</button>
    </div>`;
}

// ---- editor events ----
const edBox = $("#editor");
edBox.addEventListener("input", e => {
  const el = e.target, k = el.dataset.k; if (!k || el.tagName === "SELECT") return;
  if (k === "col") { setField("col", rgb(el.value), +el.dataset.idx); return renderPalbar(); }
  if (k === "brush") { setBrush(el.value.slice(1)); el.nextElementSibling.style.background = el.value; return; }
  if (el.type === "checkbox") return;              // on change
  if (k === "n") return edEdit(forSel(l => { l.n = el.value; }));
  const v = +el.value; if (el.value === "" || Number.isNaN(v)) return;
  const out = el.parentElement.querySelector("output"); if (out) out.textContent = v;
  if (k === "w" || k === "per") return edEdit(forSel(l => {
    const per = l.grp + l.spc;
    if (k === "w") { l.grp = clamp(v, 1, Math.max(1, per - 1)); l.spc = per - l.grp; }
    else { const p = Math.max(2, v); l.grp = Math.min(l.grp, p - 1); l.spc = p - l.grp; }
  }));
  edEdit(forSel(l => { l[k] = v; }));
});
edBox.addEventListener("change", e => {
  const el = e.target, k = el.dataset.k; if (!k) return;
  if (el.type === "checkbox") return edEdit(forSel(l => { l[k] = el.checked; }), { merge: false });
  if (k === "pal") return setField("pal", +el.value);
  if (k === "mode") return edEdit(forSel(l => { if (el.value === "all") { l.spc = 0; l.of = 0; } else if (!l.spc) { l.grp = 1; l.spc = 2; } }), { merge: false, rerender: true });
  if (k === "w" || k === "per" || k === "n") renderAll();                 // normalise shown values / names everywhere
});
edBox.addEventListener("keydown", e => {
  if (e.target.id === "ed-ledadd" && e.key === "Enter") { e.preventDefault(); addTypedLeds(); }
});
edBox.addEventListener("toggle", e => { if (e.target.classList?.contains("ed-more")) { ui.edMore = e.target.open; saveUi(); } }, true);
edBox.addEventListener("pointerover", e => {
  const c = e.target.closest("[data-part]"); if (!c || e.pointerType === "touch") return;
  const f = edSel()[0]; const p = f?.target?.[+c.dataset.part]; if (p) flashRanges(partRanges(p));
});
edBox.addEventListener("click", e => {
  const slot = e.target.closest("[data-slot]");
  if (slot) { ED.colSlot = +slot.dataset.slot; edBox.querySelectorAll(".slot").forEach(x => x.classList.toggle("sel", +x.dataset.slot === ED.colSlot)); }
  const fav = e.target.closest(".edfavs");
  if (fav) return favClick(e, fav.dataset.favmode);
  const sc = e.target.closest("[data-setc]");
  if (sc) {
    if (sc.closest("[data-setmode=brush]")) { setBrush(sc.dataset.setc.slice(1)); setStageTool("paint"); return renderEditor(); }
    setField("col", rgb(sc.dataset.setc), ED.colSlot); return renderEditor();
  }
  const chip = e.target.closest("[data-fx]");
  if (chip && chip.closest(".fxchips")) return setField("fx", +chip.dataset.fx);
  const kb = e.target.closest("[data-kind]"); if (kb) return setKind(kb.dataset.kind);
  const tb = e.target.closest("[data-tool]"); if (tb) { setStageTool(tb.dataset.tool); edBox.querySelectorAll("[data-tool]").forEach(b => b.setAttribute("aria-pressed", String(b === tb))); return; }
  const bs = e.target.closest("[data-brush]"); if (bs) { setBrush(bs.dataset.brush.slice(1)); setStageTool("paint"); renderEditor(); return; }
  const ef = e.target.closest("[data-eff]"); if (ef) return edEdit(forSel(l => { l.custom = { effectId: ef.dataset.eff }; }), { merge: false, rerender: true });
  const rm = e.target.closest("[data-rmpart]");
  if (rm) { const i = +rm.dataset.rmpart; return edEdit(forSel(l => { l.target = (l.target || []).filter((_, k) => k !== i); }), { merge: false, rerender: true }); }
  const a = e.target.closest("[data-act]")?.dataset.act; if (!a) return;
  const sel = edSel(), f = sel[0]; if (!f) return;
  if (a === "pickfx") return openFx("layer");
  if (a === "sets") return openSets();
  if (a === "palpick") return openSets(WLED_PALS);
  if (a === "favfx") { const id = f.fx, on = !store.favFx.includes(id); updateStore(st => setMember(st.favFx, id, on)); return renderEditor(); }
  if (a === "mycol" || a === "owncol") return edEdit(forSel(x => { if (colorMode(x.fx) === "palette") x.pal = a === "mycol" ? Math.max(0, myColorsPal(x)) : fxDefaultPal(x.fx); }), { merge: false, rerender: true });
  if (a === "eye") return setLayersOn([f.id], !f.on);
  if (a === "dup") return duplicateLayers(sel.map(l => l.id));
  if (a === "del") return askDelete(sel.map(l => l.id));
  if (a === "tgt") return openTargetDlg({ mode: "edit" });
  if (a === "raise") { const h = coveredAbove(f); if (h) { moveLayer(f.id, Math.max(...[...h.by.keys()].map(edIndex))); status(`Moved “${lname(f)}” above ${coverNames(h.by).replace(/&[^;]+;/g, "")}: it shows on all of its lights`); } return; }
  if (a === "pick") return pickOnDrawing();
  if (a === "ledadd") return addTypedLeds();
  if (a === "lookall") {
    const lk = look(f), to = sel.length > 1 ? sel.slice(1) : edLayers().filter(l => l.id !== f.id);
    return edit(() => { for (const l of to) Object.assign(l, structuredClone(lk)); });
  }
  if (a === "fillpaint") { const leds = []; for (const [x, y] of edRanges(f)) for (let p = x; p < y; p++) leds.push(p); if (isFn("paintLeds")) paintLeds(leds, ED.brush); return; }
  if (a === "clearpaint") { if (confirm("Remove all paint from this layer?")) edEdit(forSel(l => { if (kindOf(l) === "paint") l.paint = {}; }), { merge: false, rerender: true }); return; }
  if (a === "efflib") { if (isFn("openLibrary")) openLibrary("effects"); return; }
  if (a === "effnew" || a === "effedit") { if (isFn("openEffectEditor")) openEffectEditor({ effectId: a === "effedit" ? f.custom?.effectId : undefined, layerId: f.id, use: true }); else status("The custom effect editor isn't available", true); }
});
function favClick(e, mode) {
  if (e.target.dataset.rm) return updateStore(st => setMember(st.favColors, e.target.dataset.rm, false));
  if (e.target.dataset.add) { const f = edSel()[0]; const c = mode === "brush" ? "#" + ED.brush : mode === "pattern" ? (f?.pattern?.colors?.[ED.patPaint] || null) : f ? hex(f.col[ED.colSlot]) : null; if (c) updateStore(st => setMember(st.favColors, c, true)); return; }
  const fv = e.target.closest(".fav"); if (!fv) return;
  if (mode === "brush") { setBrush(fv.dataset.c.slice(1)); setStageTool("paint"); return renderEditor(); }
  if (mode === "pattern") return patAddColor(fv.dataset.c);
  setField("col", rgb(fv.dataset.c), ED.colSlot); renderEditor();
}
// Switching a layer's kind keeps what it covers. The Effect and Pattern tabs each keep their own
// effect (in this session): a pattern starts out still (Solid), since most effects draw their own
// colors over the pattern's, and going back to Effect brings back the effect you had.
const kindLooks = new Map();      // layer id → { effect: look, pattern: look }
function setKind(k) {
  edEdit(() => {
    const ls = edSel(), changed = ls.filter(l => kindOf(l) !== k);
    for (const l of changed) {
      const was = kindOf(l), saved = kindLooks.get(l.id) || {};
      if (was === "effect" || was === "pattern") saved[was] = { ...lookOf(l), col: structuredClone(l.col) };
      kindLooks.set(l.id, saved);
      if (k === "effect" && saved.effect) { const { col, ...lk } = saved.effect; Object.assign(l, lk); if (!l.cset) l.col = col; }
      else if (k === "pattern") {
        if (saved.pattern) { const { col, ...lk } = saved.pattern; Object.assign(l, lk); }
        else if (l.fx !== 0) { l.fx = 0; l.pal = 0; }
      }
      l.kind = k;
      if (k === "pattern" && !l.pattern && l.cset) l.pattern = { colors: l.cset.colors.slice(), cells: quickCells(l.cset.colors.length) };
      if (k === "pattern" && !l.pattern) { const c0 = hex(l.col[0]), c1 = isBlack(l.col[1]) ? "#ffffff" : hex(l.col[1]); l.pattern = { colors: [c0, c1], cells: [0, 1] }; }
      if (k === "paint" && !l.paint) l.paint = {};
      if (k === "custom" && !l.custom) { const lib = typeof EFFECTS_LIB !== "undefined" ? EFFECTS_LIB || [] : []; l.custom = lib[0] ? { effectId: lib[0].id } : null; }
    }
    if (k === "effect" && changed.length) { const moved = spreadSet(ls); for (const l of new Set([...changed, ...moved])) if (l.cset) csetToEffect(l); }
  }, { merge: false, rerender: true });
  if (k === "paint") setStageTool("paint");
  else if (["paint", "erase"].includes(window.studioStage?.tool)) setStageTool("select");
}
function setBrush(h) { ED.brush = String(h).replace(/^#/, "").toLowerCase(); try { if (window.studioStage) window.studioStage.brush = ED.brush; } catch {} }
function setStageTool(t) { try { window.studioStage?.setTool?.(t); } catch {} }
function addTypedLeds() {
  const inp = $("#ed-ledadd"); if (!inp) return;
  const rs = parseLedText(inp.value);
  if (!rs) { inp.setAttribute("aria-invalid", "true"); status("Type LED numbers like 0-49, 60, 70-80", true); return; }
  const bad = rs.some(([, b]) => b > COUNT);
  inp.value = ""; inp.removeAttribute("aria-invalid");
  edEdit(forSel(l => { l.target = addLeds(l.target || [], rs); }), { merge: false, rerender: true });
  if (bad) status(`This controller has LEDs 0–${COUNT - 1}; the rest was left out`, true);
}
// adds ranges to the target's one "leds" part (creating it)
function addLeds(target, rs) {
  const t = target.map(p => ({ ...p })), i = t.findIndex(p => p.k === "leds");
  if (i >= 0) t[i] = { k: "leds", ranges: mergeRs([...(t[i].ranges || []), ...rs]) }; else t.push({ k: "leds", ranges: mergeRs(rs) });
  return t;
}
function pickOnDrawing() {
  const st = window.studioStage, f = edSel()[0]; if (!st?.pick || !f) return;
  const ids = edSel().map(l => l.id);
  st.pick({ title: ids.length > 1 ? ids.length + " layers" : lname(f), onDone(rs) {
    if (!rs || !rs.length) return;
    edit(() => { for (const id of ids) { const l = layerById(id); if (l) l.target = addLeds(l.target || [], rs); } });
  } });
}

// small gradient preview of the selected palette (or the layer's colors for Default)
function renderPalbar() {
  const s = edSel()[0]; if (!s) return;
  let css = null; try { css = WledSim.paletteCss(s); } catch {}
  document.querySelectorAll("#editor .palbar").forEach(el => {
    el.style.background = css || `linear-gradient(90deg, ${hex(s.col[0])}, ${hex(s.col[0])})`;
    el.title = css ? (PAL[s.pal] || "Palette") + " palette colors" : "Default: the effect uses this layer's own colors";
    el.classList.toggle("default", !css);
  });
}
function renderFxChips() {
  const cur = edSel()[0]?.fx;
  const html = store.favFx.filter(i => FX[i]).map(i => `<button type="button" data-fx="${i}" class="${i === cur ? "on" : ""}" title="Use ${esc(fxName(i))} (a favorite effect)${is2D(i) ? ", 2D only" : ""}">★ ${esc(fxName(i))}${is2D(i) ? " " + TAG_2D : ""}</button>`).join("") ||
    `<span class="muted small" title="Star (☆) an effect in the picker and it gets a one-click button here">☆ your favorite effects show here</span>`;
  document.querySelectorAll(".fxchips").forEach(el => el.innerHTML = html);
}
const favHtml = addTitle => store.favColors.map(c => `<span class="fav" data-c="${c}" style="background:${c}" title="${c}: click to use it"><i data-rm="${c}" title="Remove from favorites">×</i></span>`).join("") +
  `<button class="mini" type="button" data-add="1" title="${addTitle}">☆ Save</button>`;
function renderEdFavs() {
  document.querySelectorAll(".edfavs").forEach(el => {
    const m = el.dataset.favmode;
    el.innerHTML = favHtml(m === "brush" ? "Save the paint color to your favorites" : m === "pattern" ? "Save the selected pattern color to your favorites" : "Save the highlighted color to your favorites");
  });
}
function renderPatFavs() { renderEdFavs(); }

// ---------- Lights: sections, runs and LED ranges ----------
// mode "edit": the selected layers' target (replaced for all of them on Done);
// mode "new": a new layer covering what's picked.
function openTargetDlg({ mode }) {
  const f = edSel()[0];
  const parts = mode === "edit" && f && (edSel().length === 1 || same(edSel(), l => l.target || [])) ? structuredClone(f.target || []) : [];
  ED.tg = { mode, parts };
  $("#tgttitle").textContent = mode === "new" ? "New layer: which lights?" : edSel().length > 1 ? `Lights for ${edSel().length} layers` : `Lights for “${lname(f)}”`;
  $("#tgtdone").textContent = mode === "new" ? "Add layer" : "Done";
  renderTargetDlg();
  const d = $("#tgtdlg"); if (!d.open) d.showModal();
}
function renderTargetDlg() {
  const tg = ED.tg, lt = edLights(), has = (k, lay, id) => tg.parts.some(p => p.k === k && p.layout === lay && p.id === id);
  // editing one layer: which sections / runs a layer above it already shows (adding them wouldn't show this look)
  const one = tg.mode === "edit" && edSel().length === 1 ? edSel()[0] : null;
  const under = part => { if (!one) return ""; const h = coveredAbove(one, partRanges(part)); return h && h.n * 2 >= rangesLen(partRanges(part)) ? `<em class="tg-under" title="${esc(`Covered by ${[...h.by.keys()].map(id => lname(layerById(id))).join(", ")}, higher in the list: it paints over this layer here`)}">covered</em>` : ""; };
  const leds = tg.parts.find(p => p.k === "leds");
  const groups = (lt?.layouts || []).filter(l => (l.sections || []).length || (l.runs || []).length).map(lay => `
    <section class="tg-lay"><h3>${esc(lay.name || "Layout")}</h3>
      ${(lay.sections || []).length ? `<div class="tg-kind">Sections</div><div class="tg-items">${lay.sections.map(s => `<label class="tg-it" title="LEDs ${esc(fmtRanges(mergeRs(s.ranges || []), 8))}"><input type="checkbox" data-tk="sec" data-lay="${esc(lay.id)}" data-tid="${esc(s.id)}"${has("sec", lay.id, s.id) ? " checked" : ""}><i class="tg-dot" style="background:${esc(s.color || "#888")}"></i><span>${esc(s.name || "Section")}</span>${under({ k: "sec", layout: lay.id, id: s.id })}<small>${rangesLen(mergeRs(s.ranges || []))} LEDs</small></label>`).join("")}</div>` : ""}
      ${(lay.runs || []).length ? `<div class="tg-kind">Runs</div><div class="tg-items">${lay.runs.map(r => `<label class="tg-it" title="LEDs ${r.start}–${r.start + r.count - 1}"><input type="checkbox" data-tk="run" data-lay="${esc(lay.id)}" data-tid="${esc(r.id)}"${has("run", lay.id, r.id) ? " checked" : ""}><i class="tg-dot run"></i><span>${esc(r.name || "Run")}</span>${under({ k: "run", layout: lay.id, id: r.id })}<small>${r.start}–${r.start + r.count - 1}</small></label>`).join("")}</div>` : ""}
    </section>`).join("");
  const n = tg.parts.length ? rangesLen(edRanges({ target: tg.parts })) : COUNT;
  $("#tgtbody").innerHTML = `
    <label class="tg-it tg-all"><input type="checkbox" data-tk="all"${tg.parts.length ? "" : " checked"}><span><b>All lights</b></span><small>every LED, 0–${COUNT - 1}</small></label>
    ${groups || `<p class="muted">${SERVER_MODE ? "No layouts use this controller yet. Draw your lights in <a href=\"layout.html\">Layouts</a> and name sections to pick them here." : "Layouts aren't available without the Glowsmith server: type LED ranges below."}</p>`}
    <section class="tg-lay"><h3>LED ranges</h3>
      <div class="tchips">${leds ? leds.ranges.map((r, i) => `<span class="tchip big">LEDs ${esc(fmtRanges([r]))}<button type="button" class="tx" data-tgrm="${i}" aria-label="Remove">×</button></span>`).join("") : `<span class="muted">None</span>`}</div>
      <div class="ed-ledadd"><input type="text" id="tg-led" placeholder="e.g. 0-49, 60, 100-120" inputmode="numeric" aria-label="LED ranges"><button type="button" class="mini" data-tgadd="1">Add</button></div>
    </section>
    <p class="muted tg-sum">${tg.parts.length ? `<b>${n}</b> LED${n === 1 ? "" : "s"}.` : "Every LED."} Sections and runs stay linked: change them in Layouts and the layer follows.</p>`;
}
$("#tgtbody").addEventListener("change", e => {
  const c = e.target.closest("[data-tk]"); if (!c) return;
  const tg = ED.tg;
  if (c.dataset.tk === "all") { if (c.checked) tg.parts = []; }
  else {
    const part = { k: c.dataset.tk, layout: c.dataset.lay, id: c.dataset.tid };
    tg.parts = tg.parts.filter(p => !(p.k === part.k && p.layout === part.layout && p.id === part.id));
    if (c.checked) tg.parts.push(part);
  }
  renderTargetDlg();
});
$("#tgtbody").addEventListener("pointerover", e => { const it = e.target.closest(".tg-it"); const c = it?.querySelector("[data-tk]"); if (!c || c.dataset.tk === "all") return; flashRanges(partRanges({ k: c.dataset.tk, layout: c.dataset.lay, id: c.dataset.tid })); });
function tgAddTyped() {
  const inp = $("#tg-led"), rs = parseLedText(inp.value);
  if (!rs) { inp.setAttribute("aria-invalid", "true"); return; }
  ED.tg.parts = addLeds(ED.tg.parts, rs); renderTargetDlg(); $("#tg-led")?.focus();
}
$("#tgtbody").addEventListener("click", e => {
  if (e.target.closest("[data-tgadd]")) return tgAddTyped();
  const rm = e.target.closest("[data-tgrm]");
  if (rm) { const i = +rm.dataset.tgrm, t = ED.tg.parts, k = t.findIndex(p => p.k === "leds"); t[k] = { k: "leds", ranges: t[k].ranges.filter((_, j) => j !== i) }; if (!t[k].ranges.length) t.splice(k, 1); renderTargetDlg(); }
});
$("#tgtbody").addEventListener("keydown", e => { if (e.target.id === "tg-led" && e.key === "Enter") { e.preventDefault(); tgAddTyped(); } });
$("#tgtcancel").onclick = () => $("#tgtdlg").close();
$("#tgtdlg").addEventListener("click", e => { if (e.target.id === "tgtdlg") $("#tgtdlg").close(); });
$("#tgtdone").onclick = () => {
  const tg = ED.tg; $("#tgtdlg").close();
  const pend = $("#tg-led")?.value.trim(); if (pend) { const rs = parseLedText(pend); if (rs) tg.parts = addLeds(tg.parts, rs); }
  if (tg.mode === "new") { addLayer({ target: structuredClone(tg.parts) }); showEditPanel(); }
  else {
    const ids = edSel().map(l => l.id); edit(() => { for (const id of ids) { const l = layerById(id); if (l) l.target = structuredClone(tg.parts); } });
    const h = ids.length === 1 && coveredAbove(layerById(ids[0]));
    if (h) status(`${h.n} of its LEDs are covered by ${coverNames(h.by).replace(/&[^;]+;/g, "")}, higher in the list: “Move it above” shows the look there`);
  }
};

// ---------- effect picker (#fxdlg) ----------
let fxMode = "layer", fxCatSel = ui.fxCat || "all";
function openFx(mode = "layer") {
  fxMode = mode; $("#fxsearch").value = "";
  const sel = edSel();
  $("#fxdlgtitle").textContent = "Effect for " + (sel.length > 1 ? sel.length + " layers" : sel[0] ? lname(sel[0]) : "the layer");
  renderFxDialog(); $("#fxdlg").showModal(); drawFxPrev(); fxPrevLoop();
  if (!phoneMQ.matches) $("#fxsearch").focus();      // on phones that would pop the keyboard over half the picker
}
const fxCurrent = () => edSel()[0]?.fx;
// a pattern's effect: 🔒 marks the effects that can't show the pattern's colors
const PAT_LOCK_TIP = "Doesn't show your pattern: it brings its own colors, or its only motion is a change of color";
function renderFxDialog() {
  const q = $("#fxsearch").value.trim().toLowerCase(), cur = fxCurrent(), sel = edSel();
  const pat = sel.length > 0 && sel.every(l => kindOf(l) === "pattern");
  const locked = i => pat ? patternNo(i) : colorMode(i) === "fixed", lockTip = i => pat ? PAT_LOCK_TIP : MODE_TIP[colorMode(i)];
  const hl = $("#fxhidefixed").parentElement; if (hl) { hl.lastChild.textContent = pat ? " Hide 🔒 effects that don't show a pattern" : " Hide 🔒 fixed-color effects"; hl.title = pat ? "Hide effects marked 🔒: they bring their own colors, or stand still, on a pattern" : "Hide effects marked 🔒: they use their own built-in colors instead of yours"; }
  const inCat = c => EFFECTS.filter(([, i]) => c === "all" || (c === "fav" ? store.favFx.includes(i) : fxCat(i) === c));
  $("#fxcats").innerHTML = FX_CATS.map(([c, n]) => { const k = inCat(c).length; return (k || c === "fav") ? `<button class="gi${c === fxCatSel && !q ? " sel" : ""}" type="button" data-cat="${c}" title="Show ${esc(n)}">${esc(n)}<span class="n">${k}</span></button>` : ""; }).join("");
  let list = q ? EFFECTS.filter(([n]) => n.toLowerCase().includes(q)) : inCat(fxCatSel);
  if ($("#fxhidefixed").checked) list = list.filter(([, i]) => !locked(i) || i === cur);
  $("#fxlist").innerHTML = list.map(([n, i]) => `<div class="fxi${i === cur ? " sel" : ""}${pat && locked(i) ? " nopat" : ""}" data-fx="${i}" role="button" tabindex="0" title="Try ${esc(n)}${locked(i) ? pat ? " (doesn't show your pattern)" : " (uses its own colors)" : ""}">
      <button class="star${store.favFx.includes(i) ? " on" : ""}" type="button" data-star="${i}" title="${store.favFx.includes(i) ? "Remove from favorites" : "Add to favorites"}">${store.favFx.includes(i) ? "★" : "☆"}</button>
      <span class="nm">${esc(n)}</span>${is2D(i) ? TAG_2D : ""}${locked(i) ? `<span class="tag fixed" title="${esc(lockTip(i))}">🔒</span>` : ""}${colorMode(i) === "fixed" ? `<span class="fxstrip" style="background:${fixedCss(i)}" title="The colors ${esc(n)} uses"></span>` : ""}</div>`).join("") ||
    `<p class="muted" style="padding:6px">${fxCatSel === "fav" && !q ? "No favorites yet: tap ☆ on any effect." : "No effects match."}</p>`;
}
$("#fxcats").addEventListener("click", e => { const b = e.target.closest("[data-cat]"); if (!b) return; fxCatSel = ui.fxCat = b.dataset.cat; saveUi(); $("#fxsearch").value = ""; renderFxDialog(); });
$("#fxsearch").addEventListener("input", renderFxDialog);
$("#fxhidefixed").checked = !!ui.hideFixed;
$("#fxhidefixed").onchange = e => { ui.hideFixed = e.target.checked; saveUi(); renderFxDialog(); };
function fxPick(e) {
  const st = e.target.closest("[data-star]");
  if (st) { const id = +st.dataset.star, on = !store.favFx.includes(id); updateStore(x => setMember(x.favFx, id, on)); return; }
  const it = e.target.closest("[data-fx]"); if (!it) return;
  setField("fx", +it.dataset.fx);
  renderFxDialog(); drawFxPrev();
}
$("#fxlist").addEventListener("click", fxPick);
$("#fxlist").addEventListener("keydown", e => { if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("fxi")) { e.preventDefault(); fxPick(e); } });
$("#fxdone").onclick = () => $("#fxdlg").close();
$("#fxdlg").addEventListener("click", e => { if (e.target.id === "fxdlg") $("#fxdlg").close(); });
// The picker's own preview strip (it covers the stage on phones): only the layers being edited,
// zoomed in to their own lights (the LEDs they cover, side by side, a small gap between separate
// pieces), drawn from those layers alone, so you see exactly what the effect does to them.
// Still colors unless Animate is on.
let animFx = animPref();   // Settings → Appearance → Animate effect previews
function editedLeds(sel) {
  let rs = [];
  try { for (const l of sel) rs = rs.concat(resolveTarget(l)); } catch { return []; }
  return isFn("mergeLedRanges") ? mergeLedRanges(rs) : rs;
}
function drawFxPrev() {
  if (!COUNT || !$("#fxdlg").open) return;
  const H = 22, [ctx, W] = sizeCanvas($("#cvFxPrev"), H);
  ctx.fillStyle = tok("strip"); ctx.fillRect(0, 0, W, H);
  const sel = typeof edSel === "function" ? edSel() : [];
  if (!sel.length) return;
  const order = L.filter(l => sel.includes(l)), rs = editedLeds(order);
  let fr = null;
  try { fr = isFn("previewColors") ? previewColors(order, animFx ? (performance.now() - (typeof t0 !== "undefined" ? t0 : 0)) / 1000 : null) : null; } catch (e) { console.warn(e); }
  if (!fr || !rs.length) return;
  const n = rs.reduce((t, [a, b]) => t + (b - a), 0), gapPx = rs.length > 1 ? Math.min(6, W / 40) : 0;
  const px = (W - gapPx * (rs.length - 1)) / n;
  let x = 0;
  for (const [a, b] of rs) {
    for (let p = a; p < b; p++) { const c = gam(fr[p]); if (c) { ctx.fillStyle = `rgb(${c[0]},${c[1]},${c[2]})`; ctx.fillRect(x, 0, Math.max(px, 1) + (px > 3 ? -0.5 : 0.3), H); } x += px; }
    x += gapPx;
  }
  const cv = $("#cvFxPrev"); cv.title = `${sel.length > 1 ? sel.length + " layers" : lname(sel[0])} with this effect: ${n} LED${n === 1 ? "" : "s"}${rs.length > 1 ? ` in ${rs.length} pieces` : ""}`;
}
let fxRaf = 0, fxLast = 0;
function fxPrevLoop() {
  if (fxRaf) return;
  const tick = ts => {
    fxRaf = 0;
    if (!$("#fxdlg").open || !animFx) return;
    fxRaf = requestAnimationFrame(tick);
    if (ts - fxLast < 12) return; fxLast = ts; drawFxPrev();
  };
  fxRaf = requestAnimationFrame(tick);
}
$("#fxanim").checked = animFx;
$("#fxanim").onchange = e => { animFx = e.target.checked; setAnimPref(animFx); if (typeof setAnimate === "function") setAnimate(animFx); drawFxPrev(); fxPrevLoop(); };

// ---------- panels on phones: Layers | Edit ----------
function showEditPanel() { setPTab("edit"); }
function setPTab(t) {
  const m = $("#main"); if (!m) return;
  m.dataset.ptab = t;
  document.querySelectorAll(".st-ptabs [data-ptab]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.ptab === t)));
}
document.querySelector(".st-ptabs")?.addEventListener("click", e => { const b = e.target.closest("[data-ptab]"); if (b) setPTab(b.dataset.ptab); });
