// Frame sources for LayoutView: the controller's real live view (WebSocket) and
// a local preview rendered with the WLED wasm engine (or a small JS fallback).
//
//   const live = new LiveSource("c_k3j9", { onFrame: rgb => view.setFrame(id, rgb, n), onStatus: (s, detail) => … });
//   live.start(); live.stop();
//   const prev = new PreviewSource("c_k3j9", { ledCount: 300, onFrame, onStatus });
//   await prev.start(); prev.setOverride({ fx: 9, pal: 0 }) / prev.setOverride(null); prev.stop();
//
// Statuses: "connecting" | "live" | "elsewhere" (WLED streams its live view to one
// client at a time) | "offline" | "stopped" | "preview" | "engine-fallback".

const wsUrl = id => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/c/${encodeURIComponent(id)}/ws`;

export class LiveSource {
  constructor(controllerId, { onFrame = () => {}, onStatus = () => {}, onState = () => {}, url = null } = {}) {
    this.id = controllerId; this.onFrame = onFrame; this.onStatus = onStatus; this.onState = onState;
    this.url = url || wsUrl(controllerId);
    this.ws = null; this.status = "stopped"; this.running = false;
    this.lastMsg = 0; this.lastFrame = 0; this.lastProbe = 0; this.fails = 0;
    this._timer = 0; this._retry = 0;
    this._vis = () => { if (!this.running) return; if (document.hidden) this._drop(); else this._connect(); };
  }
  _set(s, detail = "") { if (s !== this.status || detail !== this.detail) { this.status = s; this.detail = detail; try { this.onStatus(s, detail); } catch {} } }
  start() {
    if (this.running) return;
    this.running = true;
    document.addEventListener("visibilitychange", this._vis);
    this._connect();
    this._timer = setInterval(() => this._watchdog(), 3000);
  }
  stop() {
    this.running = false;
    clearInterval(this._timer); clearTimeout(this._retry);
    document.removeEventListener("visibilitychange", this._vis);
    this._drop();
    this._set("stopped");
  }
  _drop() { const ws = this.ws; this.ws = null; if (ws) { ws.onclose = ws.onmessage = ws.onerror = null; try { ws.send?.('{"lv":false}'); } catch {} try { ws.close(); } catch {} } }
  _connect() {
    if (!this.running || this.ws || document.hidden) return;
    clearTimeout(this._retry);
    let ws;
    try { ws = new WebSocket(this.url); } catch { this._schedule(); return; }
    this.ws = ws; ws.binaryType = "arraybuffer";
    const opened = performance.now();
    this.lastMsg = this.lastFrame = opened;
    this._set("connecting");
    ws.onopen = () => { if (this.ws !== ws) return; this.fails = 0; ws.send('{"lv":true}'); };
    ws.onmessage = ev => {
      if (this.ws !== ws) return;
      this.lastMsg = performance.now();
      if (typeof ev.data === "string") {
        let d; try { d = JSON.parse(ev.data); } catch { return; }
        if (d.state || d.info) { try { this.onState(d.state || null, d.info || null); } catch {} }
        if (d.info && performance.now() - this.lastFrame > 6000) {
          // frames stopped but the socket answers: another device took the live view.
          if ((d.info.ws ?? 0) <= 1) this.take(); else this._set("elsewhere", "Live view is open on another device");
        }
        return;
      }
      const b = new Uint8Array(ev.data);
      if (b.length < 2 || b[0] !== 76) return;            // 'L'
      this.lastFrame = performance.now();
      if (this.status !== "live") this._set("live");
      try { this.onFrame(b.subarray(b[1] === 2 ? 4 : 2)); } catch (e) { console.warn(e); }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      const longLived = performance.now() - opened > 60000;
      if (!longLived) { this.fails++; this._set("offline", "Can't reach the controller"); }
      this._schedule(longLived ? 0 : Math.min(15000, 1500 * 2 ** Math.min(this.fails, 4)));
    };
  }
  _schedule(ms = 3000) { clearTimeout(this._retry); if (this.running) this._retry = setTimeout(() => this._connect(), ms); }
  /** Ask for the live view again (after another device had it). */
  take() { if (this.ws?.readyState === 1) { this.ws.send('{"lv":true}'); this.lastFrame = performance.now(); this._set("connecting"); } else this._connect(); }
  _watchdog() {
    if (!this.running || document.hidden || !this.ws || this.ws.readyState !== 1) return;
    const now = performance.now();
    if (now - this.lastMsg > 15000) { this._drop(); this._connect(); return; }
    if (now - this.lastFrame > 6000 && now - this.lastProbe > (this.status === "elsewhere" ? 10000 : 5000)) {
      this.lastProbe = now; try { this.ws.send('{"v":true}'); } catch {}
    }
  }
}

// ---------------------------------------------------------------- engine
let enginePromise = null;
/** The wasm engine module ({ createEngine }) or null when it isn't available. */
export function loadEngine() {
  if (!enginePromise) enginePromise = import(new URL("../../engine/wled-engine.js", import.meta.url).href)
    .then(m => (typeof m.createEngine === "function" ? m : null))
    .catch(() => null);
  return enginePromise;
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`${r.status}`);
  return r.json();
}

export const DEFAULT_PREVIEW_STATE = { on: true, bri: 200, seg: [{ id: 0, fx: 9, sx: 128, ix: 128, pal: 0, col: [[255, 170, 60], [0, 0, 0], [0, 0, 0]] }] };

export class PreviewSource {
  constructor(controllerId, { ledCount = 0, onFrame = () => {}, onStatus = () => {}, fps = 60 } = {}) {   // redraws; the effects step at WLED's 42 fps inside the engine
    this.id = controllerId; this.ledCount = ledCount; this.onFrame = onFrame; this.onStatus = onStatus;
    this.fps = fps; this.engine = null; this.state = null; this.override = null; this.running = false;
    this.fxMap = null; this._raf = 0; this._last = 0; this.status = "stopped";
  }
  _set(s, d = "") { this.status = s; this.detail = d; try { this.onStatus(s, d); } catch {} }
  async start() {
    this.running = true;
    this._set("connecting");
    let info = null;
    try {
      const j = await getJSON(`/c/${encodeURIComponent(this.id)}/json`);
      this.state = j.state || null; info = j.info || null;
      if (Array.isArray(j.effects)) this.ctrlEffects = j.effects;
    } catch {
      try { this.state = await getJSON(`/c/${encodeURIComponent(this.id)}/json/state`); } catch { this.state = null; }
    }
    if (!this.running) return;
    if (info?.leds?.count) this.ledCount = Math.max(this.ledCount, info.leds.count);
    if (!this.ledCount) this.ledCount = 50;
    const mod = await loadEngine();
    if (!this.running) return;
    await this._makeEngine(mod);
    if (!this.running) return;
    this._set(this.engine?.fallback ? "engine-fallback" : "preview", this.state ? "" : "Controller offline — showing a sample effect");
    this._loop();
  }
  // The old engine keeps rendering until the new one is ready (instantiating wasm takes a
  // frame or more; a null engine meanwhile made the render loop throw and stop the preview).
  // Overlapping calls (quick effect changes, state updates): only the newest one is kept.
  async _makeEngine(mod = null) {
    const gen = (this._gen = (this._gen || 0) + 1);
    mod = mod || (await loadEngine());
    let eng = null;
    if (mod) { try { eng = await mod.createEngine({ ledCount: this.ledCount }); } catch (e) { console.warn("engine", e); } }
    if (!eng) eng = createFallbackEngine(this.ledCount);
    if (gen !== this._gen || !this.running) { try { eng.destroy?.(); } catch {} return; }
    const old = this.engine;
    this.engine = eng;
    this._applyState();
    if (old && old !== eng) { try { old.destroy?.(); } catch {} }
  }
  _applyState() {
    const st = this.override ? overrideState(this.override, this.ledCount) : this._mapState(this.state) || DEFAULT_PREVIEW_STATE;
    try { this.engine.setState(st); } catch (e) { console.warn("engine setState", e); }
  }
  /** WLED versions differ: map the controller's effect ids to the engine's by name. */
  _mapState(st) {
    if (!st) return null;
    const names = this.ctrlEffects, eng = this.engine?.effects;
    if (!names || !eng || !Array.isArray(st.seg)) return st;
    const idx = new Map(eng.map((n, i) => [n, i]));
    return { ...st, seg: st.seg.map(s => (s.fx != null && names[s.fx] && idx.has(names[s.fx]) ? { ...s, fx: idx.get(names[s.fx]) } : s)) };
  }
  /** The controller's state changed (from its websocket). */
  updateState(st) { if (!st) return; this.state = { ...(this.state || {}), ...st }; if (!this.override) this._makeEngine(); }
  /** Preview something without touching the lights: { fx, pal, sx, ix, col, segments? } or null for the controller's state. */
  async setOverride(o) { this.override = o; if (this.engine) await this._makeEngine(); }
  get effects() { return this.engine?.effects || []; }
  get palettes() { return this.engine?.palettes || []; }
  _loop() {
    cancelAnimationFrame(this._raf);
    const tick = ts => {
      if (!this.running) return;
      this._raf = requestAnimationFrame(tick);
      if (document.hidden || !this.engine || ts - this._last < 1000 / this.fps - 2) return;
      this._last = ts;
      try { this.onFrame(this.engine.render(performance.now()), this.ledCount); } catch (e) { console.warn("render", e); this.stop(); this._set("offline", "Preview failed"); }
    };
    this._raf = requestAnimationFrame(tick);
  }
  stop() { this.running = false; this._gen = (this._gen || 0) + 1; cancelAnimationFrame(this._raf); try { this.engine?.destroy?.(); } catch {} this.engine = null; this._set("stopped"); }
}

function overrideState(o, n) {
  const col = o.col || [[255, 170, 60], [40, 90, 255], [0, 0, 0]];
  const base = { fx: o.fx ?? 0, pal: o.pal ?? 0, sx: o.sx ?? 128, ix: o.ix ?? 128, col, on: true, bri: 255 };
  let seg;
  if (o.segments?.length) seg = o.segments.map((s, id) => ({ id, start: s.start, stop: s.stop, ...base }));
  else seg = [{ id: 0, start: 0, stop: n, ...base }];
  for (let id = seg.length; id < 32; id++) seg.push({ id, stop: 0 });
  return { on: true, bri: o.bri ?? 220, transition: 0, seg };
}

// ---------------------------------------------------------------- fallback
// A handful of WLED-like effects in plain JS, used when the wasm engine isn't
// there (it's optional). Same surface as createEngine's engine.
const FALLBACK_FX = ["Solid", "Blink", "Breathe", "Wipe", "Wipe Random", "Random Colors", "Sweep", "Dynamic", "Colorloop", "Rainbow", "Scan", "Scan Dual", "Fade", "Theater", "Theater Rainbow", "Running", "Saw", "Twinkle"];
function hsv(h, s = 1, v = 1) {
  h = ((h % 1) + 1) % 1; const i = Math.floor(h * 6), f = h * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
  return [r * 255, g * 255, b * 255];
}
export function createFallbackEngine(ledCount) {
  let n = ledCount, st = { on: true, bri: 200, seg: [] };
  const segs = () => (st.seg || []).filter(s => s && (s.stop ?? n) > (s.start ?? 0) && s.on !== false);
  return {
    fallback: true, effects: FALLBACK_FX, palettes: ["Default"], fxdata: [], version: "js-fallback",
    setLedCount(c) { n = c; },
    setState(s) {
      if (!s) return;
      st = { ...st, ...s };
      if (Array.isArray(s.seg)) {
        const map = new Map((st._segs || []).map(x => [x.id, x]));
        s.seg.forEach((x, i) => { const id = x.id ?? i; if (x.stop === 0) map.delete(id); else map.set(id, { ...(map.get(id) || { start: 0, stop: n }), ...x, id }); });
        st._segs = [...map.values()];
      }
      st.seg = st._segs || [];
    },
    render(now) {
      const out = new Uint8Array(n * 3), t = now / 1000;
      if (st.on === false) return out;
      const gb = (st.bri ?? 255) / 255;
      for (const s of segs()) {
        const a = Math.max(0, s.start ?? 0), b = Math.min(n, s.stop ?? n), L = Math.max(1, b - a);
        const fx = s.fx ?? 0, sp = 0.25 + ((s.sx ?? 128) / 255) * 2, c1 = s.col?.[0] || [255, 170, 60], c2 = s.col?.[1] || [0, 0, 0];
        const sb = (s.bri ?? 255) / 255;
        for (let p = a; p < b; p++) {
          const x = (p - a) / L;
          let c;
          switch (fx) {
            case 1: c = Math.floor(t * sp * 2) % 2 ? c1 : c2; break;
            case 2: { const k = 0.15 + 0.85 * (0.5 + 0.5 * Math.sin(t * sp * 2)); c = c1.map(v => v * k); break; }
            case 3: c = x < (t * sp * 0.4) % 1 ? c1 : c2; break;
            case 8: c = hsv(t * sp * 0.1); break;
            case 9: case 14: c = hsv(x - t * sp * 0.2); break;
            case 10: case 11: c = Math.abs(x - (0.5 + 0.5 * Math.sin(t * sp))) < 0.04 ? c1 : c2; break;
            case 13: c = (p + Math.floor(t * sp * 8)) % 3 === 0 ? c1 : c2; break;
            case 15: case 16: { const k = 0.5 + 0.5 * Math.sin((x * 8 - t * sp) * Math.PI * 2); c = c1.map(v => v * k); break; }
            case 17: { const h = Math.sin(p * 12.9898 + Math.floor(t * sp * 3 + p * 0.37) * 78.233) * 43758.5453; c = h - Math.floor(h) > 0.75 ? c1 : c2; break; }
            case 0: c = c1; break;
            default: c = hsv(x * 2 - t * sp * 0.2);
          }
          const k = gb * sb;
          out[p * 3] = c[0] * k; out[p * 3 + 1] = c[1] * k; out[p * 3 + 2] = c[2] * k;
        }
      }
      return out;
    },
    paletteColors() { return [[255, 0, 0], [0, 255, 0], [0, 0, 255]]; },
    destroy() {},
  };
}
