// Test helpers (not a test file; only exports).
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createApp } from "../lib/app.js";

export const silent = { debug() {}, info() {}, warn() {}, error() {} };

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "glowsmith-test-"));
}

export const delay = ms => new Promise(r => setTimeout(r, ms));

// Plain HTTP request (no automatic decompression). → { status, headers, body, json() }
export function request(base, p, { method = "GET", headers = {}, body, timeoutMs = 20000, agent = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(p, base);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers, agent }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body: buf, text: () => buf.toString(), json: () => JSON.parse(buf.toString()) });
      });
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("test request timeout")));
    req.on("error", reject);
    if (body !== undefined) req.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    else req.end();
  });
}

export const api = (base, p, method = "GET", body) =>
  request(base, p, { method, body, headers: body !== undefined ? { "content-type": "application/json" } : {} });

// A tiny fake WLED controller. Records concurrency and requests.
export function fakeWled({ latencyMs = 5, failRate = 0, name = "Fake", bootMs = 200 } = {}) {
  const st = { powered: true, bootMs, active: 0, maxActive: 0, requests: [], uploads: [], state: { on: true, bri: 128, ps: -1, pl: -1 }, hang: false, wsSockets: new Set() };
  const info = () => ({ name, ver: "0.15.0", leds: { count: 30, maxseg: 32 }, ip: "127.0.0.1", mac: "aabbccddeeff", arch: "esp32" });
  const server = http.createServer((req, res) => {
    // emulator admin route, as in emu/wled-emu.js: off = refuse everything
    if (req.url === "/__emu/power" && req.method === "POST") {
      let b = ""; req.on("data", c => { b += c; });
      req.on("end", () => {
        const on = !!JSON.parse(b || "{}").on;
        clearTimeout(st.bootTimer);
        if (!on) st.powered = false;
        else if (!st.powered) st.bootTimer = setTimeout(() => { st.powered = true; }, st.bootMs);
        res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    if (!st.powered) return req.socket.destroy();
    st.active++; st.maxActive = Math.max(st.maxActive, st.active);
    st.requests.push({ method: req.method, url: req.url, headers: req.headers });
    let done = false;
    const finish = () => { if (!done) { done = true; st.active--; } };
    res.on("close", finish);
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, "http://x");
      if (u.pathname === "/hang" || st.hang) return;                 // never answer
      await delay(u.pathname === "/slowbody" ? 0 : latencyMs);
      if (failRate && Math.random() < failRate) {
        if (Math.random() < 0.5) { res.writeHead(503); return res.end("busy"); }
        return req.socket.destroy();                                  // abrupt reset
      }
      const json = (o, s = 200) => { const d = JSON.stringify(o); res.writeHead(s, { "content-type": "application/json" }); res.end(d); };
      switch (u.pathname) {
        case "/json/si": return json({ state: st.state, info: info() });
        case "/json/info": return json(info());
        case "/json/state":
          if (req.method === "POST") {
            const b = JSON.parse(body.toString() || "{}");
            const { v, ...rest } = b;
            Object.assign(st.state, rest);
            return json(v ? st.state : { success: true });
          }
          return json(st.state);
        case "/presets.json": {
          const p = {}; for (let i = 0; i < 200; i++) p[i] = { n: "Preset number " + i, on: true, bri: 128, seg: [{ fx: i % 100, col: [[255, 0, 0], [0, 0, 255]] }] };
          return json(p);
        }
        case "/upload": {
          const sha = crypto.createHash("sha256").update(body).digest("hex");
          st.uploads.push({ len: body.length, sha, type: req.headers["content-type"] });
          return json({ len: body.length, sha });
        }
        case "/slowbody":
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("start");
          return;                                                     // never finishes
        case "/status/404": return json({ error: "nope" }, 404);
        default: return json({ path: u.pathname, query: u.search });
      }
    });
  });
  // WebSocket-ish: answer the upgrade with 101 and echo raw bytes back, prefixed.
  server.on("upgrade", (req, socket) => {
    st.wsSockets.add(socket);
    st.lastUpgrade = { url: req.url, headers: req.headers };
    socket.on("close", () => st.wsSockets.delete(socket));
    socket.on("error", () => {});
    socket.on("end", () => socket.end());     // like an ESP32: close when the peer closes
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n");
    socket.on("data", d => socket.write(Buffer.concat([Buffer.from("echo:"), d])));
  });
  const sockets = new Set();
  server.on("connection", s => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  return {
    st, server, sockets,
    async listen() { await new Promise(r => server.listen(0, "127.0.0.1", r)); this.port = server.address().port; this.host = "127.0.0.1:" + this.port; return this; },
    close() { clearTimeout(st.bootTimer); for (const s of sockets) s.destroy(); for (const s of st.wsSockets) s.destroy(); return new Promise(r => server.close(() => r())); },
  };
}

// Starts the studio on a random port with a temp data dir.
export async function startApp(opts = {}) {
  const dataDir = opts.dataDir || tmpDir();
  const app = createApp({ dataDir, log: silent, autostart: false, env: {}, discover: async () => [], ...opts });
  const port = await app.listen(0, "127.0.0.1");
  return { app, dataDir, base: `http://127.0.0.1:${port}`, port, close: () => app.close(500) };
}

// Port that refuses connections (bound then closed).
export async function deadPort() {
  const s = http.createServer();
  await new Promise(r => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}
