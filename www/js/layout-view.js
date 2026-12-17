// Dashboard "Layout view": every layout placed on one blueprint canvas, lit by
// every controller's live lights; an Edit mode arranges them (move, scale,
// rotate, stack order, backgrounds) and saves the arrangement as the view
// "main" (/api/views, docs/ARCHITECTURE.md → Views).
//
//   const lv = createLayoutView(el, { controllers: () => list, status: id => Status|undefined });
//   lv.refresh()          // controllers/statuses changed: re-evaluate who streams
//   lv.reload()           // layouts / the view changed on the server
//
// The timeline editor shows the same view lit by its own preview instead of the controllers:
//   const lv = createLayoutView(el, { controllers, frames: "external", title: "Your house", lit: () => [ids] });
//   lv.setFrame(controllerId, rgb, ledCount); lv.clearFrames(); lv.destroy();
//
// Live frames come from live-hub.js, so the cards' mini strips and this view
// share ONE websocket per controller (a controller used by several layouts
// lights all of them). Streaming pauses while the view is off-screen or the
// tab is hidden.
import { api } from "./api.js";
import { subscribe } from "./sse.js";
import { icon, esc, toast } from "./ui.js";
import { watchLive } from "./live-hub.js";
import { LayoutView } from "./layout/view.js";
import { normalizeLayout, History } from "./layout/model.js";
import { composeView, defaultItems, placeNew, localBounds, itemCorners, itemMatrix, applyMatrix, invertMatrix, aabb, round } from "./layout/compose.js";

const VIEW_ID = "main";
const LS_HIDE = "glowsmith:houseInviteHidden";
const LS_SHOWN = "glowsmith:layoutViewShown";     // "1": the dashboard showed the drawing last time (placeholder at load)
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
const RAD = Math.PI / 180;
const MIN_SCALE = 0.02, MAX_SCALE = 50;
const isTyping = t => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const sameItems = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const cleanItem = it => ({
  layoutId: it.layoutId, x: round(it.x, 2), y: round(it.y, 2), scale: round(it.scale, 4),
  rotation: round(((it.rotation % 360) + 360) % 360, 2), z: it.z, showBackground: it.showBackground !== false,
});

export function createLayoutView(el, { controllers = () => [], status = () => null, frames = "live", title = "Layout view", lit = () => [] } = {}) {
  const external = frames === "external";    // frames come from setFrame (the editor's preview), not the controllers
  let list = null;                 // layout summaries [{ id, name, updatedAt, controllers }]
  const layouts = new Map();       // id → normalized full layout (fetched as needed)
  let saved = null;                // the server's view, or null (never saved: derived default)
  let items = [];                  // what's drawn now (the edit's working copy while editing)
  let editing = false, hist = null, base = null, sel = null, drag = null, guides = [], hover = null, conflict = false, remote = false;
  let view = null, comp = null, visible = false, loadSeq = 0, menu = null, ro = null;
  const cache = new Map();         // composeView cache
  const watchers = new Map();      // controllerId → watcher
  el.classList.add("lv");
  el.hidden = true;
  // It was there last time: hold its place from the first frame, so the cards under it
  // don't get pushed down when the layouts arrive.
  if (!external && lsGet(LS_SHOWN) === "1" && !lsGet(LS_HIDE)) renderPlaceholder();

  const ctl = id => controllers().find(c => c.id === id);
  const ledCount = id => status(id)?.info?.leds?.count || 0;
  const nameOf = id => layouts.get(id)?.name || list?.find(l => l.id === id)?.name || "Layout";
  const live = () => items.filter(it => layouts.has(it.layoutId));
  const coarse = () => matchMedia("(pointer: coarse)").matches;

  /* ------------------------------------------------------------ data */
  async function fetchLayout(id, updatedAt) {
    const have = layouts.get(id);
    if (have && (!updatedAt || have.updatedAt === updatedAt)) return have;
    const L = normalizeLayout(await api.layouts.get(id));
    layouts.set(id, L);
    return L;
  }
  async function reload() {
    const seq = ++loadSeq;
    let v;
    try {
      // the list, not GET /api/views/main: a view never saved isn't an error (no 404 in the console)
      const [l, vs] = await Promise.all([api.layouts.list(), api.views.list()]);
      list = l.layouts; v = vs.views.find(x => x.id === VIEW_ID) || null;
    } catch (e) { if (seq === loadSeq && !comp) renderError(e); return; }
    if (seq !== loadSeq) return;
    for (const id of [...layouts.keys()]) if (!list.some(l => l.id === id)) layouts.delete(id);
    if (!list.length) { saved = v; items = []; setComp(null); renderEmpty(); return; }
    // the layouts to draw: the saved view's, or (never saved) all of them side by side
    const need = v ? v.items.map(it => it.layoutId) : list.map(l => l.id);
    if (editing) for (const it of items) need.push(it.layoutId);
    try {
      await Promise.all([...new Set(need)].filter(id => list.some(l => l.id === id)).map(id => fetchLayout(id, list.find(l => l.id === id).updatedAt)));
    } catch (e) { if (seq === loadSeq && !comp) renderError(e); return; }
    if (seq !== loadSeq) return;
    saved = v;
    if (editing) {
      // keep the edit; layouts deleted meanwhile leave it
      if (items.some(it => !layouts.has(it.layoutId))) { items = live(); hist.push(items); }
      if (v && v.updatedAt !== base) showRemoteBanner();
    } else {
      items = v ? v.items.map(it => ({ ...it })) : defaultItems(list.map(l => layouts.get(l.id)).filter(Boolean));
    }
    renderFrame();
    render({ fit: !editing });
  }

  /* ------------------------------------------------------------ drawing */
  function render({ fit = false } = {}) {
    if (!view) return;
    comp = composeView(live(), layouts, { cache });
    setComp(comp);
    view.setOptions({ itemLabels: live().map(it => ({ text: nameOf(it.layoutId), corners: itemCorners(it, localBounds(layouts.get(it.layoutId), it.showBackground !== false)) })) });
    if (fit) view.fit();
    renderHead(); renderTools(); renderHint();
  }
  function setComp(l) {
    if (!l) { for (const w of watchers.values()) w.close(); watchers.clear(); view?.destroy(); view = null; comp = null; return; }
    const ids = new Set(external ? [] : l.runs.map(r => r.controllerId).filter(Boolean));
    for (const [id, w] of watchers) if (!ids.has(id)) { w.close(); watchers.delete(id); view?.clearFrames(id); }
    for (const id of ids) if (!watchers.has(id)) {
      const w = watchLive(id, {
        onFrame: f => { if (w.wanted) view?.setFrame(id, f, ledCount(id)); },
        onMode: m => { if (m !== "live") view?.clearFrames(id); renderLegend(); },
      });
      watchers.set(id, w);
    }
    view.setOptions({ controllerColors: Object.fromEntries(controllers().map(c => [c.id, c.color])) });
    view.setLayout(l);
    refresh();
  }

  /** controllers/statuses changed */
  function refresh() {
    if (!comp) { if (list && !list.length && !el.classList.contains("house-invite")) renderEmpty(); return; }
    if (external) { renderLegend(); return; }
    for (const [id, w] of watchers) {
      const s = status(id);
      const want = visible && !document.hidden && !!s?.online && s.state?.on !== false && !!ctl(id);
      w.want(want);
      if (!want) view?.clearFrames(id);
    }
    renderLegend();
  }

  /** Edit-mode overlay: boxes, handles, snap guides (CSS px). */
  function overlay(ctx, v) {
    if (!editing) return;
    const T = v.theme, dpr = 1;
    ctx.save();
    ctx.lineWidth = 1;
    for (const it of sortedItems()) {
      const c = screenCorners(it);
      const isSel = it.layoutId === sel, isHover = it.layoutId === hover && !isSel;
      ctx.beginPath(); c.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath();
      ctx.strokeStyle = T.select;
      ctx.globalAlpha = isSel ? 1 : isHover ? 0.75 : 0.35;
      ctx.setLineDash(isSel ? [] : [5, 4]);
      ctx.lineWidth = isSel ? 1.5 : 1;
      ctx.stroke();
      if (isSel) { ctx.globalAlpha = 0.06; ctx.fillStyle = T.select; ctx.fill(); }
    }
    ctx.setLineDash([]); ctx.globalAlpha = 1;
    const it = items.find(i => i.layoutId === sel && layouts.has(i.layoutId));
    if (it) {
      const hs = handles(it), r = coarse() ? 7 : 5;
      ctx.beginPath(); ctx.moveTo(hs.topMid[0], hs.topMid[1]); ctx.lineTo(hs.rotate[0], hs.rotate[1]);
      ctx.strokeStyle = T.select; ctx.lineWidth = 1.5; ctx.stroke();
      for (const [x, y] of hs.corners) {
        ctx.fillStyle = T.labelFg; ctx.strokeStyle = T.select; ctx.lineWidth = 1.5;
        ctx.fillRect(x - r, y - r, 2 * r, 2 * r); ctx.strokeRect(x - r, y - r, 2 * r, 2 * r);
      }
      ctx.beginPath(); ctx.arc(hs.rotate[0], hs.rotate[1], r + 1.5, 0, 6.2832);
      ctx.fillStyle = T.select; ctx.fill();
      ctx.strokeStyle = T.labelFg; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(hs.rotate[0], hs.rotate[1], r - 1.5, -2.4, 1.4); ctx.stroke();
      if (drag?.kind === "rotate") {
        ctx.font = "600 11px ui-monospace, Menlo, monospace"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
        const t = `${Math.round(it.rotation)}°`, w = ctx.measureText(t).width + 10;
        ctx.fillStyle = T.labelBg; ctx.fillRect(hs.rotate[0] + 14, hs.rotate[1] - 9, w, 18);
        ctx.fillStyle = T.labelFg; ctx.fillText(t, hs.rotate[0] + 19, hs.rotate[1]);
      }
    }
    if (guides.length) {
      ctx.strokeStyle = T.select; ctx.globalAlpha = 0.9; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
      ctx.beginPath();
      for (const g of guides) {
        if (g.x != null) { const [x, y0] = v.toScreen(g.x, g.y0), [, y1] = v.toScreen(g.x, g.y1); ctx.moveTo(Math.round(x) + 0.5, y0); ctx.lineTo(Math.round(x) + 0.5, y1); }
        else { const [x0, y] = v.toScreen(g.x0, g.y), [x1] = v.toScreen(g.x1, g.y); ctx.moveTo(x0, Math.round(y) + 0.5); ctx.lineTo(x1, Math.round(y) + 0.5); }
      }
      ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.restore();
    void dpr;
  }

  /* ------------------------------------------------------------ geometry helpers */
  const sortedItems = () => live().slice().sort((a, b) => a.z - b.z);
  const lbOf = it => localBounds(layouts.get(it.layoutId), it.showBackground !== false);
  const worldCorners = it => itemCorners(it, lbOf(it));
  const screenCorners = it => worldCorners(it).map(([x, y]) => view.toScreen(x, y));
  function handles(it) {
    const c = screenCorners(it);
    const cx = (c[0][0] + c[2][0]) / 2, cy = (c[0][1] + c[2][1]) / 2;
    const topMid = [(c[0][0] + c[1][0]) / 2, (c[0][1] + c[1][1]) / 2];
    let nx = topMid[0] - cx, ny = topMid[1] - cy;
    const d = Math.hypot(nx, ny);
    // a box squashed to nothing: straight up
    if (d < 1e-3) { nx = 0; ny = -1; } else { nx /= d; ny /= d; }
    const off = coarse() ? 34 : 26;
    let rotate = [topMid[0] + nx * off, topMid[1] + ny * off], from = topMid;
    // off the canvas (a layout touching the top edge): the handle goes on the other side
    const out = p => p[0] < 8 || p[1] < 8 || p[0] > view.w - 8 || p[1] > view.h - 8;
    if (out(rotate)) {
      const bm = [(c[2][0] + c[3][0]) / 2, (c[2][1] + c[3][1]) / 2], alt = [bm[0] - nx * off, bm[1] - ny * off];
      if (!out(alt)) { rotate = alt; from = bm; }
    }
    return { corners: c, center: [cx, cy], topMid: from, rotate };
  }
  /** Which handle / item is under a CSS-px point of the canvas. */
  function hitTest(px, py) {
    const tol = coarse() ? 22 : 10;
    const it = items.find(i => i.layoutId === sel && layouts.has(i.layoutId));
    if (it) {
      const hs = handles(it);
      if (Math.hypot(px - hs.rotate[0], py - hs.rotate[1]) <= tol + 2) return { kind: "rotate", it };
      for (let k = 0; k < 4; k++) if (Math.hypot(px - hs.corners[k][0], py - hs.corners[k][1]) <= tol) return { kind: "scale", it, corner: k };
    }
    const [wx, wy] = [(px - view.tx) / view.scale, (py - view.ty) / view.scale];
    for (const i of sortedItems().reverse()) {
      const [u, v] = applyMatrix(invertMatrix(itemMatrix(i)), wx, wy), b = lbOf(i), pad = 4 / (view.scale * i.scale);
      if (u >= b.x - pad && u <= b.x + b.w + pad && v >= b.y - pad && v <= b.y + b.h + pad) return { kind: "move", it: i };
    }
    return null;
  }

  /* ------------------------------------------------------------ editing */
  function setItems(next, key = null) { items = next; hist?.push(items, key); render(); }
  function updateItem(id, patch, key) { setItems(items.map(it => (it.layoutId === id ? { ...it, ...patch } : it)), key); }
  function select(id) { sel = id; closeMenu(); renderTools(); view?.invalidate(); }

  function enterEdit() {
    if (editing || !view) return;
    editing = true; conflict = false; remote = false;
    base = saved?.updatedAt || null;
    items = live().map(it => ({ ...it }));
    hist = new History(items);
    sel = null;
    el.classList.add("lv-editing");
    view.setOptions({ panZoom: true, dragPan: false });
    view.canvas.style.touchAction = "none";
    view.canvas.setAttribute("aria-label", "Layout view editor: drag a layout to move it, drag its corners to resize, the round handle to rotate");
    renderFrame();
    render({ fit: true });
    addEventListener("keydown", onKey);
    addEventListener("beforeunload", onUnload);
  }
  function exitEdit() {
    editing = false; drag = null; guides = []; sel = null; hist = null; conflict = false; remote = false;
    closeMenu();
    el.classList.remove("lv-editing");
    removeEventListener("keydown", onKey);
    removeEventListener("beforeunload", onUnload);
    view?.setOptions({ panZoom: false, dragPan: true });
    if (view) view.canvas.style.touchAction = "auto";
    renderFrame();
  }
  const dirty = () => editing && (!saved || !sameItems(live().map(cleanItem), saved.items.map(cleanItem)));
  function onUnload(e) { if (dirty()) { e.preventDefault(); e.returnValue = ""; } }
  function cancel() {
    exitEdit();
    items = saved ? saved.items.map(it => ({ ...it })) : defaultItems((list || []).map(l => layouts.get(l.id)).filter(Boolean));
    render({ fit: true });
    reload();
  }
  async function save(force = false) {
    const btn = el.querySelector("[data-save]");
    const z = sortedItems().map(it => it.layoutId);
    const body = { name: saved?.name || "Layout view", items: live().map(it => cleanItem({ ...it, z: z.indexOf(it.layoutId) })) };
    if (saved?.canvas) body.canvas = saved.canvas;
    btn?.setAttribute("aria-busy", "true");
    try {
      const v = await api.views.put(VIEW_ID, body, force ? "*" : base);
      saved = v; base = v.updatedAt;
      exitEdit();
      items = v.items.map(it => ({ ...it }));
      render({ fit: true });
      toast("Layout view saved", { kind: "success" });
    } catch (e) {
      if (e.status === 409) { conflict = true; renderBanner(); }
      else toast("Couldn't save the layout view: " + e.message, { kind: "error" });
    } finally { btn?.removeAttribute("aria-busy"); }
  }
  function undo() { if (hist?.canUndo) { items = hist.undo(); if (!items.some(i => i.layoutId === sel)) sel = null; render(); } }
  function redo() { if (hist?.canRedo) { items = hist.redo(); render(); } }
  function restack(dir) {
    const order = sortedItems().map(i => i.layoutId), k = order.indexOf(sel);
    if (k < 0) return;
    const j = dir > 0 ? Math.min(order.length - 1, k + 1) : Math.max(0, k - 1);
    if (j === k) return;
    [order[k], order[j]] = [order[j], order[k]];
    setItems(items.map(it => ({ ...it, z: order.indexOf(it.layoutId) })));
  }
  function removeSel() {
    if (!sel) return;
    const name = nameOf(sel);
    setItems(items.filter(it => it.layoutId !== sel));
    sel = null; renderTools();
    toast(`${name} removed from the view`, { action: { label: "Undo", onClick: undo } });
  }
  async function addLayout(id) {
    closeMenu();
    let L;
    try { L = await fetchLayout(id, list?.find(l => l.id === id)?.updatedAt); }
    catch (e) { toast("Couldn't load that layout: " + e.message, { kind: "error" }); return; }
    if (!editing || items.some(it => it.layoutId === id)) return;
    const it = placeNew(live(), layouts, L);
    setItems([...items, it]);
    sel = id;
    view.fit();
    renderTools();
  }
  function onKey(e) {
    if (!editing || isTyping(e.target) || e.target.closest?.("dialog")) return;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
    if (e.key === "Escape") { if (menu) closeMenu(); else select(null); return; }
    if (!sel) return;
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); removeSel(); return; }
    const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (arrows) {
      e.preventDefault();
      const step = (e.shiftKey ? 10 : 1) / view.scale, it = items.find(i => i.layoutId === sel);
      updateItem(sel, { x: it.x + arrows[0] * step, y: it.y + arrows[1] * step }, "nudge");
    }
  }

  /* pointer: drag an item, its corners (scale around the opposite corner) or the rotate handle */
  function local(e) { const r = view.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  function onDown(e) {
    if (!editing || view.panning || (e.button !== 0 && e.pointerType === "mouse")) return;
    closeMenu();
    const [px, py] = local(e), hit = hitTest(px, py);
    if (!hit) { if (sel) select(null); view.startPan(e); return; }
    e.preventDefault();
    if (hit.it.layoutId !== sel) select(hit.it.layoutId);
    const it = hit.it, w0 = view.toWorld(e.clientX, e.clientY), b = lbOf(it), m = itemMatrix(it);
    const lc = [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
    drag = { kind: hit.kind, id: it.layoutId, pointer: e.pointerId, start: { ...it }, w0, b, lc, m, moved: false };
    if (hit.kind === "scale") { drag.corner = hit.corner; drag.pivotL = lc[(hit.corner + 2) % 4]; drag.pivotW = applyMatrix(m, ...drag.pivotL); }
    if (hit.kind === "rotate") { drag.cL = [b.x + b.w / 2, b.y + b.h / 2]; drag.cW = applyMatrix(m, ...drag.cL); drag.a0 = Math.atan2(w0[1] - drag.cW[1], w0[0] - drag.cW[0]); }
    try { view.canvas.setPointerCapture(e.pointerId); } catch {}
  }
  function onMove(e) {
    if (!editing) return;
    if (!drag) {
      if (e.pointerType !== "mouse" || view.panning) return;
      const [px, py] = local(e), hit = hitTest(px, py);
      const id = hit?.it.layoutId || null;
      view.canvas.style.cursor = !hit ? "" : hit.kind === "rotate" ? "grab" : hit.kind === "scale" ? ((hit.corner % 2) ? "nesw-resize" : "nwse-resize") : "move";
      if (id !== hover) { hover = id; view.invalidate(); }
      return;
    }
    if (e.pointerId !== drag.pointer) return;
    const [wx, wy] = view.toWorld(e.clientX, e.clientY), s0 = drag.start;
    let patch;
    if (drag.kind === "move") {
      const dx = wx - drag.w0[0], dy = wy - drag.w0[1];
      if (!drag.moved && Math.hypot(dx, dy) * view.scale < 3) return;
      patch = { x: s0.x + dx, y: s0.y + dy };
      guides = [];
      if (!e.altKey) Object.assign(patch, snap({ ...s0, ...patch }));
    } else if (drag.kind === "scale") {
      const P = drag.pivotW, K = applyMatrix(drag.m, ...drag.lc[drag.corner]);
      const D = [K[0] - P[0], K[1] - P[1]], dd = D[0] * D[0] + D[1] * D[1] || 1;
      const t = ((wx - P[0]) * D[0] + (wy - P[1]) * D[1]) / dd;
      const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, s0.scale * Math.max(0.02, t)));
      const q = applyMatrix(itemMatrix({ x: 0, y: 0, scale, rotation: s0.rotation }), ...drag.pivotL);
      patch = { scale, x: P[0] - q[0], y: P[1] - q[1] };
    } else {
      const a = Math.atan2(wy - drag.cW[1], wx - drag.cW[0]);
      let rot = s0.rotation + (a - drag.a0) / RAD;
      if (e.shiftKey) rot = Math.round(rot / 15) * 15;
      else { const r90 = Math.round(rot / 90) * 90; if (Math.abs(rot - r90) < 4) rot = r90; }
      rot = ((rot % 360) + 360) % 360;
      const q = applyMatrix(itemMatrix({ x: 0, y: 0, scale: s0.scale, rotation: rot }), ...drag.cL);
      patch = { rotation: rot, x: drag.cW[0] - q[0], y: drag.cW[1] - q[1] };
    }
    drag.moved = true;
    items = items.map(it => (it.layoutId === drag.id ? { ...it, ...patch } : it));
    dragRender();
  }
  // pointermove can fire several times per display frame (and 120+ Hz on phones): recompose
  // and redraw once per frame, and leave the toolbar alone while dragging (it doesn't change)
  let dragRaf = 0;
  function dragRender() {
    if (dragRaf) return;
    dragRaf = requestAnimationFrame(() => {
      dragRaf = 0;
      if (!view) return;
      comp = composeView(live(), layouts, { cache });
      view.setLayout(comp);        // same layouts and controllers: no watcher / legend changes
      view.setOptions({ itemLabels: live().map(it => ({ text: nameOf(it.layoutId), corners: itemCorners(it, lbOf(it)) })) });
      renderHead();
    });
  }
  function flushDrag() { if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; } }
  function onUp(e) {
    if (!drag || e.pointerId !== drag.pointer) return;
    flushDrag();
    const d = drag; drag = null; guides = [];
    if (d.moved) hist.push(items); else view.invalidate();
    render();
  }
  function cancelDrag() {
    if (!drag) return;
    flushDrag();
    const d = drag; drag = null; guides = [];
    if (d.moved) { items = items.map(it => (it.layoutId === d.id ? d.start : it)); render(); }
  }
  /** Align the moved item's box edges / centers with the others' (within 6 px). */
  function snap(it) {
    const me = aabb(worldCorners(it)), thr = 6 / view.scale;
    const others = live().filter(o => o.layoutId !== it.layoutId).map(o => aabb(worldCorners(o)));
    const xs = r => [r.x, r.x + r.w / 2, r.x + r.w], ys = r => [r.y, r.y + r.h / 2, r.y + r.h];
    let bx = null, by = null;
    for (const o of others) {
      for (const a of xs(me)) for (const b of xs(o)) { const d = b - a; if (Math.abs(d) <= thr && (!bx || Math.abs(d) < Math.abs(bx.d))) bx = { d, at: b, o }; }
      for (const a of ys(me)) for (const b of ys(o)) { const d = b - a; if (Math.abs(d) <= thr && (!by || Math.abs(d) < Math.abs(by.d))) by = { d, at: b, o }; }
    }
    const out = {};
    if (bx) { out.x = it.x + bx.d; }
    if (by) { out.y = it.y + by.d; }
    const m2 = { x: me.x + (bx?.d || 0), y: me.y + (by?.d || 0), w: me.w, h: me.h };
    if (bx) guides.push({ x: bx.at, y0: Math.min(m2.y, bx.o.y) - 20, y1: Math.max(m2.y + m2.h, bx.o.y + bx.o.h) + 20 });
    if (by) guides.push({ y: by.at, x0: Math.min(m2.x, by.o.x) - 20, x1: Math.max(m2.x + m2.w, by.o.x + by.o.w) + 20 });
    return out;
  }

  /* ------------------------------------------------------------ DOM */
  function renderPlaceholder() {
    el.hidden = false;
    el.className = "card lv lv-loading";
    el.setAttribute("aria-busy", "true");
    el.innerHTML = `<div class="card-head lv-head"><span class="px-label">Layout view</span><span class="lv-sub"></span></div>
      <div class="lv-stage" aria-hidden="true"></div><div class="lv-legend"><span class="sk-line" style="width:40%"></span></div>`;
  }
  function renderFrame() {
    lsSet(LS_SHOWN, "1");
    if (!el.querySelector(".lv-canvas")) {
      el.removeAttribute("aria-busy");
      el.hidden = false;
      el.className = "card lv";
      el.innerHTML = `
        <div class="card-head lv-head">
          <span class="px-label" id="lv-h">${esc(title)}</span>
          <span class="lv-sub"></span>
          <span class="spacer"></span>
          <span class="lv-actions"></span>
        </div>
        <div class="lv-tools" role="toolbar" aria-label="Arrange layouts" hidden></div>
        <div class="lv-banner" hidden></div>
        <div class="lv-stage"><div class="lv-canvas"></div><div class="lv-hint" hidden></div></div>
        <div class="lv-legend" aria-live="polite"></div>`;
      el.setAttribute("aria-labelledby", "lv-h");
      view?.destroy();
      view = new LayoutView(el.querySelector(".lv-canvas"), {
        panZoom: false, showPaths: true, padding: 28, blueprint: true, onOverlay: overlay, onGesture: cancelDrag,
      });
      view.canvas.style.touchAction = "auto";
      view.setMode("live");
      const c = view.canvas;
      c.addEventListener("pointerdown", onDown);
      c.addEventListener("pointermove", onMove);
      c.addEventListener("pointerup", onUp);
      c.addEventListener("pointercancel", e => { if (drag && e.pointerId === drag.pointer) cancelDrag(); });
      c.addEventListener("pointerleave", () => { if (hover) { hover = null; view.invalidate(); } });
      // the card is rebuilt after an error / the empty invite: watch only the new stage (a detached
      // old one reporting "not intersecting" would stop streaming; old observers would leak)
      const stage = el.querySelector(".lv-stage");
      ro?.disconnect(); io.disconnect();
      ro = new ResizeObserver(() => { if (!editing) view?.fit(); });
      ro.observe(stage); io.observe(stage);
      el.removeEventListener("click", onClick); el.addEventListener("click", onClick);   // el outlives rebuilds: once
    }
    renderHead(); renderTools(); renderBanner(); renderHint();
  }
  function onClick(e) {
    const b = e.target.closest("[data-act]");
    if (b) {
      const a = b.dataset.act;
      if (a === "edit") { enterEdit(); if (b.dataset.add) setTimeout(() => openMenu(), 0); }
      else if (a === "cancel") cancel();
      else if (a === "save") save();
      else if (a === "force") save(true);
      else if (a === "theirs") { conflict = remote = false; cancel(); }
      else if (a === "dismiss") { remote = false; renderBanner(); }
      else if (a === "undo") undo();
      else if (a === "redo") redo();
      else if (a === "add") menu ? closeMenu() : openMenu();
      else if (a === "pick") addLayout(b.dataset.id);
      else if (a === "up") restack(1);
      else if (a === "down") restack(-1);
      else if (a === "bg") { const it = items.find(i => i.layoutId === sel); if (it) updateItem(sel, { showBackground: it.showBackground === false }); }
      else if (a === "remove") removeSel();
      else if (a === "zin") view.zoomBy(1.25);
      else if (a === "zout") view.zoomBy(0.8);
      else if (a === "fit") view.fit();
      return;
    }
    const t = e.target.closest("[data-take]");
    if (t) watchers.get(t.dataset.take)?.take();
  }
  function renderHead() {
    const sub = el.querySelector(".lv-sub"), act = el.querySelector(".lv-actions");
    if (!sub) return;
    const n = live().length;
    sub.textContent = editing ? (dirty() ? "Editing · unsaved changes" : "Editing") : n > 1 ? `${n} layouts` : n === 1 ? nameOf(live()[0].layoutId) : "";
    sub.classList.toggle("is-dirty", editing && dirty());
    const html = editing
      ? `<button class="btn btn-sm btn-ghost" type="button" data-act="cancel">Cancel</button>
         <button class="btn btn-sm btn-primary" type="button" data-act="save"${dirty() ? "" : " disabled"}>${icon("check")}<span>Save</span></button>`
      : `<a class="btn btn-xs btn-ghost lv-open" href="layout.html${sel ? "" : ""}" title="Open the layout editor">${icon("layout")}<span>Layouts</span></a>
         <button class="btn btn-xs btn-subtle" type="button" data-act="edit" aria-label="Edit the layout view" title="Arrange layouts">${icon("edit")}<span>Edit</span></button>`;
    if (act.dataset.mode !== (editing ? "edit" : "view")) { act.innerHTML = html; act.dataset.mode = editing ? "edit" : "view"; }
    const s = act.querySelector("[data-act=save]"); if (s) s.disabled = !dirty();
  }
  function renderTools() {
    const bar = el.querySelector(".lv-tools"); if (!bar) return;
    bar.hidden = !editing;
    if (!editing) { bar.innerHTML = ""; return; }
    const it = items.find(i => i.layoutId === sel), order = sortedItems().map(i => i.layoutId), k = order.indexOf(sel);
    const hasBg = it && !!layouts.get(it.layoutId)?.background;
    const unplaced = (list || []).filter(l => !items.some(i => i.layoutId === l.id));
    const btn = (act, ic, label, { dis = false, pressed = null, cls = "" } = {}) =>
      `<button class="btn btn-xs btn-subtle lv-tb ${cls}" type="button" data-act="${act}" title="${esc(label)}" aria-label="${esc(label)}"${dis ? " disabled" : ""}${pressed == null ? "" : ` aria-pressed="${pressed}"`}>${icon(ic)}<span class="lv-tb-label">${esc(label)}</span></button>`;
    bar.innerHTML = `
      <span class="lv-tgroup lv-add-wrap">
        <button class="btn btn-xs btn-primary lv-add" type="button" data-act="add" aria-haspopup="menu" aria-expanded="${!!menu}"${unplaced.length ? "" : " disabled"}>${icon("plus")}<span>Add layout</span></button>
      </span>
      <span class="lv-tgroup">
        <button class="icon-btn icon-btn-sm ghost" type="button" data-act="undo" aria-label="Undo" title="Undo (Ctrl+Z)"${hist?.canUndo ? "" : " disabled"}>${icon("undo")}</button>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-act="redo" aria-label="Redo" title="Redo (Ctrl+Shift+Z)"${hist?.canRedo ? "" : " disabled"}>${icon("redo")}</button>
      </span>
      <span class="lv-tgroup lv-sel"${it ? "" : " data-empty"}>
        ${it ? `<span class="lv-sel-name truncate" title="${esc(nameOf(sel))}">${esc(nameOf(sel))}</span>
          ${btn("up", "chevron-up", "Bring forward", { dis: k === order.length - 1 })}
          ${btn("down", "chevron-down", "Send backward", { dis: k <= 0 })}
          ${hasBg ? btn("bg", it.showBackground === false ? "eye-off" : "eye", "Background", { pressed: it.showBackground !== false }) : ""}
          ${btn("remove", "trash", "Remove from view", { cls: "lv-danger" })}`
        : `<span class="lv-sel-hint">Select a layout to arrange it</span>`}
      </span>
      <span class="spacer"></span>
      <span class="lv-tgroup lv-zoom">
        <button class="icon-btn icon-btn-sm ghost" type="button" data-act="zout" aria-label="Zoom out" title="Zoom out">${icon("minus")}</button>
        <button class="btn btn-xs btn-ghost" type="button" data-act="fit" title="Fit everything">Fit</button>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-act="zin" aria-label="Zoom in" title="Zoom in">${icon("plus")}</button>
      </span>`;
    if (menu) { bar.querySelector(".lv-add-wrap").append(menu); }
    renderHead();
  }
  function openMenu() {
    closeMenu();
    const wrap = el.querySelector(".lv-add-wrap"); if (!wrap) return;
    const unplaced = (list || []).filter(l => !items.some(i => i.layoutId === l.id));
    menu = document.createElement("div");
    menu.className = "menu lv-menu"; menu.setAttribute("role", "menu");
    menu.innerHTML = `<div class="menu-label px-label">Add to the view</div>` + (unplaced.length
      ? unplaced.map(l => `<button class="menu-item" role="menuitem" type="button" data-act="pick" data-id="${esc(l.id)}">${icon("layout")}<span class="truncate">${esc(l.name || "Untitled")}</span></button>`).join("")
      : `<div class="menu-item dim" style="cursor:default">Every layout is placed</div>`)
      + `<div class="menu-sep"></div><a class="menu-item" role="menuitem" href="layout.html">${icon("plus")}<span>New layout…</span></a>`;
    wrap.append(menu);
    wrap.querySelector(".lv-add")?.setAttribute("aria-expanded", "true");
    menu.querySelector(".menu-item[data-id]")?.focus();
    setTimeout(() => addEventListener("pointerdown", outside, true), 0);
  }
  function outside(e) { if (menu && !e.target.closest(".lv-add-wrap")) closeMenu(); }
  function closeMenu() {
    if (!menu) return;
    menu.remove(); menu = null;
    removeEventListener("pointerdown", outside, true);
    el.querySelector(".lv-add")?.setAttribute("aria-expanded", "false");
  }
  function showRemoteBanner() { if (!remote) { remote = true; renderBanner(); } }
  function renderBanner() {
    const b = el.querySelector(".lv-banner"); if (!b) return;
    if (editing && conflict) {
      b.hidden = false;
      b.innerHTML = `<div class="callout callout-warn" role="alert">${icon("warning")}<div><b>Not saved: this view was changed on another device while you were editing.</b>
        <div class="callout-actions"><button class="btn btn-xs" type="button" data-act="theirs">${icon("refresh")}<span>Load theirs</span></button>
        <button class="btn btn-xs btn-ghost" type="button" data-act="force">Keep mine (overwrite)</button></div></div></div>`;
    } else if (editing && remote) {
      b.hidden = false;
      b.innerHTML = `<div class="callout" role="status">${icon("info")}<div>This view was just changed on another device. Saving will ask before overwriting it.
        <div class="callout-actions"><button class="btn btn-xs" type="button" data-act="theirs">${icon("refresh")}<span>Load theirs</span></button>
        <button class="btn btn-xs btn-ghost" type="button" data-act="dismiss">Keep editing</button></div></div></div>`;
    } else { b.hidden = true; b.innerHTML = ""; }
  }
  function renderHint() {
    const hEl = el.querySelector(".lv-hint"); if (!hEl) return;
    if (!live().length) {
      hEl.hidden = false;
      hEl.className = "lv-hint lv-hint-empty";
      hEl.innerHTML = editing ? `<span>Nothing placed yet. Use <b>Add layout</b> to put layouts on the canvas.</span>`
        : `<span>No layouts in this view.</span><button class="btn btn-xs btn-primary" type="button" data-act="edit" data-add="1">${icon("plus")}<span>Add layouts</span></button>`;
    } else if (editing) {
      hEl.hidden = false;
      hEl.className = "lv-hint lv-hint-tip";
      hEl.textContent = coarse() ? "Drag to move · corners resize · ◯ rotates · two fingers pan & zoom" : "Drag to move · corners resize · ◯ rotates (Shift: 15°) · Alt: no snapping · drag empty space to pan";
    } else { hEl.hidden = true; hEl.innerHTML = ""; }
  }
  function renderLegend() {
    const box = el.querySelector(".lv-legend"); if (!box || !comp) return;
    if (external) {   // the controllers this preview lights
      const on = new Set(lit()), drawn = [...new Set(comp.runs.map(r => r.controllerId).filter(Boolean))];
      const html = drawn.map(id => { const c = ctl(id); return c ? `<span class="hl-item"><span class="mini-dot" style="background:${esc(c.color || "#6aa8ff")}"></span><b class="truncate">${esc(c.name)}</b><span class="hl-state" data-state="${on.has(id) ? "online" : "off"}">${on.has(id) ? "in this show" : "not in this show"}</span></span>` : ""; }).join("")
        || `<span class="dim small">These layouts have no lights mapped to a controller yet.</span>`;
      if (box.__html !== html) { box.__html = html; box.innerHTML = html; }
      return;
    }
    const rows = [...watchers.keys()].map(id => {
      const c = ctl(id), s = status(id), w = watchers.get(id);
      if (!c) return `<span class="hl-item"><span class="mini-dot" style="background:#5d6574"></span><span class="dim">Removed controller</span></span>`;
      const [st, label] = !s ? ["unknown", "checking…"] : !s.online ? (c.outlet && s.outlet?.state === "off" ? ["off", "powered off"] : ["offline", "offline"])
        : s.state?.on === false ? ["off", "lights off"]
        : w.mode === "live" ? ["online", "live"] : w.mode === "elsewhere" ? ["warn", "watched elsewhere"]
        : w.mode === "error" ? ["error", "no live view"] : ["booting", "connecting…"];
      return `<span class="hl-item" title="${esc(c.name)}: ${esc(label)}"><span class="mini-dot" style="background:${esc(c.color || "#6aa8ff")}"></span><b class="truncate">${esc(c.name)}</b>
        <span class="hl-state" data-state="${st}">${esc(label)}</span>${w.mode === "elsewhere" && st === "warn" ? `<button class="btn btn-xs btn-subtle" type="button" data-take="${esc(id)}">Watch here</button>` : ""}</span>`;
    });
    const unplaced = saved && !editing ? (list || []).filter(l => !items.some(i => i.layoutId === l.id)).length : 0;
    if (unplaced) rows.push(`<button class="btn btn-xs btn-ghost lv-more" type="button" data-act="edit" data-add="1">${icon("plus")}<span>${unplaced} more layout${unplaced > 1 ? "s" : ""} to place</span></button>`);
    const html = rows.join("") || `<span class="dim small">${live().length ? "These layouts have no lights mapped to a controller yet." : ""}</span>`;
    if (box.__html !== html) { box.__html = html; box.innerHTML = html; }   // refresh() runs on every status event: skip identical rewrites
  }
  function renderEmpty() {
    if (external) {
      el.hidden = false; el.className = "card lv house-invite";
      el.innerHTML = `<div class="house-invite-art" aria-hidden="true">${icon("layout", { size: 32 })}</div>
        <div class="house-invite-text"><b>See the show on your house</b><span>Draw your roofline, tree and windows in Layouts, and the preview plays on them, as on the dashboard.</span></div>
        <div class="house-invite-actions"><a class="btn btn-sm btn-primary" href="layout.html">${icon("plus")}<span>Create a layout</span></a></div>`;
      return;
    }
    lsSet(LS_SHOWN, "0");
    if (editing) exitEdit();
    if (lsGet(LS_HIDE) || !controllers().length) { el.hidden = true; el.innerHTML = ""; return; }
    el.hidden = false;
    el.className = "card lv house-invite";
    el.innerHTML = `
      <div class="house-invite-art" aria-hidden="true">${icon("layout", { size: 32 })}</div>
      <div class="house-invite-text"><b>See the whole house at once</b>
        <span>Draw your roofline, tree and windows, and watch every controller's lights live on one picture.</span></div>
      <div class="house-invite-actions">
        <a class="btn btn-sm btn-primary" href="layout.html">${icon("plus")}<span>Create a layout</span></a>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-hide aria-label="Hide this suggestion" title="Hide">${icon("x")}</button>
      </div>`;
    el.querySelector("[data-hide]").onclick = () => { lsSet(LS_HIDE, "1"); el.hidden = true; };
  }
  function renderError(e) {
    el.hidden = false;
    el.className = "card lv";
    el.innerHTML = `<div class="card-body"><div class="callout callout-bad">${icon("warning")}<div>Couldn't load the layout view: ${esc(e.message)}
      <div class="callout-actions"><button class="btn btn-xs" type="button" data-retry>${icon("refresh")}<span>Try again</span></button></div></div></div></div>`;
    el.querySelector("[data-retry]").onclick = () => reload();
  }

  const io = new IntersectionObserver(es => { visible = es.some(e => e.isIntersecting); refresh(); }, { rootMargin: "40px" });
  document.addEventListener("visibilitychange", refresh);
  const offLayouts = subscribe("layouts", () => reload());
  const offViews = subscribe("views", d => {
    if (d?.id && d.id !== VIEW_ID) return;
    if (editing && d?.updatedAt && d.updatedAt === base) return;     // our own save
    if (!editing && d?.updatedAt && d.updatedAt === saved?.updatedAt) return;
    reload();
  });

  reload();
  const apiObj = {
    refresh, reload,
    get editing() { return editing; }, get items() { return items; }, get saved() { return saved; }, get view() { return view; },
    get selected() { return sel; }, select,
    /** e2e: client coordinates of an item's handles */
    handles(id) {
      const it = items.find(i => i.layoutId === id); if (!it || !view) return null;
      const r = view.canvas.getBoundingClientRect(), hs = handles(it), c = p => [p[0] + r.left, p[1] + r.top];
      return { corners: hs.corners.map(c), center: c(hs.center), rotate: c(hs.rotate) };
    },
  };
  if (external) Object.assign(apiObj, {
    /** a controller's lights from the editor's preview */
    setFrame(id, rgb, leds) { view?.setFrame(id, rgb, leds); },
    clearFrames(id) { view?.clearFrames(id); },
    destroy() { offLayouts(); offViews(); io.disconnect(); ro?.disconnect(); document.removeEventListener("visibilitychange", refresh); setComp(null); el.innerHTML = ""; },
  });
  else window.__layoutView = apiObj;
  return apiObj;
}
