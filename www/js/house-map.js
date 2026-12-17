// Where each of a show's LEDs is in the house, for the effects that travel across it (music-fx.js: axis
// "x", "y", "radial"): from your layouts, placed as in the dashboard's Layout view (the view "main", or side
// by side), 0-1 across the show's lights (x left → right, y top → bottom). LEDs a layout doesn't show are
// placed between their neighbours; a controller in no layout gets its own slice, in the show's order.
// Pure: the server's player and the editor's preview compute the same positions.
//
//   const pos = housePositions({ layouts: [layout], items: view?.items, outputs: [{ controllerId, leds }] });
//   pos.get(controllerId) → Float32Array(leds * 2)
//   pos.aspect → the house's width / height (x and y are each 0-1, so shapes need it: show-props.js propInfo)
import { normalizeLayout, computeGeometry } from "./layout/model.js";
import { composeView, defaultItems } from "./layout/compose.js";

export function housePositions({ layouts = [], items = null, outputs = [] }) {
  const want = new Map(outputs.map(o => [o.controllerId, o.leds]));
  const byId = new Map();
  for (const l of layouts) { try { const n = normalizeLayout(l); if ((n.runs || []).some(r => want.has(r.controllerId))) byId.set(n.id, n); } catch {} }
  const sum = new Map();   // controllerId → { x, y, n } per LED
  for (const [id, leds] of want) sum.set(id, { x: new Float64Array(leds), y: new Float64Array(leds), n: new Uint16Array(leds) });
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  if (byId.size) {
    let its = (items || []).filter(it => byId.has(it.layoutId));
    if (!its.length) its = defaultItems([...byId.values()]);
    const g = computeGeometry(composeView(its, byId));
    for (let i = 0; i < g.n; i++) {
      const s = sum.get(g.controllers[g.ctrl[i]]), led = g.led[i];
      if (!s || led >= s.n.length) continue;
      s.x[led] += g.x[i]; s.y[led] += g.y[i]; s.n[led]++;
      if (g.x[i] < minX) minX = g.x[i]; if (g.x[i] > maxX) maxX = g.x[i];
      if (g.y[i] < minY) minY = g.y[i]; if (g.y[i] > maxY) maxY = g.y[i];
    }
  }
  const w = Math.max(1e-6, maxX - minX), h = Math.max(1e-6, maxY - minY), out = new Map();
  out.aspect = Number.isFinite(maxX) ? Math.min(100, Math.max(0.01, w / h)) : 1;
  const ids = [...want.keys()];
  ids.forEach((id, slot) => {
    const leds = want.get(id), s = sum.get(id), p = new Float32Array(leds * 2);
    const placed = [];
    for (let i = 0; i < leds; i++) if (s.n[i]) { p[i * 2] = (s.x[i] / s.n[i] - minX) / w; p[i * 2 + 1] = (s.y[i] / s.n[i] - minY) / h; placed.push(i); }
    if (!placed.length) {   // in no layout: its own slice of the house, left to right in the show's order
      for (let i = 0; i < leds; i++) { p[i * 2] = (slot + (leds > 1 ? i / (leds - 1) : 0.5) * 0.9 + 0.05) / ids.length; p[i * 2 + 1] = 0.5; }
    } else if (placed.length < leds) {   // between the placed neighbours
      let k = 0;
      for (let i = 0; i < leds; i++) {
        if (s.n[i]) continue;
        while (k < placed.length - 1 && placed[k + 1] < i) k++;
        const lo = placed[k], hi = placed[Math.min(placed.length - 1, k + 1)];
        const f = hi === lo ? 0 : Math.min(1, Math.max(0, (i - lo) / (hi - lo)));
        p[i * 2] = p[lo * 2] + (p[hi * 2] - p[lo * 2]) * f; p[i * 2 + 1] = p[lo * 2 + 1] + (p[hi * 2 + 1] - p[lo * 2 + 1]) * f;
      }
    }
    out.set(id, p);
  });
  return out;
}
