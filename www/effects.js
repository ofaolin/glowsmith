// =============================================================================
// effects.js — in-browser previews of WLED effects for Glowsmith
// =============================================================================
// WLED's effects run on the controller; nothing exports them. These are
// look-alike re-implementations of the common 1D ones, so a draft build can
// animate before it's sent. They're approximate: right colors, palettes,
// layout and general motion; speeds and randomness won't match frame-for-frame.
// Effects not listed here (mostly audio-reactive and 2D ones) preview as still
// colors, and WledSim.supported(name) says so.
//
// Everything is stateless (a function of time and pixel index, using hashed
// noise for randomness), so any frame can be drawn independently.
// =============================================================================
"use strict";
(function () {
  const TAU = Math.PI * 2;
  const BLACK = [0, 0, 0], WHITE = [255, 255, 255];
  const lerp = (a, b, f) => a + (b - a) * f;
  const mix = (a, b, f) => [lerp(a[0], b[0], f), lerp(a[1], b[1], f), lerp(a[2], b[2], f)];
  const sc = (c, f) => [c[0] * f, c[1] * f, c[2] * f];
  const frac = x => x - Math.floor(x);
  const tri = x => 1 - Math.abs(frac(x) * 2 - 1);               // 0→1→0 per unit
  const sin01 = x => 0.5 + 0.5 * Math.sin(x * TAU);
  function hash(a, b = 0) {                                       // → [0, 1)
    let x = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263);
    x = Math.imul(x ^ (x >>> 13), 1274126177);
    return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
  }
  function noise(x, seed = 0) {                                   // smooth 1D value noise
    const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f);
    return lerp(hash(i, seed), hash(i + 1, seed), u);
  }
  function wheel(pos) {
    pos = ((pos % 256) + 256) % 256;
    if (pos < 85) return [255 - pos * 3, pos * 3, 0];
    if (pos < 170) { pos -= 85; return [0, 255 - pos * 3, pos * 3]; }
    pos -= 170; return [pos * 3, 0, 255 - pos * 3];
  }
  const HEAT = [[0, 0, 0], [140, 0, 0], [255, 60, 0], [255, 170, 0], [255, 255, 160]];
  const heat = v => { v = Math.max(0, Math.min(.999, v)) * (HEAT.length - 1); const i = Math.floor(v); return mix(HEAT[i], HEAT[i + 1], v - i); };

  // ---- palettes (from WLED's /json/palx: [pos,r,g,b] stops, or "c1"/"c2"/"c3"/"r") ----
  let PALX = {};
  const lutCache = new Map();
  function paletteLut(s) {
    const key = s.pal + "|" + s.col.flat().join(",");
    let lut = lutCache.get(key); if (lut) return lut;
    const src = PALX[s.pal];
    let stops;
    if (!src || !src.length) stops = [[0, ...s.col[0]], [255, ...s.col[0]]];   // palette not loaded yet
    else if (Array.isArray(src[0])) stops = src;
    else stops = src.map((k, i) => {
      const c = k === "c1" ? s.col[0] : k === "c2" ? s.col[1] : k === "c3" ? s.col[2] : wheel(hash(i, s.pal) * 255);
      return [src.length === 1 ? 0 : Math.round(i * 255 / src.length), ...c];
    });
    lut = new Array(256);
    for (let p = 0; p < 256; p++) {
      let j = 0; while (j < stops.length - 1 && stops[j + 1][0] <= p) j++;
      const a = stops[j], b = stops[j + 1] || [256, ...stops[0].slice(1)];   // wrap to the first stop
      const f = b[0] === a[0] ? 0 : (p - a[0]) / (b[0] - a[0]);
      lut[p] = [lerp(a[1], b[1], f), lerp(a[2], b[2], f), lerp(a[3], b[3], f)];
    }
    if (lutCache.size > 200) lutCache.clear();
    lutCache.set(key, lut);
    return lut;
  }
  // WLED rule: with the "Default" palette (0), an effect's palette lookups use
  // the layer's own color instead (color 1 unless the effect asks for another).
  // ...except effects that never use the layer's colors ("palette" ones): with
  // Default they get WLED's default palette (Party, palx page entry 0).
  let colorModeOf = null;
  function helpers(s) {
    const own = !s.pal && colorModeOf && colorModeOf(s.fx) === "palette" && PALX[0];
    const lut = s.pal ? paletteLut(s) : own ? paletteLut({ ...s, pal: 0 }) : null;
    const at = p => lut[((Math.round(p) % 256) + 256) % 256];
    return {
      c1: s.col[0], c2: s.col[1], c3: s.col[2],
      pal: (p, m = 0) => lut ? at(p) : s.col[m],
      palOrWheel: p => lut ? at(p) : wheel(p),                  // effects whose default is a rainbow
      R: 0.12 + Math.pow(s.sx / 255, 2) * 4,                      // ~cycles per second from Speed
      I: s.ix / 255,
    };
  }

  // ---- effects: (n, t, s, P) → (i) => [r,g,b]   n = virtual length, t = seconds ----
  const fill = c => () => c;
  const twinkleLevel = (i, t, P, dens, speed) => {               // random pixels fading in/out
    const ph = t * speed * (0.6 + hash(i, 3)) + hash(i, 4) * 10, k = Math.floor(ph);
    return hash(i, k) < dens ? Math.sin(frac(ph) * Math.PI) : 0;
  };
  const dot = (i, pos, width) => Math.max(0, 1 - Math.abs(i - pos) / Math.max(1, width));
  const E = {
    "Solid": (n, t, s, P) => fill(P.c1),
    "Blink": (n, t, s, P) => { const cyc = 0.08 + (1 - s.sx / 255) * 1.8; return fill((t % cyc) < cyc * Math.max(.05, P.I) ? P.c1 : P.c2); },
    "Blink Rainbow": (n, t, s, P) => { const cyc = 0.08 + (1 - s.sx / 255) * 1.8, on = (t % cyc) < cyc * Math.max(.05, P.I); return fill(on ? wheel(Math.floor(t / cyc) * 37) : P.c2); },
    "Strobe": (n, t, s, P) => { const cyc = 0.05 + (1 - s.sx / 255) * 1.2; return fill((t % cyc) < 0.03 ? P.c1 : P.c2); },
    "Strobe Rainbow": (n, t, s, P) => { const cyc = 0.05 + (1 - s.sx / 255) * 1.2; return fill((t % cyc) < 0.03 ? wheel(Math.floor(t / cyc) * 41) : P.c2); },
    "Strobe Mega": (n, t, s, P) => { const cyc = 0.6 + (1 - s.sx / 255) * 2, x = t % cyc, f = Math.floor(x / 0.07); return fill(f < 2 + P.I * 8 && x % 0.07 < 0.03 ? P.c1 : P.c2); },
    "Breathe": (n, t, s, P) => { const l = 0.08 + 0.92 * sin01(t * P.R * 0.4); return i => mix(P.c2, P.pal(i * 255 / n), l); },
    "Fade": (n, t, s, P) => { const l = tri(t * P.R * 0.3); return i => mix(P.c2, P.pal(i * 255 / n), l); },
    "Wipe": (n, t, s, P) => { const f = (t * P.R * 0.4) % 2; return i => (f < 1 ? i / n < f : i / n >= f - 1) ? P.pal(i * 255 / n) : P.c2; },
    "Wipe Random": (n, t, s, P) => { const f = t * P.R * 0.4, k = Math.floor(f); return i => i / n < frac(f) ? wheel(hash(k) * 255) : wheel(hash(k - 1) * 255); },
    "Sweep": (n, t, s, P) => { const f = (t * P.R * 0.4) % 2, back = f >= 1; return i => (back ? 1 - i / n < f - 1 : i / n < f) !== back ? P.pal(i * 255 / n) : P.c2; },
    "Sweep Random": (n, t, s, P) => { const f = t * P.R * 0.4, k = Math.floor(f), x = frac(f), back = k % 2; return i => ((back ? 1 - i / n : i / n) < x) ? wheel(hash(k) * 255) : wheel(hash(k - 1) * 255); },
    "Tri Wipe": (n, t, s, P) => { const f = t * P.R * 0.4, k = Math.floor(f) % 3, cs = [P.c1, P.c2, P.c3]; return i => i / n < frac(f) ? cs[k] : cs[(k + 2) % 3]; },
    "Tri Fade": (n, t, s, P) => { const f = t * P.R * 0.3, k = Math.floor(f) % 3, cs = [P.c1, P.c2, P.c3]; return fill(mix(cs[k], cs[(k + 1) % 3], frac(f))); },
    "Random Colors": (n, t, s, P) => { const f = t * P.R * 0.3, k = Math.floor(f); return fill(mix(wheel(hash(k) * 255), wheel(hash(k + 1) * 255), Math.min(1, frac(f) * 3))); },
    "Dynamic": (n, t, s, P) => { const k = Math.floor(t * P.R * 2); return i => wheel(hash(i, k) * 255); },
    "Dynamic Smooth": (n, t, s, P) => { const f = t * P.R, k = Math.floor(f); return i => mix(wheel(hash(i, k) * 255), wheel(hash(i, k + 1) * 255), frac(f)); },
    "Colorloop": (n, t, s, P) => fill(mix(WHITE, P.palOrWheel(t * P.R * 60), 0.3 + 0.7 * P.I)),
    "Rainbow": (n, t, s, P) => { const d = 256 / n * (0.25 + P.I * 4); return i => P.palOrWheel(i * d + t * P.R * 80); },
    "Rainbow Runner": (n, t, s, P) => i => sc(P.palOrWheel(i * 256 / n), sin01(i / (6 + P.I * 20) - t * P.R)),
    "Scan": (n, t, s, P) => { const pos = tri(t * P.R * 0.25) * (n - 1), w = 1 + P.I * n / 16; return i => Math.abs(i - pos) < w ? P.pal(i * 255 / n) : P.c2; },
    "Scan Dual": (n, t, s, P) => { const pos = tri(t * P.R * 0.25) * (n - 1), w = 1 + P.I * n / 16; return i => Math.abs(i - pos) < w || Math.abs(n - 1 - i - pos) < w ? P.pal(i * 255 / n) : P.c2; },
    "Theater": (n, t, s, P) => { const g = 3 + Math.floor(s.ix / 32), k = Math.floor(t * P.R * 8); return i => (i + k) % g === 0 ? P.pal(i * 255 / n) : P.c2; },
    "Theater Rainbow": (n, t, s, P) => { const g = 3 + Math.floor(s.ix / 32), k = Math.floor(t * P.R * 8); return i => (i + k) % g === 0 ? wheel(t * 40 + i * 2) : P.c2; },
    "Running": (n, t, s, P) => i => mix(P.c2, P.pal(i * 255 / n), sin01(i / (4 + (1 - P.I) * 24) - t * P.R)),
    "Saw": (n, t, s, P) => i => mix(P.c2, P.pal(i * 255 / n), frac(i / (4 + (1 - P.I) * 24) - t * P.R)),
    "Running Dual": (n, t, s, P) => i => { const a = sin01(i / (4 + (1 - P.I) * 24) - t * P.R), b = sin01((n - i) / (4 + (1 - P.I) * 24) - t * P.R); return mix(mix(P.c2, P.pal(i * 255 / n), a), P.c3.some(x => x) ? P.c3 : P.c1, b * 0.5); },
    "Twinkle": (n, t, s, P) => i => { const l = twinkleLevel(i, t, P, 0.1 + P.I * 0.5, P.R * 2); return l > 0.05 ? P.pal(hash(i, 9) * 255) : P.c2; },
    "Dissolve": (n, t, s, P) => i => mix(P.c2, P.pal(hash(i, 5) * 255), Math.min(1, twinkleLevel(i, t, P, 0.5 + P.I * 0.45, P.R) * 2)),
    "Dissolve Rnd": (n, t, s, P) => i => mix(P.c2, wheel(hash(i, Math.floor(t * P.R)) * 255), Math.min(1, twinkleLevel(i, t, P, 0.5 + P.I * 0.45, P.R) * 2)),
    "Sparkle": (n, t, s, P) => { const k = Math.floor(t * 30); return i => hash(i, k) < (1 + P.I * 6) / n ? P.c1 : P.pal(i * 255 / n, 1); },
    "Sparkle Dark": (n, t, s, P) => { const k = Math.floor(t * 30); return i => hash(i, k) < (1 + P.I * 6) / n ? P.c2 : P.pal(i * 255 / n); },
    "Sparkle+": (n, t, s, P) => { const k = Math.floor(t * 30); return i => hash(i, k) < (3 + P.I * 20) / n ? P.c2 : P.pal(i * 255 / n); },
    "Glitter": (n, t, s, P) => { const k = Math.floor(t * 30); return i => hash(i, k) < P.I * 0.08 ? WHITE : P.palOrWheel(i * 256 / n + t * P.R * 60); },
    "Solid Glitter": (n, t, s, P) => { const k = Math.floor(t * 30); return i => hash(i, k) < P.I * 0.08 ? WHITE : P.c1; },
    "Chase": (n, t, s, P) => { const w = 1 + Math.floor(P.I * n / 8), pos = (t * P.R * n * 0.3) % n; return i => ((i - pos + n) % n) < w ? P.c1 : P.pal(i * 255 / n, 1); },
    "Chase Random": (n, t, s, P) => { const w = 1 + Math.floor(P.I * n / 8), f = t * P.R * 0.3, pos = frac(f) * n; return i => ((i - pos + n) % n) < w ? wheel(hash(Math.floor(f)) * 255) : P.c2; },
    "Chase Rainbow": (n, t, s, P) => { const w = 1 + Math.floor(P.I * n / 8), pos = (t * P.R * n * 0.3) % n; return i => ((i - pos + n) % n) < w ? P.c1 : wheel(i * 256 / n + t * 30); },
    "Chase Flash": (n, t, s, P) => { const pos = (t * P.R * n * 0.3) % n, on = (t * 8) % 1 < 0.3; return i => Math.abs(i - pos) < 2 && on ? WHITE : P.pal(i * 255 / n); },
    "Chase Flash Rnd": (n, t, s, P) => { const pos = (t * P.R * n * 0.3) % n, on = (t * 8) % 1 < 0.3; return i => Math.abs(i - pos) < 2 && on ? WHITE : wheel(hash(Math.floor(i / 4), Math.floor(t)) * 255); },
    "Chase 2": (n, t, s, P) => { const w = Math.max(1, Math.round(1 + P.I * 15)), k = Math.floor(t * P.R * 12); return i => Math.floor((i + k) / w) % 2 ? P.c2 : P.c1; },
    "Chase 3": (n, t, s, P) => { const w = Math.max(1, Math.round(1 + P.I * 15)), k = Math.floor(t * P.R * 12), cs = [P.c1, P.c2, P.c3]; return i => cs[Math.floor((i + k) / w) % 3]; },
    "Colorful": (n, t, s, P) => { const cs = s.pal ? [P.pal(0), P.pal(64), P.pal(128), P.pal(192)] : [[255, 32, 0], [255, 150, 0], [0, 150, 30], [0, 60, 255]], k = Math.floor(t * P.R * 6); return i => cs[(i + k) % 4]; },
    "Stream": (n, t, s, P) => { const k = Math.floor(t * P.R * 10); return i => wheel(hash(Math.floor((i + k) / (2 + P.I * 10)), 7) * 255); },
    "Stream 2": (n, t, s, P) => { const k = Math.floor(t * P.R * 10); return i => wheel(hash(Math.floor((i + k) / 2), 8) * 255); },
    "Android": (n, t, s, P) => { const pos = (t * P.R * n * 0.3) % n, w = (0.1 + 0.4 * tri(t * 0.3)) * n; return i => ((i - pos + n) % n) < w ? P.c1 : P.pal(i * 255 / n, 1); },
    "Scanner": (n, t, s, P) => { const pos = tri(t * P.R * 0.25) * (n - 1), w = 2 + P.I * n / 6; return i => mix(P.c2, P.pal(i * 255 / n), Math.pow(dot(i, pos, w), 2)); },
    "Scanner Dual": (n, t, s, P) => { const pos = tri(t * P.R * 0.25) * (n - 1), w = 2 + P.I * n / 6; return i => mix(P.c2, P.pal(i * 255 / n), Math.pow(Math.max(dot(i, pos, w), dot(i, n - 1 - pos, w)), 2)); },
    "Lighthouse": (n, t, s, P) => { const pos = (t * P.R * n * 0.3) % n, w = 2 + P.I * n / 6; return i => { const d = (pos - i + n) % n; return mix(P.c2, P.pal(i * 255 / n), d < w ? Math.pow(1 - d / w, 2) : 0); }; },
    "Multi Comet": (n, t, s, P) => i => { let l = 0; for (let k = 0; k < 6; k++) { const pos = frac(t * P.R * 0.3 * (0.6 + hash(k, 1)) + hash(k, 2)) * n, d = (pos - i + n) % n; if (d < n / 10) l = Math.max(l, 1 - d / (n / 10)); } return mix(P.c2, P.pal(i * 255 / n), l * l); },
    "Meteor": (n, t, s, P) => { const pos = frac(t * P.R * 0.25) * n, len = 3 + P.I * n / 3; return i => { const d = (pos - i + n) % n; return d < len ? sc(P.pal(i * 255 / n), Math.pow(1 - d / len, 1.5) * (d < 1 ? 1 : 0.5 + 0.5 * hash(i, Math.floor(t * 12)))) : BLACK; }; },
    "Meteor Smooth": (n, t, s, P) => { const pos = frac(t * P.R * 0.25) * n, len = 3 + P.I * n / 3; return i => { const d = (pos - i + n) % n; return d < len ? sc(P.pal(i * 255 / n), Math.pow(1 - d / len, 1.5)) : BLACK; }; },
    "Two Dots": (n, t, s, P) => { const a = (t * P.R * n * 0.2) % n, b = (n - a + n / 2) % n, w = 1 + P.I * n / 20; return i => Math.abs(i - a) < w ? P.c1 : Math.abs(i - b) < w ? P.c2 : P.c3; },
    "ICU": (n, t, s, P) => { const a = tri(t * P.R * 0.2) * (n / 2 - 1); return i => (Math.abs(i - a) < 1 || Math.abs(i - a - n / 2) < 1) ? P.c1 : P.c2; },
    "Oscillate": (n, t, s, P) => i => { const cs = [P.c1, P.c2, P.c3]; let c = BLACK; for (let k = 0; k < 3; k++) { const pos = sin01(t * P.R * 0.2 * (1 + k * 0.4) + k / 3) * n; if (Math.abs(i - pos) < n / 8) c = cs[k]; } return c; },
    "Bouncing Balls": (n, t, s, P) => i => { const balls = 1 + Math.floor(P.I * 6); for (let k = 0; k < balls; k++) { const pos = Math.abs(Math.sin(t * P.R * (0.8 + k * 0.23) + k)) * (n - 1); if (Math.abs(i - pos) < 1) return s.pal ? P.pal(k * 40) : P.c1; } return P.c2; },
    "Rolling Balls": (n, t, s, P) => i => { const balls = 1 + Math.floor(P.I * 6); for (let k = 0; k < balls; k++) { const pos = tri(t * P.R * 0.2 * (0.7 + hash(k) * 0.6) + hash(k, 1)) * (n - 1); if (Math.abs(i - pos) < 1) return P.palOrWheel(k * 50); } return BLACK; },
    "Popcorn": (n, t, s, P) => i => { for (let k = 0; k < 1 + P.I * 8; k++) { const ph = frac(t * P.R * 0.4 + hash(k, 3)), pos = (1 - Math.pow(ph * 2 - 1, 2)) * n * (0.4 + hash(k, Math.floor(t * P.R * 0.4 + hash(k, 3))) * 0.6); if (Math.abs(i - pos) < 1) return P.palOrWheel(hash(k) * 255); } return P.c2; },
    "Drip": (n, t, s, P) => i => { for (let k = 0; k < 1 + P.I * 3; k++) { const ph = frac(t * P.R * 0.3 + k / 3), pos = (n - 1) * (1 - ph * ph); if (Math.abs(i - pos) < 1) return P.c1; } return i > n - 2 ? sc(P.c1, .4) : P.c2; },
    "Fireworks": (n, t, s, P) => i => { const r = t * P.R * 1.5 + hash(i, 1) * 9, k = Math.floor(r), l = hash(i, k) < 0.02 + P.I * 0.12 ? Math.pow(1 - frac(r), 2) : 0; return mix(P.c2, P.palOrWheel(hash(i, k + 7) * 255), l); },
    "Fireworks 1D": (n, t, s, P) => { const k = Math.floor(t * P.R), c = frac(t * P.R), at = hash(k) * n; return i => mix(BLACK, P.palOrWheel(hash(k, 2) * 255), Math.max(0, 1 - Math.abs(i - at) / (1 + c * n / 6)) * (1 - c)); },
    "Fireworks Starburst": (n, t, s, P) => { const k = Math.floor(t * P.R), c = frac(t * P.R), at = hash(k) * n; return i => { const d = Math.abs(Math.abs(i - at) - c * n / 5); return mix(BLACK, P.palOrWheel(hash(k, 2) * 255), Math.max(0, 1 - d / 2) * (1 - c)); }; },
    "Rain": (n, t, s, P) => i => { const j = i + Math.floor(t * P.R * 20), r = t * P.R + hash(j, 1) * 9, k = Math.floor(r), l = hash(j, k) < 0.03 + P.I * 0.1 ? Math.pow(1 - frac(r), 2) : 0; return mix(P.c2, P.palOrWheel(hash(j, k + 7) * 255), l); },
    "Lightning": (n, t, s, P) => { const k = Math.floor(t * 8), on = hash(k) < 0.06 + P.I * 0.1, a = hash(k, 1) * n, b = a + hash(k, 2) * n / 2; return i => on && i >= a && i <= b ? (s.pal ? P.pal(i * 255 / n) : WHITE) : P.c2; },
    "Fire Flicker": (n, t, s, P) => i => sc(P.pal(i * 255 / n), 1 - noise(t * P.R * 20, i) * P.I * 0.85),
    "Candle": (n, t, s, P) => { const l = 1 - noise(t * P.R * 8) * (0.2 + P.I * 0.7); return i => sc(P.pal(i * 255 / n), l); },
    "Candle Multi": (n, t, s, P) => i => sc(P.pal(i * 255 / n), 1 - noise(t * P.R * 8, i) * (0.2 + P.I * 0.7)),
    "Fire 2012": (n, t, s, P) => i => { const h = Math.pow(noise(i / 5 - t * P.R * 6, 3) * 0.7 + noise(i / 2 - t * P.R * 12, 4) * 0.3, 1.4) * (1.25 - i / n * (0.4 + (1 - P.I) * 0.6)); return s.pal ? P.pal(Math.min(1, h) * 240) : heat(h); },
    "Gradient": (n, t, s, P) => { const pos = frac(t * P.R * 0.2) * n, w = n * (0.1 + P.I * 0.4); return i => { const d = Math.min(Math.abs(i - pos), n - Math.abs(i - pos)); return mix(P.c2, P.pal(i * 255 / n), Math.max(0, 1 - d / w)); }; },
    "Loading": (n, t, s, P) => { const pos = frac(t * P.R * 0.2) * n, w = n * (0.1 + P.I * 0.4); return i => { const d = (pos - i + n) % n; return mix(P.c2, P.pal(i * 255 / n), Math.max(0, 1 - d / w)); }; },
    "Fairy": (n, t, s, P) => i => { const l = twinkleLevel(i, t, P, 0.2 + P.I * 0.6, P.R * 1.5); return mix(sc(P.pal(i * 255 / n), 0.25), P.pal(i * 255 / n), l); },
    "Fairytwinkle": (n, t, s, P) => i => { const ph = t * P.R * (0.3 + hash(i, 1) * 0.5) + hash(i, 2) * 10, l = 0.5 - 0.5 * Math.cos(frac(ph) * TAU); return mix(P.c2, P.pal(i * 255 / n), Math.pow(l, 0.7)); },
    "Twinklefox": (n, t, s, P) => i => { const l = twinkleLevel(i, t, P, 0.3 + P.I * 0.6, P.R * 1.2); return mix(sc(P.c2, 0.6), P.pal(hash(i, 6) * 255), l); },
    "Twinklecat": (n, t, s, P) => i => { const ph = t * P.R * 1.2 * (0.6 + hash(i, 3)) + hash(i, 4) * 10, k = Math.floor(ph), l = hash(i, k) < 0.3 + P.I * 0.6 ? Math.pow(1 - frac(ph), 2) : 0; return mix(sc(P.c2, 0.6), P.pal(hash(i, 6) * 255), l); },
    "Colortwinkles": (n, t, s, P) => i => sc(P.palOrWheel(hash(i, Math.floor(t * P.R * (0.6 + hash(i, 3)) + hash(i, 4) * 10)) * 255), twinkleLevel(i, t, P, 0.3 + P.I * 0.6, P.R)),
    "Twinkleup": (n, t, s, P) => i => { const ph = t * P.R * 0.5 * (0.5 + hash(i, 1)) + hash(i, 2) * 10; return sc(P.palOrWheel(hash(i, 5) * 255), Math.pow(frac(ph), 2) * (hash(i, Math.floor(ph)) < 0.3 + P.I * 0.7 ? 1 : 0)); },
    "Railway": (n, t, s, P) => { const l = sin01(t * P.R * 0.3); return i => i % 2 ? mix(P.c1, P.c2, l) : mix(P.c2, P.c1, l); },
    "Solid Pattern": (n, t, s, P) => { const fg = 1 + (s.sx >> 5), bg = s.ix >> 5; return i => i % (fg + bg) < fg ? P.c1 : P.c2; },
    "Solid Pattern Tri": (n, t, s, P) => { const w = 1 + (s.sx >> 5), cs = [P.c1, P.c2, P.c3]; return i => cs[Math.floor(i / w) % 3]; },
    "Percent": (n, t, s, P) => i => i < n * P.I ? P.pal(i * 255 / n) : P.c2,
    "Palette": (n, t, s, P) => i => P.palOrWheel(i * 255 / n * (0.2 + P.I * 2) + t * P.R * 60),
    "Colorwaves": (n, t, s, P) => i => sc(P.palOrWheel(i * 2 + t * P.R * 30 + 40 * Math.sin(t * 0.5 + i / 20)), 0.4 + 0.6 * sin01(i / (10 + P.I * 30) - t * P.R * 0.5)),
    "Pride 2015": (n, t, s, P) => i => sc(wheel(i * 3 + t * P.R * 40 + 30 * Math.sin(t * 0.6 + i / 15)), 0.3 + 0.7 * sin01(i / 20 - t * P.R * 0.6)),
    "Bpm": (n, t, s, P) => i => sc(P.palOrWheel(i * 2 + t * 60), 0.4 + 0.6 * sin01(t * P.R * 1.5 - i / 30)),
    "Juggle": (n, t, s, P) => i => { let c = BLACK; for (let k = 0; k < 8; k++) { const pos = sin01(t * P.R * 0.08 * (k + 7)) * (n - 1), l = dot(i, pos, 2 + P.I * 4); if (l > 0) c = mix(c, P.palOrWheel(k * 32 + t * 20), l); } return c; },
    "Sinelon": (n, t, s, P) => { const pos = sin01(t * P.R * 0.2) * (n - 1); return i => sc(P.pal(i * 255 / n), Math.pow(dot(i, pos, 2 + P.I * n / 10), 2)); },
    "Sinelon Dual": (n, t, s, P) => { const pos = sin01(t * P.R * 0.2) * (n - 1); return i => mix(sc(P.pal(i * 255 / n), Math.pow(dot(i, pos, 2 + P.I * n / 10), 2)), P.c2, Math.pow(dot(i, n - 1 - pos, 2 + P.I * n / 10), 2)); },
    "Sinelon Rainbow": (n, t, s, P) => { const pos = sin01(t * P.R * 0.2) * (n - 1); return i => sc(wheel(t * 40), Math.pow(dot(i, pos, 2 + P.I * n / 10), 2)); },
    "Fill Noise": (n, t, s, P) => i => P.palOrWheel(noise(i / (4 + P.I * 30) + t * P.R, 1) * 400),
    "Noise 1": (n, t, s, P) => i => P.palOrWheel(noise(i / (4 + P.I * 30) + t * P.R, 2) * 400),
    "Noise 2": (n, t, s, P) => i => sc(P.palOrWheel(noise(i / 12 + t * P.R, 3) * 400), noise(i / 6 - t * P.R, 4)),
    "Noise 3": (n, t, s, P) => i => P.palOrWheel(noise(i / (3 + P.I * 20) - t * P.R * 2, 5) * 500),
    "Noise 4": (n, t, s, P) => i => sc(P.palOrWheel(noise(i / 8 + t * P.R * 0.5, 6) * 400), 0.3 + 0.7 * noise(i / 3 + t * P.R * 2, 7)),
    "Noise Pal": (n, t, s, P) => i => P.palOrWheel(noise(i / (4 + P.I * 30) + t * P.R * 0.5, 8) * 400),
    "Lake": (n, t, s, P) => i => sc(P.palOrWheel(noise(i / 10 + t * P.R * 0.3, 9) * 255), 0.4 + 0.6 * sin01(i / 30 - t * P.R * 0.3)),
    "Aurora": (n, t, s, P) => i => sc(P.palOrWheel(80 + noise(i / 25 + t * P.R * 0.15, 10) * 120), Math.pow(noise(i / (8 + P.I * 20) - t * P.R * 0.3, 11), 1.5)),
    "Plasma": (n, t, s, P) => i => P.palOrWheel(128 + 64 * Math.sin(i / (4 + P.I * 12) + t * P.R) + 64 * Math.sin(i / 13 - t * P.R * 0.7)),
    "Pacifica": (n, t, s, P) => i => { const w = sin01(i / 30 + t * 0.15) * 0.5 + sin01(i / 13 - t * 0.23) * 0.3 + sin01(i / 7 + t * 0.4) * 0.2; return mix([0, 10, 40], [40, 160, 200], w * w); },
    "Phased": (n, t, s, P) => i => sc(P.palOrWheel(i * 255 / n), sin01(i / (4 + P.I * 20) - t * P.R)),
    "Sine": (n, t, s, P) => i => sc(P.palOrWheel(i * 6 + t * 40), sin01(i / (6 + P.I * 20) + t * P.R)),
    "Blends": (n, t, s, P) => i => P.palOrWheel(i * (1 + P.I * 8) / 2 + t * P.R * 30),
    "Flow": (n, t, s, P) => i => P.palOrWheel(Math.floor((i + t * P.R * 20) / (4 + P.I * 20)) * 32),
    "Heartbeat": (n, t, s, P) => { const x = frac(t * P.R * 0.5), l = Math.max(Math.exp(-Math.pow((x - 0.05) * 25, 2)), 0.7 * Math.exp(-Math.pow((x - 0.25) * 25, 2))); return i => mix(P.c2, P.pal(i * 255 / n), l); },
    "Ripple": (n, t, s, P) => i => { let l = 0; for (let k = 0; k < 3; k++) { const e = Math.floor(t * P.R * 0.5 + k / 3), c = frac(t * P.R * 0.5 + k / 3), at = hash(e, k) * n, d = Math.abs(Math.abs(i - at) - c * n / 4); l = Math.max(l, Math.max(0, 1 - d / 2) * (1 - c)); } return mix(P.c2, P.palOrWheel(hash(Math.floor(t * P.R * 0.5)) * 255), l); },
    "Spots": (n, t, s, P) => { const z = 2 + Math.floor((1 - P.I) * 20); return i => (i % z) < Math.max(1, z * s.sx / 512) ? P.pal(i * 255 / n) : P.c2; },
    "Spots Fade": (n, t, s, P) => { const z = 2 + Math.floor((1 - P.I) * 20), w = z * tri(t * P.R * 0.3) / 2; return i => Math.abs((i % z) - z / 2) < w ? P.pal(i * 255 / n) : P.c2; },
  };
  // a few effects are close enough to another one's look
  Object.assign(E, { "Ripple Rainbow": E["Ripple"], "Tetrix": E["Drip"], "Phased Noise": E["Noise 4"] });

  function render(layers, count, t) {
    const out = new Array(count).fill(null);
    for (const s of layers) {
      if (!s.on) continue;
      const len = s.stop - s.start; if (len <= 0) continue;
      const per = s.grp + s.spc;
      let vlen = Math.ceil(len / per);
      const full = vlen;
      if (s.mi) vlen = Math.ceil(vlen / 2);
      const P = helpers(s), make = E[nameOf(s.fx)] || still, f = make(vlen, t, s, P), b = s.bri / 255;
      for (let v = 0; v < full; v++) {
        let iv = s.mi ? (v < vlen ? v : full - 1 - v) : v;
        if (s.rev) iv = vlen - 1 - iv;
        const c = f(Math.max(0, iv));
        for (let j = 0; j < s.grp; j++) {
          const rel = v * per + j; if (rel >= len) break;
          out[s.start + (rel + s.of) % len] = b < 1 ? sc(c, b) : c;
        }
      }
    }
    return out;
  }
  const still = (n, t, s, P) => i => P.pal(i * 255 / n);
  let FXNAMES = [];
  const nameOf = fx => FXNAMES[fx] || "";

  window.WledSim = {
    setEffects(names) { FXNAMES = names; },
    setPalettes(p) { PALX = p; lutCache.clear(); },
    setColorMode(fn) { colorModeOf = fn; },
    supported: fx => !!E[nameOf(fx)],
    // CSS gradient of a layer's palette, or null for Default (the layer's own colors)
    paletteCss(s) {
      if (!s.pal || !PALX[s.pal]) return null;
      const lut = paletteLut(s), stops = [];
      for (let k = 0; k <= 16; k++) { const c = lut[Math.min(255, k * 16)]; stops.push(`rgb(${c.map(Math.round).join(",")}) ${(k * 100 / 16).toFixed(1)}%`); }
      return `linear-gradient(90deg, ${stops.join(", ")})`;
    },
    render,
  };
})();
