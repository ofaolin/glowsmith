// wledsim-wasm.js — drop-in replacement for v1's window.WledSim (effects.js),
// backed by WLED's real effect engine (wled-engine.wasm).
//
// Same surface as v1: setEffects(names), setPalettes(palx), setColorMode(fn),
// supported(fx), paletteCss(layer), render(layers, count, t) → [[r,g,b]|null, ...]
// (colors before gamma, null where no layer covers the LED).
//
// Effects are matched by NAME: `fx` ids in layers are the controller's ids
// (its /json/eff list, given to setEffects), which may differ from the engine's
// WLED version. Layers whose effect or palette the engine doesn't have are
// drawn by the v1 look-alike (effects.js) instead.
//
// Use from a classic page (v1 index.html / studio.html): load effects.js
// first, then this file as a module. It replaces window.WledSim right away
// (forwarding to effects.js until the wasm is ready, ~50 ms), and keeps
// using effects.js if the wasm can't load:
//
//   <script src="effects.js"></script>
//   <script type="module" src="engine/wledsim-wasm.js"></script>
//
// Or from a module:  import { createWledSim } from "./engine/wledsim-wasm.js";
//                    const sim = createWledSim({ fallback: window.WledSim });
import { createEngine } from "./wled-engine.js";

export function createWledSim({ fallback = null, engine = null, engineOptions = {} } = {}) {
  let names = [], palx = null, colorModeFn = null;
  let eng = null, engIds = new Map(), failed = false;
  let lastJson = "", lastCount = 0, lastSegs = 0;

  const ready = (engine ? Promise.resolve(engine) : createEngine({ ledCount: 30, seed: 1, ...engineOptions }))
    .then(e => {
      eng = e;
      eng.setState({ on: true, bri: 255, transition: 0 });
      eng.effects.forEach((n, i) => { if (n && n !== "RSVD" && !engIds.has(n)) engIds.set(n, i); });
      return sim;
    })
    .catch(err => { failed = true; if (typeof console !== "undefined") console.warn("wledsim-wasm: engine unavailable, using effects.js", err); return sim; });

  const engFx = fx => (eng ? engIds.get(names[fx]) : undefined);
  const engPal = pal => eng && (pal | 0) < eng.palettes.length;
  const usesEngine = s => engFx(s.fx | 0) !== undefined && engPal(s.pal);

  function covers(s, p) {
    if (p < s.start || p >= s.stop) return false;
    const len = s.stop - s.start, per = (s.grp || 1) + (s.spc || 0);
    const v = (((p - s.start - (s.of || 0)) % len) + len) % len;
    return v % per < (s.grp || 1);
  }
  const rgb = c => (Array.isArray(c) ? [c[0] | 0, c[1] | 0, c[2] | 0] : [0, 0, 0]);

  function engineFrame(layers, count, t) {
    if (count !== lastCount) { eng.setLedCount(count); lastCount = count; lastJson = ""; }
    const seg = layers.map((s, i) => usesEngine(s) && s.on && s.stop > s.start ? {
      id: i, start: Math.max(0, s.start | 0), stop: Math.min(count, s.stop | 0), grp: s.grp || 1, spc: s.spc || 0, of: s.of || 0,
      on: true, bri: s.bri ?? 255, col: (s.col || []).slice(0, 3).map(rgb), fx: engFx(s.fx | 0),
      sx: s.sx ?? 128, ix: s.ix ?? 128, c1: s.c1 ?? 128, c2: s.c2 ?? 128, c3: s.c3 ?? 16, pal: s.pal | 0,
      o1: !!s.o1, o2: !!s.o2, o3: !!s.o3, rev: !!s.rev, mi: !!s.mi, sel: i === 0,
    } : { id: i, stop: 0 });
    for (let i = layers.length; i < lastSegs; i++) seg.push({ id: i, stop: 0 });
    const json = JSON.stringify({ on: true, bri: 255, transition: 0, seg });
    if (json !== lastJson) { eng.setState(json); lastJson = json; lastSegs = layers.length; }
    return eng.render(t * 1000);
  }

  const forks = [];
  const sim = {
    __wasm: true,
    ready,
    get engine() { return eng; },
    setEffects(n) { names = Array.isArray(n) ? n : []; fallback?.setEffects(n); for (const f of forks) f.setEffects(n); },
    setPalettes(p) { palx = p; fallback?.setPalettes(p); for (const f of forks) f.setPalettes(p); },
    setColorMode(fn) { colorModeFn = fn; fallback?.setColorMode(fn); for (const f of forks) f.setColorMode(fn); },
    // Another sim with its own engine (and the same effect names / palettes, kept in step): one
    // engine renders one set of segments, so two previews animating different layers at once
    // would otherwise re-set its state every frame and restart each other's effects.
    fork() {
      const f = createWledSim({ fallback, engineOptions });
      if (names.length) f.setEffects(names);
      if (palx) f.setPalettes(palx);
      if (colorModeFn) f.setColorMode(colorModeFn);
      forks.push(f);
      return f;
    },
    supported(fx) { return engFx(fx) !== undefined || !!fallback?.supported(fx); },
    paletteCss(s) {
      if (fallback) return fallback.paletteCss(s);
      if (!s.pal || !eng || !engPal(s.pal)) return null;
      const cols = eng.paletteColors(s.pal, 17);
      return `linear-gradient(90deg, ${cols.map((c, k) => `rgb(${c.join(",")}) ${(k * 100 / 16).toFixed(1)}%`).join(", ")})`;
    },
    render(layers, count, t) {
      if (!eng || failed) return fallback ? fallback.render(layers, count, t) : new Array(count).fill(null);
      count |= 0;
      const out = new Array(count).fill(null);
      if (!count) return out;
      const owner = new Int16Array(count).fill(-1);
      let needFallback = false;
      layers.forEach((s, i) => {
        if (!s.on) return;
        const a = Math.max(0, s.start | 0), b = Math.min(count, s.stop | 0);
        for (let p = a; p < b; p++) if (covers(s, p)) owner[p] = i;
      });
      for (let p = 0; p < count; p++) if (owner[p] >= 0 && !usesEngine(layers[owner[p]])) { needFallback = true; break; }
      const fr = engineFrame(layers, count, t);
      const fb = needFallback && fallback ? fallback.render(layers.map(s => (usesEngine(s) ? { ...s, on: false } : s)), count, t) : null;
      for (let p = 0; p < count; p++) {
        const o = owner[p];
        if (o < 0) continue;
        if (usesEngine(layers[o])) out[p] = [fr[p * 3], fr[p * 3 + 1], fr[p * 3 + 2]];
        else out[p] = fb ? fb[p] : rgb(layers[o].col?.[0]);
      }
      return out;
    },
  };
  return sim;
}

// classic-page auto install: replace window.WledSim (effects.js stays the fallback)
if (typeof window !== "undefined" && window.WledSim && !window.WledSim.__wasm && !window.WLEDSIM_NO_AUTO) {
  const v1 = window.WledSim;
  const sim = createWledSim({ fallback: v1, engineOptions: { wasm: undefined } });
  window.WledSim = sim;
  window.WledSimV1 = v1;
  sim.ready.then(() => { try { window.dispatchEvent(new Event("wledsim-ready")); } catch {} });
}
