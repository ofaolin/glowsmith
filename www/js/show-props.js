// Props for timeline shows: the things a controller's lights are on (a roofline, an awning, a tree), taken
// from your layouts: every run and every named section on the show's controllers is a prop, a lane cues can
// go on. A show keeps a snapshot (tl.props), so it keeps playing as made when the layouts change later.
// Pure: the server's validation and player, the editor and the auto-builder use it.
// See docs/ARCHITECTURE.md "Timeline shows" → "Props".
//
//   showProps({ layouts, outputs: [{ controllerId, leds }] })
//     → [{ id, name, controllerId, ranges: [[start, endExclusive], …], kind: "run" | "section", parent, layoutId }]
//   propInfo(props, positions)  (positions: housePositions(…), a Map controllerId → Float32Array)
//     → [{ id, leds, cx, cy, w, h, shape: "wide" | "tall" | "line" | "block" }]   (same order as props)
import { mergeRanges } from "./layout/model.js";

export const PROP_LIMIT = 200;               // props per show
export const PROP_MAX_LED = 20000;           // ranges sit within 0..20000
export const PROP_ID_RE = /^p_[a-z0-9]{1,24}$/;
export const isPropId = id => typeof id === "string" && PROP_ID_RE.test(id);

const fnv = (s, h = 2166136261) => { for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
/** a prop's id: the same for the same run / section of the same layout, every time */
export const propId = (layoutId, itemId) => { const k = `${layoutId}:${itemId}`; return "p_" + fnv(k).toString(36) + fnv(k, 0x9e3779b9).toString(36); };

const int = v => (Number.isFinite(+v) ? Math.round(+v) : NaN);
const nameOf = (v, def) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 60) : def);
// a list of [a, b) ranges, cut to the controller's LEDs, sorted and merged
function clip(ranges, leds) {
  const out = [];
  for (const r of Array.isArray(ranges) ? ranges : []) {
    if (!Array.isArray(r)) continue;
    let a = int(r[0]), b = int(r[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (b < a) [a, b] = [b, a];
    a = Math.max(0, a); b = Math.min(leds, PROP_MAX_LED, b);
    if (b > a) out.push([a, b]);
  }
  return mergeRanges(out);
}
const inside = (inner, outer) => inner.every(([a, b]) => outer.some(([c, d]) => a >= c && b <= d));
const count = ranges => ranges.reduce((n, [a, b]) => n + b - a, 0);

/** the props of the layouts' runs and named sections on the show's controllers */
export function showProps({ layouts = [], outputs = [] } = {}) {
  const leds = new Map(), slot = new Map();
  outputs.forEach((o, i) => { if (o && typeof o.controllerId === "string" && !leds.has(o.controllerId)) { leds.set(o.controllerId, Math.max(0, o.leds | 0)); slot.set(o.controllerId, i); } });
  const runs = [], secs = [], seenLayout = new Set(), same = new Set();
  const add = (list, p) => {
    if (!p.ranges.length) return;
    const k = `${p.controllerId}|${p.kind}|${p.name}|${JSON.stringify(p.ranges)}`;   // the same prop drawn in two layouts: once
    if (same.has(k)) return;
    same.add(k); list.push(p);
  };
  for (const l of Array.isArray(layouts) ? layouts : []) {
    if (!l || typeof l.id !== "string" || seenLayout.has(l.id)) continue;
    seenLayout.add(l.id);
    for (const r of Array.isArray(l.runs) ? l.runs : []) {
      if (!r || !leds.has(r.controllerId)) continue;
      const start = int(r.start) || 0, n = int(r.count) || 0;
      add(runs, { id: propId(l.id, r.id), name: nameOf(r.name, "Run"), controllerId: r.controllerId, ranges: clip([[start, start + n]], leds.get(r.controllerId)), kind: "run", parent: null, layoutId: l.id });
    }
    for (const s of Array.isArray(l.sections) ? l.sections : []) {
      if (!s || !leds.has(s.controllerId)) continue;
      add(secs, { id: propId(l.id, s.id), name: nameOf(s.name, "Section"), controllerId: s.controllerId, ranges: clip(s.ranges, leds.get(s.controllerId)), kind: "section", parent: null, layoutId: l.id });
    }
  }
  // a section's parent: the run that holds all of it (its own layout's first, then the smallest)
  const kids = new Map();
  for (const s of secs) {
    let best = null;
    for (const r of runs) {
      if (r.controllerId !== s.controllerId || !inside(s.ranges, r.ranges)) continue;
      const better = !best || (r.layoutId === s.layoutId) > (best.layoutId === s.layoutId)
        || ((r.layoutId === s.layoutId) === (best.layoutId === s.layoutId) && count(r.ranges) < count(best.ranges));
      if (better) best = r;
    }
    if (best) { s.parent = best.id; (kids.get(best.id) || kids.set(best.id, []).get(best.id)).push(s); }
  }
  // by controller (the show's order), then by first LED; a run's sections right after it
  const key = p => [slot.get(p.controllerId), p.ranges[0][0], p.kind === "run" ? 0 : 1, -count(p.ranges)];
  const cmp = (a, b) => { const x = key(a), y = key(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
  const top = [...runs, ...secs.filter(s => !s.parent)].sort(cmp), out = [];
  for (const p of top) {
    out.push(p);
    if (p.kind === "run") out.push(...(kids.get(p.id) || []).sort(cmp));
  }
  return out.slice(0, PROP_LIMIT);
}

/** a prop's LED indexes on its controller, in order across its ranges */
export function propLeds(p) {
  const out = new Uint32Array(count(p.ranges));
  let j = 0;
  for (const [a, b] of p.ranges) for (let i = a; i < b; i++) out[j++] = i;
  return out;
}

/**
 * Where each prop is in the house and its rough shape, for choosing props: its centre (cx, cy: the middle of its
 * extent, 0-1, x left → right, y top → bottom), its extent (w, h, 0-1 of the house's width / height), its LED
 * count. shape (judged at the house's real proportions, positions.aspect = width / height): "wide" (w ≥ 2× h:
 * rooflines, awnings), "tall" (h ≥ 2× w: columns, trees), "line" (a thin diagonal: a gable edge), "block"
 * (as wide as tall: a wreath, a matrix, a bush, or a single spot).
 */
export function propInfo(props, positions) {
  const aspect = Number.isFinite(positions?.aspect) && positions.aspect > 0 ? positions.aspect : 1;
  return (props || []).map(p => {
    const pos = positions?.get?.(p.controllerId) || null, idx = propLeds(p);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, n = 0;
    for (const led of idx) {
      if (!pos || led * 2 + 1 >= pos.length) continue;
      const x = pos[led * 2], y = pos[led * 2 + 1];
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      const X = x * aspect;   // true proportions for the shape
      sx += X; sy += y; sxx += X * X; syy += y * y; sxy += X * y; n++;
    }
    if (!n) return { id: p.id, leds: idx.length, cx: 0.5, cy: 0.5, w: 0, h: 0, shape: "block" };
    const w = maxX - minX, h = maxY - minY, W = w * aspect;
    let shape;
    if (Math.max(W, h) < 0.02) shape = "block";
    else if (W >= 2 * h) shape = "wide";
    else if (h >= 2 * W) shape = "tall";
    else {   // as wide as tall: a thin diagonal line, or something that fills an area
      const mx = sx / n, my = sy / n, a = sxx / n - mx * mx, c = syy / n - my * my, b = sxy / n - mx * my;
      const tr = (a + c) / 2, d = Math.sqrt(Math.max(0, tr * tr - (a * c - b * b)));
      shape = Math.sqrt(Math.max(0, tr - d)) < 0.2 * Math.sqrt(tr + d) ? "line" : "block";
    }
    return { id: p.id, leds: idx.length, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, w, h, shape };
  });
}
