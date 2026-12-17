// How good a timeline show looks against its song, measured from the rendered pixels (not the cues): renders
// every lane with LaneRenderer (WLED looks on the wasm engine, Glowsmith's own looks from music-fx.js) and
// scores what a viewer would notice. A helper for tuning auto-build (server/test/produced.test.js), not a test.
//
//   const m = await measureShow(tl, cues, { lanes: [{ id, leds }], fps: 40 });
//
//   onEvents      share of note starts and drum hits (tl.notes, tl.hits kick / snare) that light something up
//                 (≥ 3 % of a lane's LEDs ≥ 40/255 brighter) within 60 ms; per kind in onEventsBy
//   baseline      the same test at random moments away from any event (flashing all the time scores high here too)
//   loudCorr      correlation of the total light with the song's loudness (250 ms windows)
//   changesPerMin look changes (the cue playing on a controller, dark included) per lane per minute
//   dark          share of the time each lane is dark (mean < 4/255); rest: with no cue at all
//   sameSection / otherSection / structure: how alike sections with the same name look (Chorus 1, Chorus 2…)
//                 vs sections with other names (0-1, from color, brightness, how much is lit and how busy);
//                 structure = same − other
import { createEngine } from "../../www/engine/wled-engine.js";
import { LaneRenderer, energyAt } from "../../www/js/show-timeline.js";
import { housePositions } from "../../www/js/house-map.js";

export async function measureShow(tl, cues, { lanes, fps = 40, positions = null } = {}) {
  const T = tl.durationMs, step = 1000 / fps, F = Math.floor(T / step);
  const timeline = { ...tl, cues };
  const order = lanes.map(l => l.id);
  const pos = positions || housePositions({ outputs: lanes.map(l => ({ controllerId: l.id, leds: l.leds })) });
  const data = [];
  for (const l of lanes) {
    const r = await LaneRenderer.create({ createEngine, leds: l.leds, timeline, controllerId: l.id, order, positions: pos.get(l.id) });
    const lum = new Uint8Array(F * l.leds), mean = new Float32Array(F), rgb = new Float32Array(F * 3), cue = new Array(F);
    for (let f = 0; f < F; f++) {
      const t = f * step, o = r.render(t, t);
      let s = 0, sr = 0, sg = 0, sb = 0;
      for (let i = 0; i < l.leds; i++) {
        const R = o[i * 3], G = o[i * 3 + 1], Bv = o[i * 3 + 2], v = Math.max(R, G, Bv);
        lum[f * l.leds + i] = v; s += v; sr += R; sg += G; sb += Bv;
      }
      mean[f] = s / l.leds; rgb[f * 3] = sr / l.leds; rgb[f * 3 + 1] = sg / l.leds; rgb[f * 3 + 2] = sb / l.leds;
      cue[f] = r.cueAt(t)?.id || null;
    }
    r.destroy();
    data.push({ ...l, lum, mean, rgb, cue });
  }

  // (a) does the light play the notes: something gets brighter within 60 ms of each event
  const rose = (t, win = 60) => {
    const fb = Math.floor((t - 40) / step);
    if (fb < 0) return false;
    for (const d of data) {
      const need = Math.max(2, Math.ceil(d.leds * 0.03));
      for (let fa = fb + 1; fa <= Math.min(F - 1, Math.floor((t + win) / step)); fa++) {
        let k = 0;
        for (let i = 0; i < d.leds; i++) if (d.lum[fa * d.leds + i] - d.lum[fb * d.leds + i] >= 40 && ++k >= need) return true;
      }
    }
    return false;
  };
  const events = [];
  for (const [k, list] of Object.entries(tl.notes || {})) for (const nt of list || []) events.push([nt[0], "notes:" + k]);
  for (const k of ["kick", "snare"]) for (const t of tl.hits?.[k] || []) events.push([t, k]);
  const by = {};
  let got = 0;
  for (const [t, kind] of events) { const ok = rose(t); got += ok; (by[kind] ||= [0, 0])[0] += ok; by[kind][1]++; }
  const sortedEv = [...events.map(e => e[0]), ...(tl.hits?.hat || []), ...(tl.hits?.accent || [])].sort((a, b) => a - b);   // the baseline stays away from hi-hats too
  const nearEvent = t => { let lo = 0, hi = sortedEv.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sortedEv[m] < t) lo = m + 1; else hi = m; } return Math.min(Math.abs((sortedEv[lo] ?? Infinity) - t), Math.abs((sortedEv[lo - 1] ?? -Infinity) - t)) < 150; };
  let seed = 12345, base = 0, tries = 0;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  for (let i = 0; i < 4000 && tries < 400; i++) { const t = 200 + rnd() * (T - 400); if (nearEvent(t)) continue; tries++; base += rose(t); }

  // (b) the light follows the loudness
  const W = Math.round(250 / step), xs = [], ys = [];
  for (let f = 0; f + W <= F; f += W) {
    let s = 0; for (const d of data) for (let g = f; g < f + W; g++) s += d.mean[g];
    xs.push(s); ys.push(energyAt(tl, (f + W / 2) * step, "level"));
  }
  const loudCorr = pearson(xs, ys);

  // (c), (d) changes per minute, dark and rest
  const mins = T / 60000;
  const perLane = data.map(d => {
    let ch = 0, dark = 0, rest = 0;
    for (let f = 0; f < F; f++) { if (f && d.cue[f] !== d.cue[f - 1]) ch++; if (d.mean[f] < 4) dark++; if (!d.cue[f]) rest++; }
    return { id: d.id, changesPerMin: ch / mins, dark: dark / F, rest: rest / F };
  });

  // (e) structure: alike sections look alike, other sections look different
  const marks = (tl.sections || []).slice().sort((a, b) => a.at - b.at);
  const secs = marks.map((s, i) => ({ name: s.name, label: s.name.toLowerCase().replace(/[\d\s]+$/, "").trim(), a: Math.floor(s.at / step), b: Math.floor((marks[i + 1]?.at ?? T) / step) })).filter(s => s.b - s.a > 10);
  const feat = s => data.flatMap(d => {
    let r = 0, g = 0, b = 0, m = 0, lit = 0, busy = 0;
    for (let f = s.a; f < s.b; f++) { r += d.rgb[f * 3]; g += d.rgb[f * 3 + 1]; b += d.rgb[f * 3 + 2]; m += d.mean[f]; lit += d.mean[f] >= 4; if (f > s.a) busy += Math.abs(d.mean[f] - d.mean[f - 1]); }
    const len = s.b - s.a, sum = r + g + b || 1;
    return [r / sum, g / sum, b / sum, m / len / 255 * 2, lit / len, Math.min(1, busy / len / 8)];
  });
  const fs = secs.map(feat);
  const sim = (x, y) => 1 - x.reduce((t, v, i) => t + Math.abs(v - y[i]), 0) / x.length;
  let same = 0, ns = 0, other = 0, no = 0;
  for (let i = 0; i < secs.length; i++) for (let j = i + 1; j < secs.length; j++) {
    const v = sim(fs[i], fs[j]);
    if (secs[i].label === secs[j].label) { same += v; ns++; } else { other += v; no++; }
  }
  const sameSection = ns ? same / ns : null, otherSection = no ? other / no : null;
  const avg = k => perLane.reduce((t, x) => t + x[k], 0) / perLane.length;
  return {
    cues: cues.length,
    onEvents: events.length ? got / events.length : null,
    onEventsBy: Object.fromEntries(Object.entries(by).map(([k, [a, b]]) => [k, a / b])),
    baseline: tries ? base / tries : null,
    loudCorr,
    changesPerMin: avg("changesPerMin"), dark: avg("dark"), rest: avg("rest"), perLane,
    sameSection, otherSection, structure: sameSection !== null && otherSection !== null ? sameSection - otherSection : null,
  };
}

function pearson(x, y) {
  const n = x.length; if (n < 3) return 0;
  const mx = x.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const a = x[i] - mx, b = y[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

/** a one-line summary of a measureShow result */
export const summary = (name, m) => `${name.padEnd(9)} cues ${String(m.cues).padStart(4)} · on notes/hits ${pct(m.onEvents)} (baseline ${pct(m.baseline)}) · loudness r ${m.loudCorr.toFixed(2)} · changes/min ${m.changesPerMin.toFixed(1)} · dark ${pct(m.dark)} · alike ${m.sameSection?.toFixed(2)} vs ${m.otherSection?.toFixed(2)} (structure ${m.structure?.toFixed(3)})`;
const pct = v => v === null || v === undefined ? "–" : `${Math.round(v * 100)}%`;
