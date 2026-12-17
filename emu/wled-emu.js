#!/usr/bin/env node
// wled-emu.js — virtual WLED controllers ("dummy ESP32s") for development and tests.
// Zero npm dependencies. Effects, state handling (/json/state merge rules) and
// metadata come from WLED's own code compiled to WebAssembly (www/engine).
//
//   node emu/wled-emu.js --port 9101 --name Roofline --leds 300 [--port 9102 --name Tree --leds 200 ...]
//        [--flaky]          random 503s, 50-400 ms latency, max ~4 connections (busy ESP32)
//        [--data DIR]       presets.json + uploaded files (per controller: DIR/<port>); default: a temp dir
//        [--www DIR]        also serve this directory (e.g. www/) for same-origin testing
//        [--matrix WxH]     (per controller) 2D panel
//        [--model ID]       behave like a real board (see MODELS), e.g. gl-c-015wl-d
//        [--host 127.0.0.1] listen address
//
// Realtime: DDP frames on UDP (WLED's port is 4048; each virtual controller listens on the
// UDP port with the same number as its HTTP port, so several can share one address). While
// frames come in it shows them instead of its effect (info.live, lm "DDP", lip), until 2.5 s
// after the last one or {"live": false}, like WLED.
//
// API: /json, /json/state (GET/POST), /json/info, /json/si, /json/eff, /json/fxdata,
// /json/pal, /json/palx?page=n, /json/nodes, /json/cfg, /cfg.json, /presets.json,
// POST /upload (multipart), GET /<file>, /ws (state+info pushes, {"lv":true} live view).
// Admin: POST /__emu/power {on}, GET /__emu/state, POST /__emu/stats/reset.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import dgram from "node:dgram";
import { createEngine, loadEngineModule } from "../www/engine/wled-engine.js";
import { parseDdp } from "../server/lib/ddp.js";

// Live view like WLED's ws.cpp: a frame every WS_LIVE_INTERVAL (40 ms, ~25 fps) when the socket's
// queue is free, retried 20 ms later when it isn't. The effects themselves run at the target
// refresh rate (42 fps by default; 0-250 in LED settings), inside the wasm engine.
const LIVE_INTERVAL = 40, LIVE_RETRY = 20;
const REALTIME_TIMEOUT = 2500;    // WLED's default realtimeTimeoutMs
// Real boards. GL-C-015WL-D: Gledopto's ESP32 WLED controller with a microphone (5-24 V, rated
// 800 LEDs, data on GPIO16). What changes against the plain emulator: answers take Wi-Fi + ESP32
// time (a few tens of ms, now and then a few hundred), lwIP's ~10 sockets, and the mic (sound-
// reactive effects move, from simulated audio).
export const MODELS = {
  "gl-c-015wl-d": { label: "Gledopto GL-C-015WL-D", latency: [15, 70], slow: [0.03, 150, 350], maxConn: 10, audio: "simulate", maxLeds: 800, pin: 16 },
};
const BOOT_MS = 2000;              // power on -> serving again
const MIME = { ".json": "application/json", ".htm": "text/html", ".html": "text/html", ".js": "application/javascript", ".mjs": "application/javascript",
  ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".txt": "text/plain", ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".jpg": "image/jpeg", ".gif": "image/gif" };
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "*", "Access-Control-Allow-Headers": "*" };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isObj = v => v && typeof v === "object" && !Array.isArray(v);

// --------------------------------------------------------------- websocket ---
// Minimal RFC 6455 server side: text/binary frames, ping/pong, close.
function wsAccept(req, socket, onMessage, onClose) {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade || "").toLowerCase() !== "websocket") { socket.destroy(); return null; }
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0), closed = false, frag = null;
  const ws = {
    socket,
    get open() { return !closed && !socket.destroyed; },
    send(data) {
      if (!ws.open) return;
      const bin = typeof data !== "string";
      const payload = bin ? Buffer.from(data.buffer ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : data) : Buffer.from(data, "utf8");
      const n = payload.length;
      const head = n < 126 ? Buffer.from([bin ? 0x82 : 0x81, n]) : n < 65536 ? Buffer.from([bin ? 0x82 : 0x81, 126, n >> 8, n & 255]) : (() => { const h = Buffer.alloc(10); h[0] = bin ? 0x82 : 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
      try { socket.write(Buffer.concat([head, payload])); } catch {}
    },
    queued() { return socket.writableLength; },
    close(code = 1000) {
      if (closed) return; closed = true;
      try { socket.end(Buffer.from([0x88, 2, code >> 8, code & 255])); } catch {}
      setTimeout(() => socket.destroy(), 500).unref();
      onClose();
    },
  };
  socket.on("data", chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; const big = buf.readBigUInt64BE(2); if (big > 1n << 24n) { ws.close(1009); return; } len = Number(big); off = 10; }
      if (len > 1 << 20) { ws.close(1009); return; }
      const mOff = off; if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[mOff + (i & 3)];
      buf = buf.subarray(off + len);
      if (op === 0x8) { ws.close(); return; }
      if (op === 0x9) { try { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length & 0x7f]), payload.subarray(0, 125)])); } catch {} continue; }
      if (op === 0xa) continue;
      if (op === 0x0 && frag) { frag.data.push(payload); if (fin) { const f = frag; frag = null; onMessage(Buffer.concat(f.data), f.op === 0x2, true); } continue; }
      if (op === 0x1 || op === 0x2) {
        if (!fin) { frag = { op, data: [payload] }; continue; }
        onMessage(payload, op === 0x2, false);
      }
    }
  });
  const end = () => { if (!closed) { closed = true; onClose(); } };
  socket.on("close", end);
  socket.on("error", end);
  return ws;
}

// --------------------------------------------------------------- multipart ---
function parseMultipart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!m) return [];
  const boundary = Buffer.from("--" + (m[1] || m[2]).trim());
  const parts = [];
  let pos = body.indexOf(boundary);
  while (pos >= 0) {
    pos += boundary.length;
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break;          // closing "--"
    if (body[pos] === 0x0d) pos += 2;
    const hEnd = body.indexOf("\r\n\r\n", pos);
    if (hEnd < 0) break;
    const headers = body.subarray(pos, hEnd).toString("utf8");
    const next = body.indexOf(boundary, hEnd + 4);
    if (next < 0) break;
    const data = body.subarray(hEnd + 4, next - 2);                    // minus CRLF before boundary
    const disp = /content-disposition:[^\r\n]*/i.exec(headers)?.[0] || "";
    parts.push({ name: /\bname="([^"]*)"/i.exec(disp)?.[1], filename: /\bfilename="([^"]*)"/i.exec(disp)?.[1], data });
    pos = next;
  }
  return parts;
}

// ------------------------------------------------------------- controller ---
export class VirtualWled {
  // ddpPort: UDP port for DDP frames (default: the HTTP port's number; false = none)
  constructor({ port = 0, host = "127.0.0.1", name = "WLED", leds = 30, flaky = false, dataDir, www = null, matrix = null, maxConn, model = null, ddpPort, log = () => {} }) {
    Object.assign(this, { port, host, name: String(name).slice(0, 32), leds: Math.max(1, Math.min(leds | 0 || 30, 16384)), flaky, dataDir, www, matrix, ddpPort, log });
    this.rt = null;            // realtime: { mode, source, until, pixels: Uint8Array(leds*3), frames }
    this.model = model ? MODELS[String(model).toLowerCase()] || null : null;
    if (model && !this.model) throw new Error(`unknown model ${model} (known: ${Object.keys(MODELS).join(", ")})`);
    if (this.model && this.leds > this.model.maxLeds) log(`wled-emu: ${this.name}: ${this.leds} LEDs is more than the ${this.model.label} is rated for (${this.model.maxLeds})`);
    this.maxConn = maxConn ?? (flaky ? 4 : this.model?.maxConn ?? 64);
    this.power = true; this.booting = false;
    this.sockets = new Set(); this.ws = new Set(); this.liveClient = null;
    this.stats = this._freshStats();
    this.presets = {}; this.pmt = 0; this.pl = null; this.bootTime = Date.now();
    this.events = [];          // [{ at, ev }] power-off | power-on | booted | on | off (last 200), for tests
    this.mac = crypto.createHash("md5").update(this.name + port).digest("hex").slice(0, 12);
  }

  _event(ev) { this.events.push({ at: Date.now(), ev }); if (this.events.length > 200) this.events.shift(); }

  get url() { return `http://${this.host}:${this.port}`; }

  // inflight/maxInflight: HTTP requests being answered at once (a real ESP32
  // copes with very few); byPath: requests per path (no query); wsUpgrades.
  _freshStats() {
    return { requests: 0, refused: 0, errors503: 0, wsMessages: 0, liveFrames: 0, ddpPackets: 0, ddpFrames: 0, maxInflight: 0,
      maxConnections: 0, wsUpgrades: 0, whileOff: 0, byPath: {}, since: new Date().toISOString() };
  }

  async start() {
    if (!this.dataDir) this.dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "wled-emu-"));
    await fsp.mkdir(this.dataDir, { recursive: true });
    await this._loadPresets();
    await this._boot();
    this.server = http.createServer((req, res) => this._onRequest(req, res).catch(e => this._fail(res, e)));
    this.server.on("connection", s => this._onConnection(s));
    this.server.on("upgrade", (req, socket) => this._onUpgrade(req, socket));
    this.server.on("clientError", (e, socket) => { try { socket.destroy(); } catch {} });
    this.server.keepAliveTimeout = 5000;
    await new Promise((resolve, reject) => { this.server.once("error", reject); this.server.listen(this.port, this.host, () => { this.server.off("error", reject); resolve(); }); });
    this.port = this.server.address().port;
    if (this.ddpPort !== false) await this._startDdp(this.ddpPort ?? this.port);
    this.timer = setInterval(() => this._tick(), 100); this.timer.unref?.();
    this._scheduleLive(LIVE_INTERVAL);
    this.log(`wled-emu: ${this.name} (${this.leds} LEDs, WLED ${this.eng.version}${this.model ? ", " + this.model.label : ""}) on ${this.url}${this.flaky ? " [flaky]" : ""}`);
    return this;
  }

  async close() {
    clearInterval(this.timer); clearTimeout(this.liveTimer); this.liveTimer = null; this.closed = true; clearTimeout(this.bootTimer);
    for (const w of this.ws) w.close(1001);
    for (const s of this.sockets) s.destroy();
    try { this.udp?.close(); } catch {}
    await new Promise(r => this.server ? this.server.close(() => r()) : r());
  }

  // ---- realtime (DDP, e131.cpp handleDDPPacket) ----
  async _startDdp(port) {
    this.udp = dgram.createSocket("udp4");
    this.udp.on("message", (msg, rinfo) => this._onDdp(msg, rinfo));
    this.udp.on("error", e => this.log(`wled-emu: ${this.name}: ddp: ${e.message}`));
    await new Promise((resolve, reject) => { this.udp.once("error", reject); this.udp.bind(port, this.host, () => { this.udp.off("error", reject); resolve(); }); });
    this.ddpPort = this.udp.address().port;
  }
  _onDdp(msg, rinfo) {
    if (!this.serving) return;
    const p = parseDdp(msg);
    if (!p || p.id === 246 || p.id === 250 || p.id === 251) return;   // status/config/control queries aren't pixels
    this.stats.ddpPackets++;
    if (this.eng.getState().lor) return;          // live data override: ignore realtime
    if (!this.rt) {
      this.rt = { mode: "DDP", source: rinfo.address, until: 0, pixels: new Uint8Array(this.leds * 3), frames: 0 };
      this.stateChanged();
    }
    const n = Math.max(0, Math.min(p.data.length, this.rt.pixels.length - p.offset));
    if (n > 0) this.rt.pixels.set(p.data.subarray(0, n), p.offset);
    this.rt.until = Date.now() + REALTIME_TIMEOUT;
    this.rt.source = rinfo.address;
    if (p.push) { this.rt.frames++; this.stats.ddpFrames++; }
  }
  _exitRealtime() { if (this.rt) { this.rt = null; this.stateChanged(); } }
  // the live-view message from the realtime pixels (global brightness applies, as on the strip)
  _realtimeFrame() {
    const bri = this.eng.getState().bri ?? 255, px = this.rt.pixels;
    const m = this.matrix && this.matrix.w * this.matrix.h <= 1024 ? this.matrix : null;   // 2D: pixels in LED order
    const used = m ? m.w * m.h : this.leds, head = m ? 4 : 2;
    const n = Math.floor((used - 1) / 1024) + 1, count = Math.floor(used / n);
    const out = new Uint8Array(head + count * 3);
    out[0] = 76; out[1] = m ? 2 : 1;
    if (m) { out[2] = m.w; out[3] = m.h; }
    for (let k = 0, i = 0; k < count; k++, i += n) for (let ch = 0; ch < 3; ch++) out[head + k * 3 + ch] = (px[i * 3 + ch] * bri + 127) / 255;
    return out;
  }

  // a fresh "boot": state is lost, presets survive (like a real power cycle)
  async _boot() {
    this.eng = await createEngine({ ledCount: this.leds, matrix: this.matrix, now: Date.now(), seed: crypto.randomInt(1, 2 ** 31), ...(this.model?.audio ? { audio: this.model.audio } : {}) });
    this.eng.setClock(Math.floor(Date.now() / 1000) - new Date().getTimezoneOffset() * 60);
    this.pl = null; this.liveClient = null; this.bootTime = Date.now(); this.rt = null;
    this.errorFlag = 0;
  }

  // ---- power / connections ----
  setPower(on) {
    on = !!on;
    if (on === this.power && !(on && this.booting)) return;
    clearTimeout(this.bootTimer);
    if (!on) {
      this.power = false; this.booting = false; this.rt = null;
      this._event("power-off");
      for (const w of this.ws) w.close(1006);
      this.ws.clear(); this.liveClient = null;
      for (const s of this.sockets) if (!s._emuAdmin) s.destroy();
      this.log(`wled-emu: ${this.name} powered off`);
    } else {
      this.booting = true;
      this._event("power-on");
      this.bootTimer = setTimeout(async () => {
        try { await this._boot(); } catch (e) { this.log("boot failed: " + e.message); }
        this.power = true; this.booting = false;
        this._event("booted");
        this.log(`wled-emu: ${this.name} booted`);
      }, BOOT_MS);
      this.bootTimer.unref?.();
    }
  }
  get serving() { return this.power && !this.booting; }

  _onConnection(socket) {
    socket.on("error", () => {});
    if (this.sockets.size >= this.maxConn) { this.stats.refused++; socket.destroy(); return; }
    this.sockets.add(socket);
    this.stats.maxConnections = Math.max(this.stats.maxConnections, this.sockets.size);
    socket.on("close", () => this.sockets.delete(socket));
  }

  _fail(res, e) {
    this.log(`wled-emu: ${this.name}: ${e && e.stack || e}`);
    try { if (!res.headersSent) { res.writeHead(500, { ...CORS, "Content-Type": "application/json" }); res.end('{"error":19}'); } else res.end(); } catch {}
  }

  _send(res, code, body, type = "application/json", extra = {}) {
    if (res.destroyed) return;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    res.writeHead(code, { ...CORS, "Content-Type": type, "Content-Length": buf.length, "Cache-Control": "no-store", ...extra });
    res.end(buf);
  }

  async _readBody(req, limit = 4 << 20) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error("too large"), { status: 413 }); chunks.push(c); }
    return Buffer.concat(chunks);
  }

  async _onRequest(req, res) {
    const url = new URL(req.url || "/", "http://x");
    const p = url.pathname;
    if (p.startsWith("/__emu/")) { req.socket._emuAdmin = true; return this._admin(req, res, p); }
    if (!this.serving) { this.stats.whileOff++; req.socket.destroy(); return; }
    this.stats.requests++;
    this.stats.byPath[p] = (this.stats.byPath[p] || 0) + 1;
    this.inflight = (this.inflight || 0) + 1;
    this.stats.maxInflight = Math.max(this.stats.maxInflight, this.inflight);
    let counted = true;
    const done = () => { if (counted) { counted = false; this.inflight--; } };
    res.once("finish", done); res.once("close", done);
    if (this.model && !this.flaky) {        // Wi-Fi + the ESP32's own time to answer
      const [a, b] = this.model.latency, [p, s0, s1] = this.model.slow;
      await sleep(Math.random() < p ? s0 + Math.random() * (s1 - s0) : a + Math.random() * (b - a));
      if (!this.serving) { req.socket.destroy(); return; }
    }
    if (this.flaky) {
      await sleep(50 + Math.random() * 350);
      if (!this.serving) { req.socket.destroy(); return; }
      if (Math.random() < 0.15) { this.stats.errors503++; req.resume(); return this._send(res, 503, '{"error":2}', "application/json", { "Retry-After": "1" }); }
    }
    if (req.method === "OPTIONS") return this._send(res, 200, "", "text/plain", { "Access-Control-Max-Age": "7200" });

    if (p === "/json" || p.startsWith("/json/")) {
      if (req.method === "POST") return this._postJson(req, res, p);
      if (req.method === "GET" || req.method === "HEAD") return this._getJson(res, p, url);
    }
    if (p === "/cfg.json" && req.method === "GET") return this._send(res, 200, this._cfg());
    if (p === "/upload" && req.method === "POST") return this._upload(req, res);
    if (p === "/version") return this._send(res, 200, String(this.eng.meta.vid), "text/plain");
    if (p === "/uptime") return this._send(res, 200, String(Date.now() - this.bootTime), "text/plain");
    if (p === "/freeheap") return this._send(res, 200, "163840", "text/plain");
    if (req.method === "GET" || req.method === "HEAD") return this._serveFile(res, p);
    req.resume();
    return this._send(res, 404, "Not found", "text/plain");
  }

  async _admin(req, res, p) {
    if (req.method === "OPTIONS") return this._send(res, 200, "");
    if (p === "/__emu/power" && req.method === "POST") {
      let on = true;
      try { const b = JSON.parse((await this._readBody(req, 4096)).toString() || "{}"); on = b.on !== false && b.on !== 0 && b.on !== "off"; } catch { return this._send(res, 400, '{"error":"bad json"}'); }
      this.setPower(on);
      return this._send(res, 200, { ok: true, on: this.power || this.booting, booting: this.booting });
    }
    if (p === "/__emu/state" && req.method === "GET") return this._send(res, 200, this.emuState());
    if (p === "/__emu/stats/reset" && req.method === "POST") {
      this.stats = this._freshStats(); this.stats.maxInflight = this.inflight || 0;
      return this._send(res, 200, { ok: true });
    }
    return this._send(res, 404, '{"error":"unknown emu route"}');
  }

  emuState() {
    return {
      name: this.name, port: this.port, leds: this.leds, power: this.power, booting: this.booting, flaky: this.flaky,
      dataDir: this.dataDir, connections: this.sockets.size, wsClients: this.ws.size, liveClient: !!this.liveClient,
      events: this.events, stats: { ...this.stats, inflight: this.inflight || 0 }, pmt: this.pmt, presetIds: Object.keys(this.presets).filter(k => k !== "0").map(Number),
      playlist: this.pl ? { id: this.pl.id, index: this.pl.index, len: this.pl.entries.length, repeat: this.pl.repeat, end: this.pl.end } : null,
      state: this.serving ? this.stateJson() : null, engine: this.serving ? this.eng.info() : null,
      ddpPort: this.ddpPort || null, realtime: this.rt ? { mode: this.rt.mode, source: this.rt.source, frames: this.rt.frames, rgb: Buffer.from(this.rt.pixels).toString("base64") } : null,
    };
  }

  // ---- JSON API ----
  stateJson() { return this.eng.getState(); }

  infoJson() {
    const ei = this.eng.info(), up = Math.floor((Date.now() - this.bootTime) / 1000);
    const leds = { count: ei.count, pwr: 0, fps: ei.fps, maxpwr: 0, maxseg: this.eng.meta.maxseg, bootps: 0 };
    if (ei.matrix) leds.matrix = { w: ei.w, h: ei.h };
    Object.assign(leds, { seglc: ei.seglc, lc: ei.lc, rgbw: false, wv: 0, cct: 0 });
    let used = 0;
    try { for (const f of fs.readdirSync(this.dataDir)) used += fs.statSync(path.join(this.dataDir, f)).size; } catch {}
    return {
      ver: this.eng.version, vid: this.eng.meta.vid, cn: this.eng.meta.cn, release: "ESP32", repo: "wled/WLED",
      deviceId: crypto.createHash("sha1").update(this.mac).digest("hex").slice(0, 40),
      leds, str: false, name: this.name, udpport: 21324, simplifiedui: false, live: !!this.rt, liveseg: -1, lm: this.rt ? this.rt.mode : "", lip: this.rt ? this.rt.source : "",
      ws: this.ws.size, fxcount: this.eng.meta.fxcount, palcount: this.eng.meta.palcount, cpalcount: 0, umpalcount: 0, cpalmax: 129,
      maps: [{ id: 0 }], wifi: { bssid: "02:00:00:00:00:01", rssi: -52, signal: 96, channel: 6, ap: false },
      fs: { u: Math.ceil(used / 1000), t: 983, pmt: this.pmt }, ndc: 0,
      arch: "esp32", core: "v4.4.8", clock: 240, flash: 4, lwip: 0, freeheap: 163840, uptime: up,
      time: new Date().toISOString().slice(0, 19).replace("T", ", "), opt: 79, brand: "WLED", product: "FOSS",
      mac: this.mac, ip: this.host === "0.0.0.0" ? "127.0.0.1" : this.host,
      emulator: true, ...(this.model ? { emulatedModel: this.model.label } : {}),
    };
  }

  _cfg() {
    const st = this.stateJson();
    return {
      rev: [1, 0], vid: this.eng.meta.vid,
      id: { mdns: "wled-" + this.mac.slice(6), name: this.name, inv: "Light", sui: false },
      nw: { espnow: false, ins: [{ ssid: "", pskl: 0, ip: [0, 0, 0, 0], gw: [0, 0, 0, 0], sn: [255, 255, 255, 0] }] },
      hw: { led: { total: this.leds, maxpwr: 0, ledma: 55, cct: false, cr: false, ic: false, cb: 0, fps: 42, rgbwm: 255, ld: true,
        matrix: this.matrix ? { mpc: 1, panels: [{ b: false, r: false, v: false, s: false, x: 0, y: 0, h: this.matrix.h, w: this.matrix.w }] } : undefined,
        ins: [{ start: 0, len: this.leds, pin: [16], order: 0, rev: false, skip: 0, type: 22, ref: false, rgbwm: 0, freq: 0, maxpwr: 0, ledma: 55 }] } },
      light: { "scale-bri": 100, "pal-mode": 0, aseg: false, gc: { bri: 1, col: 2.2, val: 2.2 }, tr: { mode: true, fx: true, dur: 7, pal: 0, rpc: 5, hrp: true }, nl: { mode: 1, dur: 60, tbri: 0, macro: 0 } },
      def: { ps: 0, on: true, bri: 128 }, if: { live: { en: true } }, ol: {}, timers: { cntdwn: {}, ins: [] }, ota: { lock: false },
      um: {}, _state: { on: st.on, bri: st.bri },
    };
  }

  _getJson(res, p, url) {
    const sub = p.slice(5).replace(/^\//, "");
    switch (sub) {
      case "": return this._send(res, 200, `{"state":${JSON.stringify(this.stateJson())},"info":${JSON.stringify(this.infoJson())},"effects":${JSON.stringify(this.eng.effects)},"palettes":${JSON.stringify(this.eng.palettes)}}`);
      case "state": return this._send(res, 200, this.stateJson());
      case "info": return this._send(res, 200, this.infoJson());
      case "si": return this._send(res, 200, { state: this.stateJson(), info: this.infoJson() });
      case "eff": return this._send(res, 200, this.eng.effects);
      case "fxdata": return this._send(res, 200, this.eng.fxdata);
      case "pal": return this._send(res, 200, this.eng.palettes);
      case "palx": return this._send(res, 200, this.eng.palx(Math.max(0, parseInt(url.searchParams.get("page") || "0", 10) || 0)));
      case "nodes": return this._send(res, 200, { nodes: [] });
      case "net": return this._send(res, 200, { networks: [] });
      case "cfg": return this._send(res, 200, this._cfg());
      default: return this._send(res, 501, '{"error":4}');
    }
  }

  async _postJson(req, res, p) {
    let obj;
    try { obj = JSON.parse((await this._readBody(req, 64 << 10)).toString("utf8")); } catch (e) {
      if (e.status === 413) return this._send(res, 413, '{"error":9}');
      return this._send(res, 400, '{"error":9}');
    }
    if (!isObj(obj)) return this._send(res, 400, '{"error":9}');
    if (p.includes("cfg")) return this._send(res, 200, '{"success":true}');
    const verbose = this.applyRequest(obj);
    if (verbose) return this._getJson(res, p === "/json" ? "/json/si" : p, new URL("http://x/"));
    return this._send(res, 200, '{"success":true}');
  }

  // ---- state requests (HTTP POST /json/state and websocket) ----
  applyRequest(obj) {
    if (obj.live === false) this._exitRealtime();     // json.cpp: "live": false → exitRealtime()
    this.eng.render(Date.now());                      // bring the engine clock to "now" (transitions start now)
    const s0 = this.eng.getState(), before = JSON.stringify(s0);
    const r = this.eng.setState(obj);
    if (!r.ok) return false;
    if (r.stopPlaylist) this.pl = null;
    const ps = obj.psave | 0;
    if (ps > 0 && ps < 251) this.savePreset(ps, obj);
    const pd = obj.pdel | 0;
    if (pd > 0 && pd < 251) this.deletePreset(pd);
    if (r.preset) this.applyPreset(r.preset);
    else if (isObj(obj.playlist)) this.loadPlaylist(obj.playlist, 0);
    if (obj.np && this.pl) this.pl.advance = true;
    const s1 = this.eng.getState();
    if (JSON.stringify(s1) !== before) this.stateChanged();
    if (s1.on !== s0.on) this._event(s1.on ? "on" : "off");
    return obj.v === true || obj.v === 1;
  }

  // presets.cpp handlePresets(): load a preset's body and apply it as WLED does
  applyPreset(id, fromPlaylist = false) {
    const body = this.presets[id];
    if (!isObj(body) || !Object.keys(body).length) { this.errorFlag = 12; return false; }
    const b = JSON.parse(JSON.stringify(body));
    const changePreset = ["seg", "on", "bri", "nl", "ps", "playlist"].some(k => b[k] !== undefined);
    delete b.ps;
    const pl = b.playlist; delete b.playlist;
    if (fromPlaylist && this.pl) b.tt = this.pl.entries[this.pl.index].tr;   // playlist transition (jsonTransitionOnce)
    if (!fromPlaylist) { this.pl = null; this.eng.playlist = -1; }
    const r = this.eng.setState(b, { presetId: id });
    if (r.stopPlaylist && !fromPlaylist) this.pl = null;
    if (isObj(pl)) this.loadPlaylist(pl, id);
    if (changePreset) this.eng.preset = id;
    return true;
  }

  // playlist.cpp loadPlaylist()
  loadPlaylist(o, presetId) {
    let ps = Array.isArray(o.ps) ? o.ps.map(v => v | 0).slice(0, 100) : [];
    if (!ps.length) return false;
    const clampDur = d => Math.max(0, Math.min(42949670, d | 0)) * 100;
    const durs = Array.isArray(o.dur) ? o.dur.map(clampDur) : [clampDur(o.dur ?? 100)];
    const tdef = ((this.eng.getState().transition ?? 7) | 0);
    const trs = Array.isArray(o.transition) ? o.transition.map(v => v | 0) : [o.transition !== undefined ? o.transition | 0 : tdef];
    const entries = ps.map((p, i) => ({ preset: p, dur: durs[Math.min(i, durs.length - 1)] ?? 10000, tr: trs[Math.min(i, trs.length - 1)] ?? tdef }));
    let rep = o.repeat | 0, shuffle = !!o.r;
    if (rep < 0) { rep = 0; shuffle = true; }
    let end = o.end | 0;
    if (end === 255 && this.eng.preset > 0) end = this.eng.preset;
    if (end > 250) end = 0;
    this.pl = { id: presetId, entries, repeat: rep > 0 ? rep + 1 : 0, end, shuffle, index: -1, entryDur: 0, cycled: 0, advance: false };
    this.eng.playlist = presetId;
    return true;
  }

  // playlist.cpp handlePlaylist(), called every 100 ms
  _tick() {
    if (this.rt && Date.now() > this.rt.until) this._exitRealtime();
    if (!this.serving || !this.pl) return;
    const pl = this.pl, now = Date.now();
    if (!((pl.entryDur < Infinity && now - pl.cycled > pl.entryDur) || pl.advance)) return;
    pl.cycled = now;
    if (!this.eng.info().bri) return;
    pl.index = (pl.index + 1) % pl.entries.length;
    if (pl.index === 0) {
      if (pl.repeat === 1) {
        this.pl = null; this.eng.playlist = -1;
        if (pl.end) this.applyPreset(pl.end, true);
        this.stateChanged();
        return;
      }
      if (pl.repeat > 1) pl.repeat--;
      if (pl.shuffle) for (let i = pl.entries.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * i); [pl.entries[i], pl.entries[j]] = [pl.entries[j], pl.entries[i]]; }
    }
    const e = pl.entries[pl.index];
    pl.entryDur = e.dur > 0 ? e.dur : Infinity;
    pl.advance = false;
    this.eng.render(now);
    this.applyPreset(e.preset, true);
    this.stateChanged();
  }

  // presets.cpp savePreset() + doSaveState()
  savePreset(index, obj) {
    const name = typeof obj.n === "string" ? obj.n.slice(0, 32) : `Preset ${index}`;
    let body;
    if (obj.o === undefined) {
      body = this.eng.getState({ forPreset: true, includeBri: !!obj.ib, segmentBounds: !!obj.sb, selectedOnly: !!obj.sc });
    } else if (obj.playlist === undefined) {
      body = { ...obj }; for (const k of ["o", "v", "time", "error", "psave"]) delete body[k];
    } else {
      const pl = this.pl;
      body = { playlist: pl ? { ps: pl.entries.map(e => e.preset), dur: pl.entries.map(e => e.dur / 100), transition: pl.entries.map(e => e.tr), repeat: pl.index < 0 && pl.repeat > 0 ? pl.repeat - 1 : pl.repeat, end: pl.end, r: pl.shuffle } : obj.playlist, on: true };
    }
    body.n = body.n ?? name;
    if (typeof obj.ql === "string" && obj.ql) body.ql = obj.ql.slice(0, 8);
    this.presets[index] = body;
    this._writePresets();
  }

  deletePreset(index) { delete this.presets[index]; this._writePresets(); }

  _bumpPmt() { this.pmt = Math.max(Math.floor(Date.now() / 1000), this.pmt + 1); }

  _writePresets() {
    this._bumpPmt();
    const out = { 0: {}, ...this.presets };
    try { fs.writeFileSync(path.join(this.dataDir, "presets.json"), JSON.stringify(out)); } catch (e) { this.log("presets write: " + e.message); }
  }

  async _loadPresets() {
    const f = path.join(this.dataDir, "presets.json");
    try {
      const j = JSON.parse(await fsp.readFile(f, "utf8"));
      this.presets = isObj(j) ? j : {};
    } catch {
      this.presets = {};
      if (!fs.existsSync(f)) await fsp.writeFile(f, '{"0":{}}');       // initPresetsFile()
    }
    delete this.presets[0];
    try { this.pmt = Math.floor((await fsp.stat(f)).mtimeMs / 1000); } catch {}
  }

  // ---- files ----
  _filePath(name) {
    let n = String(name || "").replace(/\\/g, "/");
    if (!n.startsWith("/")) n = "/" + n;
    const full = path.resolve(this.dataDir, "." + path.posix.normalize(n));
    if (!full.startsWith(path.resolve(this.dataDir) + path.sep)) return null;
    return full;
  }

  async _upload(req, res) {
    let body;
    try { body = await this._readBody(req, 1 << 20); } catch { return this._send(res, 413, "File too large", "text/plain"); }
    const parts = parseMultipart(body, req.headers["content-type"]).filter(p => p.filename !== undefined);
    if (!parts.length) return this._send(res, 400, "No file", "text/plain");
    let cfg = false;
    for (const part of parts) {
      const f = this._filePath(part.filename);
      if (!f || f.endsWith(path.sep)) return this._send(res, 400, "Bad file name", "text/plain");
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, part.data);
      const base = path.relative(this.dataDir, f).split(path.sep).join("/");
      if (base === "presets.json") {
        this._bumpPmt();
        try { const j = JSON.parse(part.data.toString("utf8")); this.presets = isObj(j) ? j : {}; } catch { this.presets = {}; }
        delete this.presets[0];
      }
      if (base.includes("cfg.json")) cfg = true;
    }
    return this._send(res, 200, cfg ? "Config restore ok.\nRebooting..." : "File Uploaded!", "text/plain");
  }

  async _serveFile(res, p) {
    let rel;
    try { rel = decodeURIComponent(p); } catch { return this._send(res, 400, "Bad path", "text/plain"); }
    const candidates = [];
    const f = this._filePath(rel);
    if (f && rel !== "/") candidates.push(f);
    if (this.www) {
      const w = path.resolve(this.www, "." + path.posix.normalize(rel.endsWith("/") ? rel + "index.html" : rel));
      if (w.startsWith(path.resolve(this.www) + path.sep)) candidates.push(w);
    }
    for (const c of candidates) {
      try {
        const st = await fsp.stat(c);
        if (!st.isFile()) continue;
        return this._send(res, 200, await fsp.readFile(c), MIME[path.extname(c).toLowerCase()] || "application/octet-stream");
      } catch {}
    }
    if (rel === "/") return this._send(res, 200, `<!doctype html><meta charset=utf-8><title>${this.name}</title><p>WLED emulator <b>${this.name.replace(/</g, "&lt;")}</b> · WLED ${this.eng.version} · ${this.leds} LEDs`, "text/html");
    return this._send(res, 404, "<!doctype html><title>404</title><p>Not found", "text/html");
  }

  // ---- websocket ----
  _onUpgrade(req, socket) {
    socket.on("error", () => {});
    const p = new URL(req.url || "/", "http://x").pathname;
    if (!this.serving) this.stats.whileOff++;
    if (!this.serving || p !== "/ws") { socket.destroy(); return; }
    this.stats.wsUpgrades++;
    if (this.ws.size >= 4 && this.flaky) { socket.destroy(); return; }
    const client = wsAccept(req, socket, (data, bin) => this._wsMessage(client, data, bin), () => {
      this.ws.delete(client);
      if (this.liveClient === client) this.liveClient = null;
    });
    if (!client) return;
    this.ws.add(client);
    client.send(JSON.stringify({ state: this.stateJson(), info: this.infoJson() }));
  }

  _wsMessage(client, data, bin) {
    this.stats.wsMessages++;
    if (bin || !this.serving) return;
    const text = data.toString("utf8");
    if (text.length > 0 && text.length < 10 && text[0] === "p") { client.send("pong"); return; }
    let obj;
    try { obj = JSON.parse(text); } catch { return; }
    if (!isObj(obj)) return;
    if (obj.v && Object.keys(obj).length === 1) { client.send(JSON.stringify({ state: this.stateJson(), info: this.infoJson() })); return; }
    if ("lv" in obj) { this.liveClient = obj.lv ? client : (this.liveClient === client ? null : this.liveClient); return; }
    const before = this._pushPending;
    const verbose = this.applyRequest(obj);
    if (!this._pushPending || before) {
      client.send(verbose ? JSON.stringify({ state: this.stateJson(), info: this.infoJson() }) : '{"success":true}');
    }
  }

  // state changed: push state+info to all websocket clients (WLED batches these)
  stateChanged() {
    if (this._pushPending) return;
    this._pushPending = setTimeout(() => {
      this._pushPending = null;
      if (!this.serving || !this.ws.size) return;
      const msg = JSON.stringify({ state: this.stateJson(), info: this.infoJson() });
      for (const c of this.ws) c.send(msg);
    }, 30);
  }

  // live view: render only while someone asked for it (ws.cpp handleWs/sendLiveLedsWs)
  _scheduleLive(ms) { if (!this.closed) { this.liveTimer = setTimeout(() => this._scheduleLive(this._live() === false ? LIVE_RETRY : LIVE_INTERVAL), ms); this.liveTimer.unref?.(); } }
  _live() {
    const c = this.liveClient;
    if (!c || !this.serving) return;
    if (!c.open) { this.liveClient = null; return; }
    if (c.queued() > 0) return false;                 // only send if the queue is free; try again in 20 ms
    this.eng.render(Date.now());
    c.send(this.rt ? this._realtimeFrame() : this.eng.liveFrame());
    this.stats.liveFrames++;
  }
}

/** Start one virtual controller. Returns the running VirtualWled (has .url, .close()). */
export async function startEmulator(opts) { return new VirtualWled(opts).start(); }

// -------------------------------------------------------------------- CLI ---
export function parseArgs(argv) {
  const ctrls = [], g = { flaky: false, data: null, www: null, host: "127.0.0.1" };
  let cur = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === "--port") { cur = { port: +v() }; ctrls.push(cur); }
    else if (a === "--name") (cur || (ctrls.push(cur = { port: 9101 }), cur)).name = v();
    else if (a === "--leds") (cur || (ctrls.push(cur = { port: 9101 }), cur)).leds = +v();
    else if (a === "--matrix") { const [w, h] = String(v()).split(/x/i).map(Number); (cur || (ctrls.push(cur = { port: 9101 }), cur)).matrix = { w, h }; }
    else if (a === "--flaky") g.flaky = true;
    else if (a === "--model") (cur || (ctrls.push(cur = { port: 9101 }), cur)).model = v();
    else if (a === "--data") g.data = v();
    else if (a === "--www") g.www = v();
    else if (a === "--host") g.host = v();
    else if (a === "-h" || a === "--help") g.help = true;
    else throw new Error("unknown option " + a);
  }
  if (!ctrls.length) ctrls.push({ port: 9101 });
  return { ctrls, ...g };
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (args.help) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 11).join("\n").replace(/^\/\/ ?/gm, "")); return; }
  await loadEngineModule();
  const base = args.data ? path.resolve(args.data) : await fsp.mkdtemp(path.join(os.tmpdir(), "wled-emu-"));
  const emus = [];
  for (const [i, c] of args.ctrls.entries()) {
    emus.push(await startEmulator({
      port: c.port, host: args.host, name: c.name || (args.ctrls.length > 1 ? `WLED ${i + 1}` : "WLED"), leds: c.leds || 30, matrix: c.matrix, model: c.model,
      flaky: args.flaky, dataDir: path.join(base, String(c.port)), www: args.www ? path.resolve(args.www) : null, log: m => console.log(m),
    }));
  }
  const stop = async () => { await Promise.all(emus.map(e => e.close())); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  process.on("uncaughtException", e => console.error("wled-emu: uncaught", e));   // keep serving
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) main();
