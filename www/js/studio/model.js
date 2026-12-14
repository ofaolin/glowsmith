// Glowsmith — studio page: the layer model (v3). See docs/STUDIO-V3.md.
//
// A layer covers a TARGET (sections and runs from the layouts, typed LED
// ranges, bulbs picked on the drawing; [] = every LED), stays linked to the
// layout, and has a KIND: effect (a WLED effect with colors and spacing),
// pattern (a repeat of colored cells), paint (per-LED colors) or custom (a
// flip-book effect from the studio's effects library).
//
// compileBuild() turns the build (layers in paint order) into WLED segments;
// renderLayers() draws it (still or animated) with top-most-wins compositing.
//
// Pure functions, no DOM. Classic script (shares the studio's global scope:
// every name in EXPORTS becomes a global) and also loadable in Node for tests:
// it attaches everything to globalThis.StudioModel. Defaults for count /
// lights / maxseg come from the studio's globals (COUNT, LIGHTS, MAXSEG) when
// they exist.
"use strict";
(function (G) {
  // ---- small helpers (private: the studio's core.js has its own $/hex/rgb/clamp) ----
  const clampN = (v, a, b) => Math.max(a, Math.min(b, v));
  const int = (v, d = 0) => (Number.isFinite(+v) && v !== null && v !== "" ? Math.round(+v) : d);
  function hexToRgb(h) {
    const m = /^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(String(h ?? "").trim());
    if (!m) return [0, 0, 0];
    const v = parseInt(m[1], 16);
    return [v >> 16, (v >> 8) & 255, v & 255];
  }
  const toRgb = c => (Array.isArray(c) ? [clampN(int(c[0]), 0, 255), clampN(int(c[1]), 0, 255), clampN(int(c[2]), 0, 255)] : typeof c === "string" ? hexToRgb(c) : [0, 0, 0]);
  const hex6 = c => c.map(v => clampN(v | 0, 0, 255).toString(16).padStart(2, "0")).join("");
  const normHex = h => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h ?? "").trim()); return m ? m[1].toLowerCase() : null; };

  // studio globals, when running in the page (bare names resolve through the shared global scope)
  const gCount = () => (typeof COUNT !== "undefined" ? COUNT : 0);
  const gLights = () => (typeof LIGHTS !== "undefined" ? LIGHTS : null);
  const gMaxseg = () => (typeof MAXSEG !== "undefined" ? MAXSEG : 32);
  const gFn = name => (typeof G[name] === "function" ? G[name] : null);
  const gPal = () => (typeof PAL !== "undefined" && Array.isArray(PAL) ? PAL : null);

  let uidN = 0;
  function uid(prefix = "ly_") {
    return prefix + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 5) + (uidN++ % 36).toString(36);
  }

  // ---- LED ranges: [[start, stop), ...] ----
  function mergeRanges(rs) {
    const a = (rs || []).filter(r => Array.isArray(r) && r[1] > r[0]).map(r => [int(r[0]), int(r[1])]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const out = [];
    for (const r of a) { const l = out[out.length - 1]; if (l && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]); else out.push(r); }
    return out;
  }
  function clipRanges(rs, count) {
    if (!(count > 0)) return rs.map(r => [Math.max(0, r[0]), r[1]]).filter(r => r[1] > r[0]);
    return rs.map(r => [Math.max(0, r[0]), Math.min(count, r[1])]).filter(r => r[1] > r[0]);
  }
  const rangesCount = rs => rs.reduce((n, [a, b]) => n + Math.max(0, b - a), 0);
  function ledsToRanges(leds) {
    const s = [...new Set((leds || []).map(v => int(v, -1)).filter(v => v >= 0))].sort((a, b) => a - b), out = [];
    for (const p of s) { const l = out[out.length - 1]; if (l && p === l[1]) l[1]++; else out.push([p, p + 1]); }
    return out;
  }
  function subtractRanges(rs, minus) {
    const m = mergeRanges(minus); let out = mergeRanges(rs);
    for (const [c, d] of m) out = out.flatMap(([a, b]) => (d <= a || c >= b ? [[a, b]] : [[a, c], [d, b]].filter(r => r[1] > r[0])));
    return out;
  }
  const rangesEqual = (x, y) => x.length === y.length && x.every((r, i) => r[0] === y[i][0] && r[1] === y[i][1]);
  const ledsText = rs => rs.map(([a, b]) => (b - a === 1 ? `${a}` : `${a}–${b - 1}`)).join(", ");

  // ---- the layer ----
  const KINDS = ["effect", "pattern", "paint", "custom"];
  function normPart(p) {
    if (!p || typeof p !== "object") return null;
    if ((p.k === "sec" || p.k === "run") && typeof p.layout === "string" && typeof p.id === "string") return { k: p.k, layout: p.layout, id: p.id };
    if (p.k === "leds") return { k: "leds", ranges: mergeRanges(p.ranges) };
    return null;
  }
  function normPattern(p) {
    if (!p || !Array.isArray(p.colors) || !Array.isArray(p.cells)) return null;
    const colors = p.colors.map(c => "#" + (normHex(c) || "000000")).slice(0, 64);
    const cells = p.cells.slice(0, 256).map(c => { c = int(c, -1); return c >= 0 && c < colors.length ? c : -1; });
    return cells.length ? { cells, colors } : null;
  }
  // the color set a layer's look was built from (name + its colors): effects refill their color slots from it
  function normCset(c) {
    if (!c || !Array.isArray(c.colors)) return null;
    const colors = c.colors.map(normHex).filter(Boolean).map(h => "#" + h).slice(0, 16);
    if (!colors.length) return null;
    const out = { name: typeof c.name === "string" ? c.name.slice(0, 80) : "", colors };
    // at: where in the set this layer's colors start (several layers sharing one set each show the next colors)
    const at = int(c.at, 0); if (at > 0 && at < colors.length) out.at = at;
    return out;
  }
  function normPaint(p) {
    if (!p || typeof p !== "object") return null;
    const out = {};
    for (const [k, v] of Object.entries(p)) { const i = int(k, -1), h = normHex(v); if (i >= 0 && h) out[i] = h; }
    return out;
  }
  /**
   * A layer in v3 form. Accepts v3 layers, v2 layers / WLED segments
   * ({start, stop, …} → a "leds" target, or [] when it covers the whole strip)
   * and partial objects (missing fields get defaults).
   */
  function normLayer(s = {}, { count = gCount() } = {}) {
    s = s || {};
    const col = (Array.isArray(s.col) ? s.col : []).slice(0, 3).map(toRgb);
    while (col.length < 3) col.push([0, 0, 0]);
    let target;
    if (Array.isArray(s.target)) target = s.target.map(normPart).filter(Boolean);
    else if (s.start != null || s.stop != null) {
      const a = Math.max(0, int(s.start, 0)), b = s.stop == null ? count : int(s.stop, count);
      target = count > 0 && a <= 0 && b >= count ? [] : [{ k: "leds", ranges: b > a ? [[a, b]] : [] }];
    } else target = [];
    const kind = KINDS.includes(s.kind) ? s.kind : "effect";
    const n = (v, d) => (v === undefined || v === null || !Number.isFinite(+v) ? d : +v);
    return {
      id: typeof s.id === "string" && s.id ? s.id : uid(),
      n: typeof s.n === "string" ? s.n : "",
      on: s.on !== false,
      target, kind,
      fx: int(s.fx, 0), sx: n(s.sx, 128), ix: n(s.ix, 128), c1: n(s.c1, 128), c2: n(s.c2, 128), c3: n(s.c3, 16), pal: int(s.pal, 0),
      col, rev: !!s.rev, mi: !!s.mi, o1: !!s.o1, o2: !!s.o2, o3: !!s.o3, bri: clampN(n(s.bri, 255), 0, 255),
      grp: Math.max(1, int(s.grp, 1) || 1), spc: Math.max(0, int(s.spc, 0)), of: Math.max(0, int(s.of, 0)),
      pattern: normPattern(s.pattern), paint: normPaint(s.paint),
      custom: s.custom && typeof s.custom.effectId === "string" ? { ...s.custom, effectId: s.custom.effectId } : null,
      cset: normCset(s.cset),
    };
  }
  /**
   * A color set → an effect's color slots: the set's colors in order, one per slot the
   * effect uses (n = 1..3); slots it doesn't use, or the set can't fill, stay as they were
   * (n slots) / black. → [[r,g,b] ×3]
   */
  function csetSlots(colors, n, prev = [], at = 0) {
    const cs = (colors || []).map(normHex).filter(Boolean);
    const out = [0, 1, 2].map(i => (Array.isArray(prev[i]) ? prev[i].slice(0, 3) : [0, 0, 0]));
    if (!cs.length) return out;
    at = Math.max(0, at | 0);
    for (let i = 0; i < Math.min(3, Math.max(1, n | 0)); i++) out[i] = i < cs.length ? hexToRgb(cs[(at + i) % cs.length]) : [0, 0, 0];
    return out;
  }
  /** The look (effect + its settings), e.g. to copy between layers. */
  const lookOf = s => ({ fx: s.fx, sx: s.sx, ix: s.ix, c1: s.c1, c2: s.c2, c3: s.c3, pal: s.pal, o1: s.o1, o2: s.o2, o3: s.o3, rev: s.rev, mi: s.mi });

  // ---- targets ----
  const findLayout = (lights, id) => lights?.layouts?.find(l => l.id === id) || null;
  const findSection = (lights, layoutId, id) => findLayout(lights, layoutId)?.sections?.find(s => s.id === id) || null;
  const findRun = (lights, layoutId, id) => findLayout(lights, layoutId)?.runs?.find(r => r.id === id) || null;
  function partRanges(part, lights = gLights()) {
    if (!part) return [];
    if (part.k === "leds") return mergeRanges(part.ranges);
    if (part.k === "sec") { const s = findSection(lights, part.layout, part.id); return s ? mergeRanges(s.ranges) : []; }
    if (part.k === "run") { const r = findRun(lights, part.layout, part.id); return r && r.count > 0 ? [[r.start, r.start + r.count]] : []; }
    return [];
  }
  /** true when a linked section / run no longer exists (false while the layouts haven't loaded) */
  function partMissing(part, lights = gLights()) {
    if (!part || part.k === "leds" || !lights) return false;
    return part.k === "sec" ? !findSection(lights, part.layout, part.id) : !findRun(lights, part.layout, part.id);
  }
  /** The LEDs a layer covers: merged, sorted, clipped to the strip. [] target = every LED. */
  function resolveTarget(layer, lights = gLights(), count = gCount()) {
    const t = layer?.target || [];
    if (!t.length) return count > 0 ? [[0, count]] : [];
    return clipRanges(mergeRanges(t.flatMap(p => partRanges(p, lights))), count);
  }
  function targetLabel(part, lights = gLights()) {
    if (!part) return "";
    if (part.k === "leds") {
      const rs = mergeRanges(part.ranges), n = rangesCount(rs);
      if (!rs.length) return "No LEDs";
      if (rs.length > 3) return `${n} LEDs`;
      return (n === 1 ? "LED " : "LEDs ") + ledsText(rs);
    }
    if (part.k === "sec") { const s = findSection(lights, part.layout, part.id); return s ? s.name || "Section" : lights ? "Missing section" : "Section…"; }
    if (part.k === "run") { const r = findRun(lights, part.layout, part.id); return r ? r.name || "Run" : lights ? "Missing run" : "Run…"; }
    return "";
  }
  /** "Left gable + Garage + LEDs 120–140", or "All lights" */
  function targetSummary(layer, lights = gLights()) {
    const t = layer?.target || [];
    return t.length ? t.map(p => targetLabel(p, lights)).join(" + ") : "All lights";
  }
  /** The name shown for a layer: its own name, else its single linked section/run, else "Layer N" (i = index in the build). */
  function layerName(layer, i = 0, lights = gLights()) {
    if (!layer) return "";
    if (layer.n) return layer.n;
    const t = layer.target || [];
    // named after the sections / runs it covers: "Left gable", "Left gable + Right gable", "Garage + 1 more"
    const named = lights ? t.filter(p => p.k !== "leds" && !partMissing(p, lights)).map(p => targetLabel(p, lights)) : [];
    const uniq = [...new Set(named)];
    if (uniq.length) {
      const rest = t.length - named.length + (named.length - uniq.length);
      const head = uniq.length <= 2 ? uniq.join(" + ") : uniq[0];
      const more = (uniq.length > 2 ? uniq.length - 1 : 0) + rest;
      return more ? `${head} + ${more} more` : head;
    }
    if (layer.kind === "paint") return "Paint";
    return "Layer " + (i + 1);
  }

  // ---- compiling to WLED segments ----
  /** v1's pattern runs: each run of same-colored cells in one repeat. */
  function patternRuns(cells) {
    const out = []; let i = 0;
    while (i < cells.length) { let j = i; while (j + 1 < cells.length && cells[j + 1] === cells[i]) j++; if (cells[i] >= 0) out.push({ c: cells[i], pos: i, w: j - i + 1 }); i = j + 1; }
    return out;
  }
  function segCovers(s, p) {
    if (p < s.start || p >= s.stop) return false;
    const grp = s.grp || 1, per = grp + (s.spc || 0);
    if (per <= grp && !s.of) return true;
    const len = s.stop - s.start, v = (((p - s.start - (s.of || 0)) % len) + len) % len;
    return v % per < grp;
  }
  function lookSeg(layer) {
    return {
      on: true, bri: layer.bri, col: layer.col.map(c => c.slice(0, 3)), fx: layer.fx, sx: layer.sx, ix: layer.ix,
      c1: layer.c1, c2: layer.c2, c3: layer.c3, pal: layer.pal, rev: layer.rev, mi: layer.mi, o1: layer.o1, o2: layer.o2, o3: layer.o3,
      n: (layer.n || "").slice(0, 32),
    };
  }
  /** WLED's per-LED "i" list for colors relative to the segment start: [idx, "RRGGBB"] or [from, to, "RRGGBB"]. */
  function encodePaintI(cols) {
    const out = [];
    for (let i = 0; i < cols.length; ) {
      let j = i; while (j + 1 < cols.length && cols[j + 1] === cols[i]) j++;
      const h = cols[i].toUpperCase();
      if (j === i) out.push(i, h); else out.push(i, j + 1, h);
      i = j + 1;
    }
    return out;
  }
  /**
   * The build as WLED segments, in paint order (WLED: later segments paint over earlier ones).
   * → { segs, owners, total, over, maxseg, problems, ranges }
   *   segs[i]: a WLED segment plus internal fields (_layer, _kind, _px for paint; strip them with wledSeg)
   *   owners[i]: the layer id of segs[i]; ranges: { [layerId]: resolved ranges }
   *   problems: [{ layerId, msg }] (missing links, nothing to light, an empty pattern…)
   * Hidden layers (on: false) make no segments.
   */
  function compileBuild(L, { count = gCount(), maxseg = gMaxseg(), lights = gLights(), customFrameSegs = gFn("customFrameSegs") } = {}) {
    const segs = [], owners = [], problems = [], ranges = {};
    const covered = count > 0 ? new Uint8Array(count) : null;
    for (const layer of L || []) {
      if (!layer) continue;
      for (const p of layer.target || []) if (partMissing(p, lights)) problems.push({ layerId: layer.id, msg: `${targetLabel(p, lights)}: it was removed from the layout` });
      if (layer.on === false) continue;
      const rs = resolveTarget(layer, lights, count);
      ranges[layer.id] = rs;
      if (!rs.length) { problems.push({ layerId: layer.id, msg: "covers no lights" }); continue; }
      let out = [];
      const look = lookSeg(layer);
      if (layer.kind === "pattern") {
        const pat = layer.pattern, runs = pat ? patternRuns(pat.cells) : [];
        if (!runs.length) problems.push({ layerId: layer.id, msg: "the pattern has no colors" });
        const unit = pat ? pat.cells.length : 1;
        // each color is its own segment: only that color (the layer's other color slots belong to
        // its Effect tab), and a "your colors" palette becomes a palette of just that color
        const pals = gPal(), one = pals ? pals.indexOf("* Color 1") : -1;
        const pal = one > 0 && /^\* Colo/.test(pals[look.pal] || "") ? one : look.pal;
        for (const [a, b] of rs) for (const r of runs) {
          const start = a + r.pos; if (start >= b) continue;
          out.push({ start, stop: b, grp: r.w, spc: unit - r.w, of: 0, ...look, pal, col: [hexToRgb(pat.colors[r.c]), [0, 0, 0], [0, 0, 0]] });
        }
      } else if (layer.kind === "paint") {
        const pm = layer.paint || {}, painted = [];
        for (const [a, b] of rs) for (let p = a; p < b; p++) if (pm[p]) painted.push(p);
        if (!painted.length) problems.push({ layerId: layer.id, msg: "nothing painted yet" });
        // groups of painted LEDs; neighbours merge when nothing below shows through the gap
        const groups = [];
        for (const p of painted) {
          const g = groups[groups.length - 1];
          if (g && p === g.b) { g.b = p + 1; continue; }
          if (g) {
            let free = true;
            for (let q = g.b; q < p; q++) if (covered && covered[q]) { free = false; break; }
            if (free) { g.b = p + 1; continue; }
          }
          groups.push({ a: p, b: p + 1 });
        }
        for (const g of groups) {
          const hexes = [], px = [];
          for (let p = g.a; p < g.b; p++) { const h = pm[p] || "000000"; hexes.push(h); px.push(pm[p] ? hexToRgb(h) : [0, 0, 0]); }
          out.push({ start: g.a, stop: g.b, grp: 1, spc: 0, of: 0, ...look, fx: 0, col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], i: encodePaintI(hexes), _px: px });
        }
      } else if (layer.kind === "custom") {
        let fs = null;
        if (customFrameSegs) { try { fs = customFrameSegs(layer, rs, 0); } catch (e) { fs = null; } }
        if (Array.isArray(fs) && fs.length) out = fs.map(s => ({ grp: 1, spc: 0, of: 0, ...look, ...s }));
        else out = rs.map(([a, b]) => ({ start: a, stop: b, grp: 1, spc: 0, of: 0, ...look, fx: 0 }));
      } else {
        out = rs.map(([a, b]) => ({ start: a, stop: b, grp: layer.grp, spc: layer.spc, of: layer.of || 0, ...look }));
      }
      for (const s of out) {
        if (!(s.stop > s.start)) continue;
        s._layer = layer.id; s._kind = layer.kind;
        segs.push(s); owners.push(layer.id);
        if (covered) for (let p = Math.max(0, s.start); p < Math.min(count, s.stop); p++) if (segCovers(s, p)) covered[p] = 1;
      }
    }
    return { segs, owners, total: segs.length, over: segs.length > maxseg, maxseg, problems, ranges, count };
  }
  /** A compiled segment as WLED gets it: internal fields removed; frz cleared unless it carries per-LED colors. */
  function wledSeg(s) {
    const o = {};
    for (const k of Object.keys(s)) if (k[0] !== "_") o[k] = s[k];
    if (!o.i) o.frz = false;
    return o;
  }

  // ---- drawing ----
  /** owner[p] = index into comp.segs of the top-most segment lighting LED p (or -1). Cached on comp. */
  function ownerIndex(comp, count = comp.count) {
    if (comp._own && comp._own.length === count) return comp._own;
    const own = new Int32Array(Math.max(0, count)).fill(-1);
    comp.segs.forEach((s, i) => { if (s.on === false) return; for (let p = Math.max(0, s.start); p < Math.min(count, s.stop); p++) if (segCovers(s, p)) own[p] = i; });
    return (comp._own = own);
  }
  function posInRanges(rs, p) { let n = 0; for (const [a, b] of rs) { if (p >= a && p < b) return n + p - a; n += b - a; } return -1; }
  const scale = (c, bri) => (bri >= 255 || !c ? c : [Math.round(c[0] * bri / 255), Math.round(c[1] * bri / 255), Math.round(c[2] * bri / 255)]);
  /**
   * The build's colors: [[r,g,b] | null] per LED (raw, before gamma).
   * t = null: still colors; a number (seconds): animated (sim = WledSim-like { render(layers, count, t) }).
   */
  function renderLayers(L, { count = gCount(), t = null, lights = gLights(), sim = G.WledSim || null, customColorAt = gFn("customColorAt"), compiled = null } = {}) {
    const comp = compiled || compileBuild(L, { count, lights });
    const out = new Array(Math.max(0, count)).fill(null);
    if (!count) return out;
    const own = ownerIndex(comp, count), byId = new Map((L || []).map(l => [l.id, l]));
    let fr = null;
    if (t !== null && sim && comp.segs.some(s => s._kind === "effect" || s._kind === "pattern")) {
      comp._simSegs ||= comp.segs.map(s => (s._kind === "effect" || s._kind === "pattern" ? s : { ...s, on: false }));
      try { fr = sim.render(comp._simSegs, count, t); } catch { fr = null; }
    }
    for (let p = 0; p < count; p++) {
      const o = own[p]; if (o < 0) continue;
      const s = comp.segs[o];
      if (s._kind === "paint") out[p] = scale(s._px[p - s.start], s.bri);
      else if (s._kind === "custom") {
        const layer = byId.get(s._layer);
        if (customColorAt && layer) { try { out[p] = customColorAt(layer, posInRanges(comp.ranges[layer.id] || [], p), t ?? 0) || null; } catch { out[p] = null; } }
        else out[p] = scale(s.col[0], s.bri);
      } else out[p] = fr ? fr[p] : scale(s.col[0], s.bri);
    }
    return out;
  }
  /** The id of the top-most visible layer lighting LED p, or null. */
  function ownerAtIn(comp, p) { const own = ownerIndex(comp); return p >= 0 && p < own.length && own[p] >= 0 ? comp.owners[own[p]] : null; }

  // ---- import (Copy lights, old scenes) ----
  const LOOK_KEYS = ["fx", "sx", "ix", "c1", "c2", "c3", "pal", "rev", "mi", "o1", "o2", "o3", "bri", "grp", "spc", "of", "on", "n"];
  const sameLook = (a, b) => LOOK_KEYS.every(k => a[k] === b[k]) && JSON.stringify(a.col) === JSON.stringify(b.col);
  /** The best target for these ranges: a section or run whose LEDs are exactly these, else LED ranges ([] = the whole strip). */
  function linkTarget(rs, lights = gLights(), count = gCount()) {
    rs = mergeRanges(rs);
    if (count > 0 && rs.length === 1 && rs[0][0] <= 0 && rs[0][1] >= count) return [];
    for (const l of lights?.layouts || []) for (const s of l.sections || []) if (rangesEqual(clipRanges(mergeRanges(s.ranges), count), rs)) return [{ k: "sec", layout: l.id, id: s.id }];
    for (const l of lights?.layouts || []) for (const r of l.runs || []) if (r.count > 0 && rangesEqual(clipRanges([[r.start, r.start + r.count]], count), rs)) return [{ k: "run", layout: l.id, id: r.id }];
    return rs.length ? [{ k: "leds", ranges: rs }] : [];
  }
  /** WLED segments → layers. Links a segment to the section/run with exactly its LEDs; segments with the same look covering exactly a multi-range section become one layer. */
  function layersFromSegs(segs, { lights = gLights(), count = gCount() } = {}) {
    const list = (segs || []).filter(s => s && (s.stop ?? count) > (s.start ?? 0));
    let out = list.map(s => {
      const a = Math.max(0, s.start ?? 0), b = s.stop ?? count;
      const ly = normLayer({ ...s, id: undefined, target: undefined, kind: "effect", start: a, stop: b, n: typeof s.n === "string" ? s.n : "" }, { count });
      ly.target = linkTarget([[a, b]], lights, count);
      ly._r = [a, b];
      return ly;
    });
    // multi-range sections: one layer
    for (const l of lights?.layouts || []) for (const sec of l.sections || []) {
      const want = clipRanges(mergeRanges(sec.ranges), count); if (want.length < 2) continue;
      const idx = want.map(r => out.findIndex(x => x._r && x.target.length === 1 && x.target[0].k === "leds" && x._r[0] === r[0] && x._r[1] === r[1]));
      if (idx.some(i => i < 0) || new Set(idx).size !== idx.length) continue;
      const first = out[idx[0]]; if (!idx.every(i => sameLook(out[i], first))) continue;
      first.target = [{ k: "sec", layout: l.id, id: sec.id }];
      const drop = new Set(idx.slice(1).map(i => out[i]));
      out = out.filter(x => !drop.has(x));
    }
    out.forEach(x => delete x._r);
    return out;
  }

  const API = {
    uid, mergeRanges, clipRanges, rangesCount, ledsToRanges, subtractRanges, rangesEqual, ledsText, hexToRgb, hex6,
    normLayer, normPart, normCset, csetSlots, lookOf, findSection, findRun, findLayout, partRanges, partMissing, resolveTarget, targetLabel, targetSummary, layerName,
    patternRuns, segCovers, encodePaintI, compileBuild, wledSeg, ownerIndex, ownerAtIn, posInRanges, renderLayers, linkTarget, layersFromSegs,
  };
  G.StudioModel = API;
  // globals for the classic studio scripts (names chosen not to clash with theirs)
  const EXPORTS = {
    layerUid: uid, mergeLedRanges: mergeRanges, subtractLedRanges: subtractRanges, ledsToRanges, ledRangesText: ledsText, rangesCount,
    normLayer, csetSlots, lookOf, partRanges, partMissing, resolveTarget, targetLabel, targetSummary, layerName, patternRuns, encodePaintI,
    compileBuild, wledSeg, renderLayerColors: renderLayers, linkTarget, layersFromSegs, findSection, findRun, findLayout,
  };
  for (const [k, v] of Object.entries(EXPORTS)) G[k] = v;
})(globalThis);
