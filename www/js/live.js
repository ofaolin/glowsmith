// Live view of a controller over its WebSocket (/c/:id/ws through the server).
//
//   const link = new LiveLink(wsUrl, { onFrame(rgbBytes), onState(wledState, info), onMode(mode) });
//   link.start(); link.stop(); link.take();   // take = ask for the live view even if another device has it
//   modes: "idle" | "connecting" | "live" | "elsewhere" | "error"
//
// WLED streams its live view to one device at a time (whoever asked last). A
// LiveLink never grabs it from someone else on its own: on connect it asks how
// many clients are connected ({"v":true} → info.ws) and only requests frames
// ({"lv":true}) when it's alone; otherwise it reports "elsewhere" and checks
// again every 10 s, taking over once the other viewer has left.
//
// onFrame gets each frame whose bytes differ from the previous one (WLED keeps sending a
// static effect's unchanged frame at the same rate; nobody needs to redraw it).
//
//   drawStrip(canvas, rgbBytes | [[r,g,b]...], { gap })  — rAF-friendly strip painter

const MAX_ACTIVE = 6;
const active = new Set();
/** The same LED bytes as last time? (frames are a few hundred bytes: a full compare is cheaper than a redraw) */
export function sameFrame(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
const waiting = new Set();          // wanted, but MAX_ACTIVE sockets are already open: started when one stops

export class LiveLink {
  constructor(url, { onFrame, onState, onMode } = {}) {
    this.url = url; this.onFrame = onFrame; this.onState = onState; this.onMode = onMode;
    this.ws = null; this.mode = "idle"; this.want = false; this.lastMsg = 0; this.lastFrame = 0; this.lastProbe = 0; this.failures = 0;
    this.timer = 0; this.tick = 0; this.qTimer = 0; this.lvAsked = false; this.last = null;   // last = the frame bytes last handed out
  }
  setMode(m) { if (m !== this.mode) { this.mode = m; this.onMode?.(m); } }
  start() {
    if (this.want || waiting.has(this)) return;
    if (active.size >= MAX_ACTIVE) { waiting.add(this); this.setMode("idle"); return; }
    this.want = true; this.failures = 0; active.add(this); this.connect();
    this.tick = setInterval(() => this.watch(), 3000);
  }
  stop() {
    if (waiting.delete(this)) return;
    if (!this.want) return;
    this.want = false; active.delete(this); clearInterval(this.tick); clearTimeout(this.timer);
    this.drop(); this.setMode("idle");
    // a socket is free: start the longest-waiting link
    const next = waiting.values().next().value;
    if (next) { waiting.delete(next); next.start(); }
  }
  take() { this.send({ lv: true }); this.lvAsked = true; this.lastFrame = performance.now(); this.setMode("live"); }
  send(o) { try { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(o)); } catch {} }
  drop() { clearTimeout(this.qTimer); this.qTimer = 0; this.last = null; const w = this.ws; this.ws = null; if (w) { w.onclose = w.onmessage = w.onerror = null; try { if (w.readyState === 1 && this.lvAsked) w.send('{"lv":false}'); w.close(); } catch {} } this.lvAsked = false; }
  connect() {
    if (!this.want) return;
    this.drop(); this.setMode("connecting");
    let ws; try { ws = new WebSocket(this.url); } catch { return this.retry(); }
    this.ws = ws; ws.binaryType = "arraybuffer";
    const opened = performance.now();
    let quick = 0;   // fast re-checks used on this socket
    ws.onopen = () => { if (this.ws !== ws) return; this.lastMsg = this.lastFrame = performance.now(); this.send({ v: true }); };
    ws.onmessage = ev => {
      if (this.ws !== ws) return;
      this.lastMsg = performance.now();
      if (typeof ev.data === "string") {
        let d; try { d = JSON.parse(ev.data); } catch { return; }
        if (d.state) this.onState?.(d.state, d.info);
        if (d.info && !this.lvAsked) {
          if ((d.info.ws ?? 1) <= 1) this.take();
          else {
            this.setMode("elsewhere");
            // the other socket is often a just-reloaded page still closing: re-check after 1, 2 and 4 s
            // before the 10 s probe takes over
            if (quick < 3 && !this.qTimer) {
              this.qTimer = setTimeout(() => { this.qTimer = 0; if (this.ws === ws && !this.lvAsked) { this.lastProbe = performance.now(); this.send({ v: true }); } }, 1000 << quick++);
            }
          }
        } else if (d.info && this.lvAsked && performance.now() - this.lastFrame > 6000) {
          // frames stopped: the view went to another device. Take it back once that one's gone.
          if ((d.info.ws ?? 1) <= 1) this.take(); else { this.lvAsked = false; this.setMode("elsewhere"); }
        }
        return;
      }
      const b = new Uint8Array(ev.data);
      if (b[0] !== 76) return;           // 'L'
      this.lastFrame = performance.now(); this.failures = 0;
      if (this.mode !== "live") this.setMode("live");
      const f = b.subarray(b[1] === 2 ? 4 : 2);
      // WLED sends frames at a steady rate even when nothing changes (a solid color, a paused
      // effect): the same bytes again are not a new frame, so nothing gets redrawn for them
      if (sameFrame(this.last, f)) return;
      this.last = f;
      this.onFrame?.(f);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws) return; this.ws = null; this.lvAsked = false;
      // the server closes the live view every few minutes: reconnect straight away after a long session
      if (performance.now() - opened > 60000) { this.failures = 0; this.connect(); } else this.retry();
    };
  }
  retry() {
    if (!this.want) return;
    this.failures++; this.setMode(this.failures > 2 ? "error" : "connecting");
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), Math.min(30000, 2000 * this.failures));
  }
  watch() {
    if (!this.want || document.hidden || !this.ws || this.ws.readyState !== 1) return;
    const now = performance.now();
    if (now - this.lastMsg > 15000) { this.connect(); return; }      // looks open, but dead (sleeping phone)
    const quiet = now - this.lastFrame > 6000, every = this.mode === "elsewhere" ? 10000 : 5000;
    if ((quiet || this.mode === "elsewhere") && now - this.lastProbe > every) { this.lastProbe = now; this.send({ v: true }); }
  }
}

// the strip's dark bezel color (tokens.css --strip-bg), re-read when the theme changes
let stripCol = "";
const stripBg = () => stripCol ||= getComputedStyle(document.documentElement).getPropertyValue("--strip-bg").trim() || "#05060a";
document.addEventListener("themechange", () => { stripCol = ""; });

// Each strip canvas's CSS size, kept by a ResizeObserver: reading clientWidth on every frame forces a
// layout whenever something else on the page changed the DOM since the last one (a progress bar, a
// status line…), and the strips are repainted many times a second.
const sizes = new WeakMap();   // canvas → [width, height] in CSS px
const sizer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(es => {
  for (const e of es) { const b = e.contentBoxSize?.[0]; sizes.set(e.target, b ? [b.inlineSize, b.blockSize] : [e.contentRect.width, e.contentRect.height]); }
}) : null;
function stripSize(cv) {
  let s = sizes.get(cv);
  if (!s) { s = [cv.clientWidth, cv.clientHeight]; sizes.set(cv, s); sizer?.observe(cv); }   // read once; the observer keeps it current
  return s;
}

/** Paint LED colors along a canvas (sized to its CSS box × devicePixelRatio). */
export function drawStrip(cv, data, { gap = true, max } = {}) {
  const [W, H] = stripSize(cv); if (!W || !H) return;
  const dpr = Math.min(2, devicePixelRatio || 1), w = Math.round(W * dpr), h = Math.round(H * dpr);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  const ctx = cv.getContext("2d");
  ctx.fillStyle = stripBg(); ctx.fillRect(0, 0, w, h);
  if (!data) return;
  const n = Array.isArray(data) ? data.length : Math.floor(data.length / 3);
  const cells = Math.min(n, max || Math.floor(w / (gap ? 3 : 1)) || n), step = n / cells, cw = w / cells;
  const g = gap && cw >= 3 ? Math.max(1, Math.round(dpr)) : 0;
  for (let i = 0; i < cells; i++) {
    const k = Math.floor(i * step);
    let r, gg, b;
    if (Array.isArray(data)) { const c = data[k]; if (!c) continue; [r, gg, b] = c; } else { r = data[k * 3]; gg = data[k * 3 + 1]; b = data[k * 3 + 2]; }
    if (!(r | gg | b)) continue;
    ctx.fillStyle = `rgb(${r | 0},${gg | 0},${b | 0})`;
    ctx.fillRect(Math.floor(i * cw), 0, Math.max(1, Math.ceil(cw) - g), h);
  }
}
