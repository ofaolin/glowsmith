// Beat finding for the timeline editor: the song's tempo (BPM) and where its
// beats fall, from the decoded audio. Pure functions (no DOM, no Web Audio):
// the editor decodes the song with Web Audio and passes the samples here.
//
//   const { bpm, offsetMs, confidence } = findTempo(mono, sampleRate);
//   const peaks = waveformPeaks(mono, 2000);   // [min, max] pairs for drawing
//
// Method: an onset envelope (rises in loudness, overall and in the bass),
// autocorrelated over 60-200 BPM with a preference around 120 BPM; then the
// phase that lines the beat grid up with the strongest onsets.

const HOP = 512;

/** mono mix of an AudioBuffer-like { numberOfChannels, getChannelData(i) } */
export function monoOf(buf) {
  const n = buf.numberOfChannels, len = buf.length ?? buf.getChannelData(0).length;
  if (n === 1) return buf.getChannelData(0);
  const out = new Float32Array(len);
  for (let c = 0; c < n; c++) { const d = buf.getChannelData(c); for (let i = 0; i < len; i++) out[i] += d[i] / n; }
  return out;
}

/** onset strength per hop of `HOP` samples (Float32Array) */
export function onsetEnvelope(x, sampleRate) {
  const hop = Math.max(64, Math.round(HOP * sampleRate / 44100));
  const frames = Math.floor(x.length / hop);
  const env = new Float32Array(frames);
  const a = Math.exp(-2 * Math.PI * 150 / sampleRate);   // one-pole low-pass at 150 Hz: kick and bass
  let lp = 0, prevAll = 0, prevLow = 0;
  for (let f = 0; f < frames; f++) {
    let eAll = 0, eLow = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) {
      const v = x[i];
      lp = a * lp + (1 - a) * v;
      eAll += v * v; eLow += lp * lp;
    }
    const la = Math.log1p(1000 * eAll / hop), ll = Math.log1p(4000 * eLow / hop);
    env[f] = f ? Math.max(0, la - prevAll) + 1.5 * Math.max(0, ll - prevLow) : 0;   // (the first hop has nothing to rise from)
    prevAll = la; prevLow = ll;
  }
  // subtract a moving average: keep the peaks, not the loudness
  const w = 16, out = new Float32Array(frames);
  let sum = 0;
  for (let f = 0; f < frames; f++) {
    sum += env[f];
    if (f >= w) sum -= env[f - w];
    out[f] = Math.max(0, env[f] - sum / Math.min(f + 1, w));
  }
  return { env: out, hopSec: hop / sampleRate };
}

/** { bpm, offsetMs, confidence (0-1) } or null when there's no clear beat */
export function findTempo(x, sampleRate, { minBpm = 60, maxBpm = 200, maxSeconds = 120 } = {}) {
  const take = Math.min(x.length, Math.round(maxSeconds * sampleRate));
  const { env, hopSec } = onsetEnvelope(x.subarray(0, take), sampleRate);
  const n = env.length;
  if (n < 64) return null;
  const lagMin = Math.max(2, Math.floor(60 / maxBpm / hopSec)), lagMax = Math.min(n - 1, Math.ceil(60 / minBpm / hopSec));
  const ac = new Float32Array(lagMax + 2);
  for (let lag = lagMin - 1; lag <= lagMax + 1; lag++) {
    let s = 0;
    for (let i = lag; i < n; i++) s += env[i] * env[i - lag];
    ac[lag] = s / (n - lag);
  }
  let best = -1, bestScore = -Infinity;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    const bpm = 60 / (lag * hopSec);
    const w = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);   // people tap near 120 BPM
    // a beat's period also shows at twice the lag: add it in, so the half tempo doesn't win
    const sc = w * (ac[lag] + 0.5 * (2 * lag <= lagMax + 1 ? ac[2 * lag] || 0 : 0));
    if (sc > bestScore) { bestScore = sc; best = lag; }
  }
  if (best < 0 || !(bestScore > 0)) return null;
  // parabolic interpolation for a fractional lag
  const y0 = ac[best - 1], y1 = ac[best], y2 = ac[best + 1];
  const d = y0 - 2 * y1 + y2;
  const lag = d < 0 ? best + 0.5 * (y0 - y2) / d : best;
  // refine: the period (±1.5%) and phase whose grid collects the most onset strength
  const gridSum = (period, ph) => {
    let s = 0;
    for (let t = ph; t < n - 1; t += period) { const i = Math.round(t); s += env[i] + 0.5 * ((env[i - 1] || 0) + (env[i + 1] || 0)); }
    return s;
  };
  let bestP = lag, bestPh = 0, bestSum = -1, meanSum = 0;
  for (let k = -15; k <= 15; k++) {
    const period = lag * (1 + k / 1000);
    const steps = Math.max(8, Math.round(period * 2));
    let sum = 0;
    for (let j = 0; j < steps; j++) {
      const ph = (j / steps) * period, g = gridSum(period, ph);
      sum += g;
      if (g > bestSum) { bestSum = g; bestP = period; bestPh = ph; }
    }
    if (k === 0) meanSum = sum / steps;
  }
  // how much the best grid stands out from grids at other phases (noise: hardly)
  const confidence = Math.max(0, Math.min(1, (bestSum / (meanSum || 1) - 1.5) / 2));
  const bpm = Math.round(60 / (bestP * hopSec) * 100) / 100;
  // the envelope rises at the end of the hop with the attack: shift back half a hop
  return { bpm, offsetMs: Math.max(0, Math.round((bestPh - 0.5) * hopSec * 1000)), confidence: Math.round(confidence * 100) / 100, strength: Math.round(bestSum / (meanSum || 1) * 1000) / 1000 };
}

/** [min, max] per bucket for drawing a waveform: Float32Array(buckets * 2) */
export function waveformPeaks(x, buckets) {
  const out = new Float32Array(buckets * 2);
  const per = x.length / buckets;
  for (let b = 0; b < buckets; b++) {
    let lo = 0, hi = 0;
    const a = Math.floor(b * per), e = Math.min(x.length, Math.floor((b + 1) * per));
    // long buckets: every few samples is plenty for a picture
    const step = Math.max(1, Math.floor((e - a) / 256));
    for (let i = a; i < e; i += step) { const v = x[i]; if (v < lo) lo = v; else if (v > hi) hi = v; }
    out[b * 2] = lo; out[b * 2 + 1] = hi;
  }
  return out;
}

// ------------------------------------------------------------------ loudness and sections
/**
 * The song's loudness ("level") and bass over time, one byte (0-255) per `stepMs`:
 * RMS per step on a log scale, spread so the song's quiet parts are near 0 and its
 * loud parts near 255 (5th → 98th percentile), with a fast attack and a ~150 ms
 * release, so lights following it move with the music without flicker.
 */
export function energyCurve(x, sampleRate, stepMs = 50) {
  const hop = Math.max(1, Math.round(sampleRate * stepMs / 1000));
  const n = Math.floor(x.length / hop);
  const lvl = new Float32Array(n), bass = new Float32Array(n), high = new Float32Array(n);
  const a = Math.exp(-2 * Math.PI * 150 / sampleRate), ah = Math.exp(-2 * Math.PI * 4000 / sampleRate);
  let lp = 0, lph = 0;
  for (let f = 0; f < n; f++) {
    let e = 0, eb = 0, eh = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) {
      const v = x[i]; lp = a * lp + (1 - a) * v; lph = ah * lph + (1 - ah) * v;
      const hp = v - lph;                                   // above ~4 kHz: hi-hats, cymbals, sleigh bells
      e += v * v; eb += lp * lp; eh += hp * hp;
    }
    lvl[f] = Math.log10(1e-6 + Math.sqrt(e / hop)); bass[f] = Math.log10(1e-6 + Math.sqrt(eb / hop)); high[f] = Math.log10(1e-6 + Math.sqrt(eh / hop));
  }
  const toBytes = arr => {
    const out = new Uint8Array(n);
    if (!n) return out;
    const s = Float32Array.from(arr).sort();
    const lo = s[Math.floor(n * 0.05)], hi = s[Math.min(n - 1, Math.floor(n * 0.98))];
    const span = Math.max(1e-3, hi - lo), rel = Math.exp(-stepMs / 150);
    let y = 0;
    for (let i = 0; i < n; i++) {
      const v = Math.min(1, Math.max(0, (arr[i] - lo) / span));
      y = v > y ? v : y * rel + v * (1 - rel);
      out[i] = Math.round(y * 255);
    }
    return out;
  };
  return { stepMs, level: toBytes(lvl), bass: toBytes(bass), high: toBytes(high) };
}

// ------------------------------------------------------------------ hits: the drums (and other attacks) the lights can follow
/**
 * Where the song's hits are, in three bands, plus its accents:
 *   kick  below ~150 Hz (kick drum, bass notes)
 *   snare 300 Hz - 3 kHz (snare, claps, piano and guitar attacks)
 *   hat   above ~5 kHz (hi-hats, shakers, sleigh bells)
 *   accent the strongest hits where the whole song jumps in loudness (crashes, drops), ≥ 2 s apart
 * Method: per band, the rise in log energy per ~10 ms hop; a hit is a local peak
 * above a moving threshold (the median rise around it + a margin), at least
 * `minGap` ms after the last. → { kick: [ms], snare: [ms], hat: [ms], accent: [ms] }
 */
export function findHits(x, sampleRate, { maxPerBand = 6000, bpm = null, offsetMs = 0 } = {}) {
  const hop = Math.max(32, Math.round(sampleRate * 0.01)), hopMs = hop / sampleRate * 1000;
  const n = Math.floor(x.length / hop);
  const out = { kick: [], snare: [], hat: [], accent: [] };
  if (n < 20) return out;
  const coef = hz => Math.exp(-2 * Math.PI * hz / sampleRate);
  const a150 = coef(150), a250 = coef(250), a2k = coef(2000), a6k = coef(6000);
  const eLow = new Float32Array(n), eMid = new Float32Array(n), eHigh = new Float32Array(n), eAll = new Float32Array(n);
  // two-pole low-passes (two one-poles in a row): bands that leak less into each other
  let l150 = 0, l150b = 0, l250 = 0, l250b = 0, l2k = 0, l2kb = 0, l6k = 0, l6kb = 0;
  for (let f = 0; f < n; f++) {
    let lo = 0, mi = 0, hi = 0, al = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) {
      const v = x[i];
      l150 = a150 * l150 + (1 - a150) * v; l150b = a150 * l150b + (1 - a150) * l150;
      l250 = a250 * l250 + (1 - a250) * v; l250b = a250 * l250b + (1 - a250) * l250;
      l2k = a2k * l2k + (1 - a2k) * v; l2kb = a2k * l2kb + (1 - a2k) * l2k;
      l6k = a6k * l6k + (1 - a6k) * v; l6kb = a6k * l6kb + (1 - a6k) * l6k;
      const m = l2kb - l250b, h = v - l6kb;
      lo += l150b * l150b; mi += m * m; hi += h * h; al += v * v;
    }
    eLow[f] = Math.log1p(2000 * lo / hop); eMid[f] = Math.log1p(2000 * mi / hop); eHigh[f] = Math.log1p(4000 * hi / hop); eAll[f] = Math.log1p(1000 * al / hop);
  }
  const rise = e => { const r = new Float32Array(n); for (let f = 2; f < n; f++) r[f] = Math.max(0, e[f] - Math.min(e[f - 1], e[f - 2])); return r; };
  const median = (arr, a, b) => { const s = Array.from(arr.subarray(Math.max(0, a), Math.min(arr.length, b))).sort((p, q) => p - q); return s.length ? s[s.length >> 1] : 0; };
  const pick = (r, { minGapMs, k = 1.4, floor }) => {
    const times = [], win = Math.round(400 / hopMs), gap = Math.round(minGapMs / hopMs);
    let maxR = 0; for (let f = 0; f < n; f++) if (r[f] > maxR) maxR = r[f];
    const abs = Math.max(floor, maxR * 0.08);
    let last = -1e9, med = 0;
    for (let f = 2; f < n - 1; f++) {
      if (f % 8 === 2) med = median(r, f - win, f + win);
      const v = r[f];
      if (v < abs || v < med * 2 + k * 0.05 || v < r[f - 1] || v < r[f + 1]) continue;
      if (f - last < gap) continue;
      times.push({ f, v }); last = f;
      if (times.length >= maxPerBand) break;
    }
    return times;
  };
  const rl = rise(eLow), rm = rise(eMid), rh = rise(eHigh), ra = rise(eAll);
  // each band against its own typical rise, so a hit counts in the band that clearly leads at that moment
  // (a snare's noise also rises in the bass a little, a kick's click a little in the mids)
  const p90 = r => { const s2 = Array.from(r).filter(v => v > 0).sort((p, q) => p - q); return s2.length ? s2[Math.floor(s2.length * 0.9)] || 1e-3 : 1e-3; };
  const nl = p90(rl), nm = p90(rm), nh = p90(rh);
  const near = (r, f) => Math.max(r[f - 1] || 0, r[f], r[f + 1] || 0);
  // lead(…, [other, its norm, how much bigger it may be])
  const lead = (p, mine, others) => p.filter(({ f }) => others.every(([r, nn, k]) => near(r, f) / nn < k * (near(mine[0], f) / mine[1])));
  const kicks = lead(pick(rl, { minGapMs: 120, floor: 0.08 }), [rl, nl], [[rm, nm, 1.5]]);
  const snares = lead(pick(rm, { minGapMs: 100, floor: 0.08 }), [rm, nm], [[rl, nl, 0.8], [rh, nh, 1.5]]);   // a snare's noise is bright too: hats may lead it a little
  const hats = pick(rh, { minGapMs: 60, floor: 0.05 });
  const ms = f => Math.round(f * hopMs);
  if (bpm > 0) {
    // On the beat grid: for each beat (and half beat, for hats), is there clearly a hit in that band? Judged against the
    // band's typical strength on beats across the song. Busy mixes fool free hit-picking; lights want hits in time.
    const step = 60000 / bpm, strength = (r, t) => { let m = 0; for (let f = Math.max(0, Math.floor((t - 50) / hopMs)), e = Math.min(n - 1, Math.ceil((t + 70) / hopMs)); f <= e; f++) m = Math.max(m, r[f]); return m; };
    const grid = [];
    for (let k = Math.max(0, Math.ceil(-offsetMs / step)); offsetMs + k * step < n * hopMs - 50; k++) grid.push(offsetMs + k * step);
    // the background: how much each band rises between the beats (the 16ths, where drums rarely land), around each beat
    const between = r => grid.map(t => Math.max(strength(r, t + step / 4), 1e-4));
    const local = (bg, i, w = 8) => { const v = bg.slice(Math.max(0, i - w), i + w + 1).sort((a, b) => a - b); return v[v.length >> 1] || 1e-3; };
    const bl = between(rl), bm = between(rm), bh = between(rh);
    // each band's typical strength on the beats: what "which band leads" is measured against
    const onBeats = r => { const v = grid.map(t => strength(r, t)).sort((p, q) => p - q); return v[Math.floor(v.length * 0.5)] || 1e-3; };
    const gl = onBeats(rl), gm = onBeats(rm);
    grid.forEach((t, i) => {
      // is there a hit (against the background), and which band leads (against each band's typical hit size)?
      const sl = strength(rl, t), sm = strength(rm, t), L = sl / local(bl, i), M = sm / local(bm, i), Lr = sl / gl, Mr = sm / gm;
      // a kick may come with a note (the bass close to the mids); a snare must lead in the mids
      if (L >= 1.8 && Lr >= 0.8 * Mr) out.kick.push(Math.round(t));
      if (M >= 1.8 && Mr > 1.25 * Lr) out.snare.push(Math.round(t));
      for (const tt of [t, t + step / 2]) if (strength(rh, tt) / local(bh, i) >= 1.6) out.hat.push(Math.round(tt));
    });
    for (const k of ["kick", "snare", "hat"]) out[k] = out[k].slice(0, maxPerBand);
  } else {
    out.kick = kicks.map(p => ms(p.f));
    out.snare = snares.map(p => ms(p.f));
    out.hat = hats.map(p => ms(p.f));
  }
  // accents: the loudest jumps of the whole song against the 2 s before them
  // accents: a strong hit where the song stays louder after it (the next second against the 2 s before): drops, crashes into a chorus
  const cand = [];
  const back = Math.round(2000 / hopMs), fwd = Math.round(1000 / hopMs);
  const csum = new Float64Array(n + 1); for (let f = 0; f < n; f++) csum[f + 1] = csum[f] + eAll[f];
  const avg = (a, b) => (csum[Math.min(n, b)] - csum[Math.max(0, a)]) / Math.max(1, Math.min(n, b) - Math.max(0, a));
  for (let f = back; f < n - fwd; f++) {
    if (ra[f] < ra[f - 1] || ra[f] < ra[f + 1] || ra[f] < 0.1) continue;
    const jump = avg(f, f + fwd) - avg(f - back, f - 2);
    if (jump > 0.25) cand.push({ f, v: jump });
  }
  cand.sort((p, q) => q.v - p.v);
  const acc = [], top = cand[0]?.v || 0;
  for (const c of cand) {
    if (c.v < top * 0.6 || acc.length >= Math.max(3, Math.round(n * hopMs / 30000))) break;   // only the ones that stand out
    if (acc.every(a => Math.abs(a - c.f) * hopMs >= 2000)) acc.push(c.f);
  }
  out.accent = acc.sort((p, q) => p - q).map(ms);
  return out;
}

/** which beat of the grid is the first of a bar (0-3): the one with the strongest kicks (and its third beat, half as much) */
export function findDownbeat(kicks, bpm, offsetMs) {
  if (!(bpm > 0) || !kicks?.length) return 0;
  const step = 60000 / bpm, score = [0, 0, 0, 0];
  for (const t of kicks) {
    const k = Math.round((t - offsetMs) / step);
    if (k < 0 || Math.abs(t - (offsetMs + k * step)) > step * 0.18) continue;
    score[k % 4] += 1; score[(k + 2) % 4] += 0.5;
  }
  let best = 0; for (let p = 1; p < 4; p++) if (score[p] > score[best] + 0.5) best = p;
  return best;
}

/**
 * Song sections from the loudness: the song cut into blocks of 4 bars (on the
 * beat grid; 8 s blocks without one), a new section where a block's loudness
 * jumps (at least 2 blocks apart), named by how loud each section is compared
 * with the rest: Intro / Verse / Build / Chorus / Break / Outro.
 * level: bytes per stepMs (energyCurve). → [{ at, name, energy (0-1) }]
 */
export function findSections(level, stepMs, { bpm = null, offsetMs = 0, durationMs }) {
  const block = bpm ? (60000 / bpm) * 16 : 8000;
  const start0 = bpm ? offsetMs % block : 0;
  const starts = [0];
  for (let t = start0 > 1000 ? start0 : start0 + block; t < durationMs - block / 2; t += block) starts.push(Math.round(t));
  const mean = (a, b) => {
    const i0 = Math.floor(a / stepMs), i1 = Math.min(level.length, Math.ceil(b / stepMs));
    let s = 0, c = 0;
    for (let i = i0; i < i1; i++) { s += level[i]; c++; }
    return c ? s / c / 255 : 0;
  };
  const E = starts.map((s, i) => mean(s, starts[i + 1] ?? durationMs));
  const cuts = [0];
  for (let i = 1; i < E.length; i++) {
    const jump = Math.abs(E[i] - E[i - 1]);
    const prev = cuts.at(-1);
    if (jump > 0.1 && i - prev >= 2) cuts.push(i);
    else if (jump > 0.1 && i - prev === 1 && prev > 0 && Math.abs(E[i] - E[prev - 1]) > jump) cuts[cuts.length - 1] = i;   // a short dip: keep the stronger cut
  }
  const secs = cuts.map((ci, k) => {
    const from = starts[ci], to = cuts[k + 1] !== undefined ? starts[cuts[k + 1]] : durationMs;
    return { at: from, energy: mean(from, to) };
  });
  if (!secs.length) return [];
  const sorted = secs.map(s => s.energy).sort((a, b) => a - b);
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const hi = q(0.67), lo = q(0.34);
  const count = {};
  const named = secs.map((s, i) => {
    let name;
    const next = secs[i + 1];
    if (i === 0 && secs.length > 1 && s.energy <= hi) name = "Intro";
    else if (i === secs.length - 1 && secs.length > 2 && s.energy < hi) name = "Outro";
    else if (s.energy >= hi) name = "Chorus";
    else if (next && next.energy >= hi && s.energy > lo) name = "Build";
    else if (i > 0 && s.energy < lo && secs[i - 1].energy >= hi) name = "Break";
    else name = "Verse";
    return { ...s, name };
  });
  for (const s of named) { count[s.name] = (count[s.name] || 0) + 1; }
  const seen = {};
  return named.map(s => {
    if (count[s.name] > 1 && s.name !== "Intro" && s.name !== "Outro") { seen[s.name] = (seen[s.name] || 0) + 1; return { ...s, name: `${s.name} ${seen[s.name]}`, energy: Math.round(s.energy * 100) / 100 }; }
    return { ...s, energy: Math.round(s.energy * 100) / 100 };
  });
}

// ------------------------------------------------------------------ separated instruments (www/js/stems.js)
/** RMS in dB per step (for comparing a track with the whole song) */
export function rmsDb(x, sampleRate, stepMs = 50) {
  const hop = Math.max(1, Math.round(sampleRate * stepMs / 1000)), n = Math.floor(x.length / hop), out = new Float32Array(n);
  for (let f = 0; f < n; f++) { let e = 0; for (let i = f * hop, end = i + hop; i < end; i++) e += x[i] * x[i]; out[f] = 10 * Math.log10(1e-10 + e / hop); }
  return out;
}
const pct = (a, p) => { const s = Float32Array.from(a).sort(); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : -100; };
/** the song's loud level (dB): what each instrument is measured against */
export const loudDb = (x, sampleRate) => pct(rmsDb(x, sampleRate), 0.95);

/**
 * A separated instrument's loudness, one byte per step: 255 when it plays as loud as it gets in the song,
 * 0 at 30 dB below that. An instrument that's barely there at all (its loud level 30 dB under the song's)
 * is silent: { level: Uint8Array, present: bool }. Fast attack, ~150 ms release (as energyCurve).
 */
export function stemLevel(x, sampleRate, songDb, stepMs = 50) {
  const db = rmsDb(x, sampleRate, stepMs), n = db.length, out = new Uint8Array(n);
  const own = pct(db, 0.95), present = own > songDb - 30;
  if (!present) return { level: out, present };
  const top = own, floor = own - 30, rel = Math.exp(-stepMs / 150);
  let y = 0;
  for (let i = 0; i < n; i++) {
    const v = Math.min(1, Math.max(0, (db[i] - floor) / (top - floor)));
    y = v > y ? v : y * rel + v * (1 - rel);
    out[i] = Math.round(y * 255);
  }
  return { level: out, present };
}

/** where notes start in a clean track (a separated instrument): rises in loudness, ≥ minGapMs apart → [ms] */
export function findOnsets(x, sampleRate, { minGapMs = 90, max = 8000 } = {}) {
  const hop = Math.max(32, Math.round(sampleRate * 0.01)), hopMs = hop / sampleRate * 1000, n = Math.floor(x.length / hop);
  if (n < 10) return [];
  const e = new Float32Array(n);
  for (let f = 0; f < n; f++) { let s = 0; for (let i = f * hop, end = i + hop; i < end; i++) s += x[i] * x[i]; e[f] = Math.log1p(2000 * s / hop); }
  const r = new Float32Array(n);
  for (let f = 2; f < n; f++) r[f] = Math.max(0, e[f] - Math.min(e[f - 1], e[f - 2]));
  let maxR = 0; for (const v of r) if (v > maxR) maxR = v;
  const win = Math.round(300 / hopMs), gap = Math.round(minGapMs / hopMs), out = [];
  let last = -1e9, med = 0;
  for (let f = 2; f < n - 1; f++) {
    if (f % 8 === 2) { const s = Array.from(r.subarray(Math.max(0, f - win), Math.min(n, f + win))).sort((a, b) => a - b); med = s[s.length >> 1] || 0; }
    const v = r[f];
    if (v < maxR * 0.12 || v < med * 2.5 + 0.02 || v < r[f - 1] || v < r[f + 1] || f - last < gap) continue;
    out.push(Math.round(f * hopMs)); last = f;
    if (out.length >= max) break;
  }
  return out;
}

/**
 * The pitch of a voice (the separated vocals) every stepMs: a MIDI note number per step, 0 where there's
 * no clear pitch. YIN (de Cheveigné & Kawahara) on the track at ~11 kHz, 80-1000 Hz. → { notes: Uint8Array, lo, hi }
 * (lo / hi: the voice's range in the song, 5th-95th percentile, for mapping notes to colors)
 */
export function findPitch(x, sampleRate, { stepMs = 50, fmin = 80, fmax = 1000 } = {}) {
  const dec = Math.max(1, Math.round(sampleRate / 11025)), rate = sampleRate / dec;
  const m = Math.floor(x.length / dec), y = new Float32Array(m);
  for (let i = 0; i < m; i++) { let s = 0; for (let k = 0; k < dec; k++) s += x[i * dec + k]; y[i] = s / dec; }
  const hop = Math.round(rate * stepMs / 1000), W = 512, maxLag = Math.min(W - 1, Math.ceil(rate / fmin)), minLag = Math.floor(rate / fmax);
  const frames = Math.floor(m / hop), notes = new Uint8Array(frames), d = new Float32Array(maxLag + 1);
  let quiet = 0; { let e = 0; for (let i = 0; i < m; i++) e += y[i] * y[i]; quiet = (e / Math.max(1, m)) * 0.05; }
  for (let f = 0; f < frames; f++) {
    const a = f * hop;
    if (a + W + maxLag >= m) break;
    let en = 0; for (let i = 0; i < W; i++) en += y[a + i] * y[a + i];
    if (en / W < quiet) continue;                                   // too quiet to be singing
    d[0] = 0;
    let run = 0, best = -1;
    for (let tau = 1; tau <= maxLag; tau++) {
      let s = 0; for (let i = 0; i < W; i++) { const v = y[a + i] - y[a + i + tau]; s += v * v; }
      run += s; d[tau] = s * tau / (run || 1);                      // cumulative mean normalized difference
      if (best < 0 && tau >= minLag && d[tau] < 0.15 && tau > 1) {
        while (tau + 1 <= maxLag) { let s2 = 0; for (let i = 0; i < W; i++) { const v = y[a + i] - y[a + i + tau + 1]; s2 += v * v; } const dn = s2 * (tau + 1) / (run + s2); if (dn >= d[tau]) break; tau++; run += s2; d[tau] = dn; }
        best = tau; break;
      }
    }
    if (best > 0) { const f0 = rate / best; notes[f] = Math.max(1, Math.min(127, Math.round(69 + 12 * Math.log2(f0 / 440)))); }
  }
  const voiced = Array.from(notes).filter(v => v > 0).sort((p, q) => p - q);
  return { notes, lo: voiced.length ? voiced[Math.floor(voiced.length * 0.05)] : 48, hi: voiced.length ? voiced[Math.floor(voiced.length * 0.95)] : 72 };
}

/**
 * Notes from an instrument's note starts (findOnsets, ms) and its pitch track (findPitch: MIDI per step, 0 = no
 * pitch): each start with the pitch it settles on (the median over 20-160 ms after it) and how long that pitch
 * holds (within a semitone, until the next start). Starts with no pitch (a breath, a strum's noise) are left out.
 * → [[ms, midi, durMs], …]
 */
export function notesFrom(onsets, pitch, stepMs = 50, { maxMs = 4000, minMs = 80 } = {}) {
  const out = [];
  for (let k = 0; k < onsets.length; k++) {
    const at = onsets[k], next = onsets[k + 1] ?? Infinity;
    const a = Math.floor((at + 20) / stepMs), b = Math.min(pitch.length - 1, Math.floor((at + 160) / stepMs));
    const vs = [];
    for (let i = a; i <= b; i++) if (pitch[i]) vs.push(pitch[i]);
    if (!vs.length) continue;
    vs.sort((x, y) => x - y);
    const midi = vs[vs.length >> 1];
    let end = b, miss = 0;
    for (let i = b + 1; i < pitch.length && i * stepMs < next && i * stepMs - at < maxMs; i++) {
      if (pitch[i] && Math.abs(pitch[i] - midi) <= 1) { end = i; miss = 0; } else if (++miss > 2) break;
    }
    const dur = Math.max(minMs, Math.min(next - at, (end + 1) * stepMs - at, maxMs));
    out.push([Math.round(at), midi, Math.round(dur)]);
  }
  return out;
}

/**
 * The song's chords, beat by beat: how strong each of the 12 notes is (Goertzel filters on MIDI 40-88, a Hann
 * window over the beat), matched against the 24 major and minor triads; a chord must hold two beats to count
 * (no flicker), quiet beats keep the chord before. Needs the beat grid.
 * → [[ms, root 0-11 (C = 0), 0 major | 1 minor], …] where the chord changes
 */
export function findChords(x, sampleRate, { bpm, offsetMs = 0, maxSeconds = 1800 } = {}) {
  if (!(bpm > 0)) return [];
  const dec = Math.max(1, Math.round(sampleRate / 11025)), rate = sampleRate / dec;
  const m = Math.min(Math.floor(x.length / dec), Math.floor(maxSeconds * rate)), y = new Float32Array(m);
  for (let i = 0; i < m; i++) { let s = 0; for (let k = 0; k < dec; k++) s += x[i * dec + k]; y[i] = s / dec; }
  const beat = 60000 / bpm, N = Math.min(4096, Math.floor(rate * beat / 1000)), win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  const coef = [];
  for (let n = 40; n <= 88; n++) { const f = 440 * 2 ** ((n - 69) / 12); coef.push([n % 12, 2 * Math.cos(2 * Math.PI * f / rate)]); }
  const first = ((offsetMs % beat) + beat) % beat, beats = [];
  let loud = 0;
  for (let t = first; (t / 1000) * rate + N < m; t += beat) {
    const a = Math.floor((t / 1000) * rate), chroma = new Float32Array(12);
    let en = 0;
    for (let i = 0; i < N; i++) en += y[a + i] * y[a + i];
    for (const [pc, c] of coef) {
      let s1 = 0, s2 = 0;
      for (let i = 0; i < N; i++) { const s0 = y[a + i] * win[i] + c * s1 - s2; s2 = s1; s1 = s0; }
      chroma[pc] += Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2));
    }
    beats.push({ t, chroma, en });
    loud = Math.max(loud, en);
  }
  // each beat's best triad: root, third (major 4 / minor 3 semitones up), fifth; the other notes count against it
  const best = beats.map(b => {
    const sum = b.chroma.reduce((s, v) => s + v, 0);
    if (b.en < loud * 0.01 || !sum) return null;
    let top = null;
    for (let r = 0; r < 12; r++) for (const q of [0, 1]) {
      const third = (r + (q ? 3 : 4)) % 12, fifth = (r + 7) % 12;
      const score = (b.chroma[r] + b.chroma[third] * 0.9 + b.chroma[fifth] * 0.8) / sum - 0.08 * q;
      if (!top || score > top.score) top = { r, q, score };
    }
    return top;
  });
  // smooth: a beat takes the chord most of its neighbours (±1 beat) have
  const key = i => best[i] ? best[i].r * 2 + best[i].q : -1;
  const sm = best.map((_, i) => { const c = [key(i - 1), key(i), key(i), key(i + 1)].filter(v => v >= 0); if (!c.length) return -1; const n = new Map(); for (const v of c) n.set(v, (n.get(v) || 0) + 1); return [...n].sort((p, q) => q[1] - p[1])[0][0]; });
  const out = [];
  let cur = -1;
  for (let i = 0; i < sm.length; i++) {
    const v = sm[i];
    if (v < 0 || v === cur) continue;
    if (i + 1 < sm.length && sm[i + 1] !== v && cur >= 0) continue;     // must hold two beats
    cur = v;
    out.push([Math.round(beats[i].t), v >> 1, v & 1]);
  }
  return out;
}
