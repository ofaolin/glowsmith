// The real stack for end-to-end tests: studio server (server/lib/app.js via
// server-launcher.js) + virtual WLED controllers (emu/wled-emu.js, one process
// each so a test can unplug or kill one) + mock Home Assistant (emu/ha-mock.js).
// Seeded like server/dev.js. Ports are random in 14000-14999.
//
//   const s = await Stack.start({ name: "shared" });  s.url, s.ctl.roof.url, s.ha.url
//   await s.killEmu("roof"); await s.startEmu("roof");  await s.restartServer();
//   await s.stop();
//   Stack.attach(s.describe())   // another process (Playwright worker) using a running stack
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "../../..");
export const OUT = path.resolve(HERE, "../out");
const sleep = ms => new Promise(r => setTimeout(r, ms));

// id, name, leds, flags, outlet entity (null = no outlet)
export const CONTROLLERS = [
  { key: "roof", id: "c_roof", name: "Roofline", leds: 300, color: "#6aa8ff", outlet: "switch.roofline_outlet" },
  { key: "mtrx", id: "c_mtrx", name: "Matrix", leds: 256, matrix: "16x16", color: "#7be0a0", outlet: "switch.matrix_outlet" },
  { key: "prch", id: "c_prch", name: "Porch", leds: 60, flaky: true, color: "#ffb86a", outlet: null },
];
export const OUTLET = { offDelaySec: 2, bootWaitSec: 15 };
// Home Assistant devices on the mock's demo entities (emu/ha-mock.js DEMO_ENTITIES)
export const DEVICES = [
  { key: "strip", id: "d_prch", name: "Porch strip", color: "#4cc38a", entities: ["light.govee_porch_strip"] },
  { key: "segs", id: "d_segs", name: "Govee strip", color: "#c49bff", entities: ["light.govee_strip_seg_1", "light.govee_strip_seg_2", "light.govee_strip_seg_3"] },
  { key: "lamp", id: "d_lamp", name: "Hue lamp", color: "#ffe36a", entities: ["light.hue_lamp"] },
  { key: "plug", id: "d_plug", name: "Patio plug", color: "#6ae0e0", entities: ["switch.patio_plug"] },
];
export const HA_TOKEN = "test-token";

function portFree(p) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(p, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}
async function pickPorts(n) {
  for (let tries = 0; tries < 200; tries++) {
    const base = 14000 + Math.floor(Math.random() * (1000 - n - 1));
    const ports = Array.from({ length: n }, (_, i) => base + i);
    let ok = true;
    for (const p of ports) if (!(await portFree(p))) { ok = false; break; }
    if (ok) return ports;
  }
  throw new Error("no free ports in 14000-14999");
}
export function waitPort(p, ms = 15000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const once = () => {
      const s = net.connect(p, "127.0.0.1");
      s.once("connect", () => { s.destroy(); resolve(); });
      s.once("error", () => { s.destroy(); if (Date.now() - t0 > ms) reject(new Error(`port ${p} did not open in ${ms} ms`)); else setTimeout(once, 50); });
    };
    once();
  });
}
async function waitHttp(url, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(2000) }); if (r.ok) return; } catch {}
    if (Date.now() - t0 > ms) throw new Error(`${url} not answering after ${ms} ms`);
    await sleep(100);
  }
}

export async function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 1));
}

export class Stack {
  constructor(info) {
    Object.assign(this, info);
    this.procs = {};
  }

  static async start({ name = "stack", seed = true, serverEnv = {} } = {}) {
    const ports = await pickPorts(3 + CONTROLLERS.length);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wled-e2e-${name}-`));
    const info = {
      name, dir, dataDir: path.join(dir, "data"), emuDir: path.join(dir, "emu"), logDir: path.join(OUT, "logs", `${name}-${ports[0]}`),
      port: ports[0], debugPort: ports[1],
      ha: { port: ports[2], url: `http://127.0.0.1:${ports[2]}` },
      ctl: {}, serverEnv,
    };
    CONTROLLERS.forEach((c, i) => { const port = ports[3 + i]; info.ctl[c.key] = { ...c, port, url: `http://127.0.0.1:${port}`, host: `127.0.0.1:${port}` }; });
    info.url = `http://127.0.0.1:${info.port}`;
    fs.mkdirSync(info.logDir, { recursive: true });
    const s = new Stack(info);
    s.owner = true;
    if (seed) await s.seed();
    await Promise.all([s.startHa(), ...Object.keys(info.ctl).map(k => s.startEmu(k))]);
    await s.startServer();
    return s;
  }

  static attach(desc) { const s = new Stack(typeof desc === "string" ? JSON.parse(desc) : desc); s.owner = false; return s; }

  describe() { const { procs, owner, ...rest } = this; return rest; }

  async seed() {
    await writeJson(path.join(this.dataDir, "controllers.json"), { controllers: Object.values(this.ctl).map((c, i) => ({
      id: c.id, name: c.name, host: c.host, color: c.color,
      outlet: c.outlet ? { entity_id: c.outlet, ...OUTLET } : null, order: i,
      ddpPort: c.port,    // the emulator takes DDP on the UDP port with its HTTP port's number
    })) });
    await writeJson(path.join(this.dataDir, "devices.json"), { devices: DEVICES.map(({ key, ...d }, i) => ({ ...d, order: i })) });
    await writeJson(path.join(this.dataDir, "settings.json"), { location: { lat: 40.7128, lon: -74.006 }, ha: { url: this.ha.url, token: HA_TOKEN } });
  }

  #spawn(key, file, argv, env = {}) {
    const logFile = path.join(this.logDir, `${key}.log`);
    const out = fs.openSync(logFile, "a");
    fs.writeSync(out, `\n----- start ${new Date().toISOString()} ${file} ${argv.join(" ")}\n`);
    const child = spawn(process.execPath, [file, ...argv], {
      cwd: ROOT, env: { ...process.env, LOG_LEVEL: "info", ...env }, stdio: ["ignore", out, out], detached: false,
    });
    fs.closeSync(out);
    child.on("exit", (code, sig) => {
      if (this.procs[key] === child) delete this.procs[key];
      child.exitInfo = { code, sig };
      try { fs.appendFileSync(logFile, `----- exit ${new Date().toISOString()} code=${code} signal=${sig}\n`); } catch {}
    });
    this.procs[key] = child;
    this.pids = { ...(this.pids || {}), [key]: child.pid };
    return child;
  }
  async #kill(key, sig = "SIGTERM") {
    const child = this.procs[key];
    if (!child) {
      // attached from another process: kill by pid
      const pid = this.pids?.[key];
      if (pid) { try { process.kill(pid, sig); } catch {} await sleep(300); }
      return;
    }
    const exited = new Promise(r => child.once("exit", r));
    child.kill(sig);
    await Promise.race([exited, sleep(5000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
  }

  async startEmu(key) {
    const c = this.ctl[key];
    const argv = ["emu/wled-emu.js", "--port", String(c.port), "--name", c.name, "--leds", String(c.leds), "--data", this.emuDir];
    if (c.matrix) argv.push("--matrix", c.matrix);
    if (c.flaky) argv.push("--flaky");
    this.#spawn("emu-" + key, argv[0], argv.slice(1));
    await waitHttp(c.url + "/__emu/state");
  }
  killEmu(key, sig = "SIGKILL") { return this.#kill("emu-" + key, sig); }

  async startHa() {
    const argv = ["--port", String(this.ha.port), "--token", HA_TOKEN];
    for (const c of Object.values(this.ctl)) if (c.outlet) argv.push("--link", `${c.outlet}=${c.url}`);
    this.#spawn("ha", "emu/ha-mock.js", argv);
    await waitHttp(this.ha.url + "/__mock/calls");
  }
  killHa(sig = "SIGKILL") { return this.#kill("ha", sig); }

  async startServer() {
    this.#spawn("server", path.join(HERE, "server-launcher.js"), [], {
      PORT: String(this.port), DATA_DIR: this.dataDir, E2E_DEBUG_PORT: String(this.debugPort),
      ...this.serverEnv,
    });
    await waitHttp(this.url + "/api/health");
    await waitPort(this.debugPort);
  }
  stopServer(sig = "SIGTERM") { return this.#kill("server", sig); }
  async restartServer() { await this.stopServer(); await this.startServer(); }

  async stop() {
    await Promise.all(Object.keys(this.procs).map(k => this.#kill(k)));
    if (this.owner && !process.env.E2E_KEEP) fs.rmSync(this.dir, { recursive: true, force: true });
  }

  // ---------- helpers for tests ----------
  async api(method, p, body) {
    const r = await fetch(this.url + p, { method, headers: body !== undefined ? { "content-type": "application/json" } : {}, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) });
    const t = await r.text();
    let data = null; try { data = t ? JSON.parse(t) : null; } catch { data = t; }
    if (!r.ok) throw Object.assign(new Error(`${method} ${p} → ${r.status}: ${data?.error || t}`), { status: r.status, data });
    return data;
  }
  async emu(key, p = "/__emu/state", body) {
    // a flaky emulator refuses connections beyond its cap (admin ones too): retry a little
    for (let i = 0; ; i++) {
      try { return await this.#emuOnce(key, p, body); }
      catch (e) { if (i >= 20 || body !== undefined && p !== "/__emu/state") throw e; await sleep(150); }
    }
  }
  async #emuOnce(key, p, body) {
    const r = await fetch(this.ctl[key].url + p, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    return r.json();
  }
  emuState(key) { return this.emu(key); }
  resetEmuStats(key) { return this.emu(key, "/__emu/stats/reset", {}); }
  async presetsFile(key) {
    // read the emulator's presets.json from disk: what a real flash would hold
    const f = path.join(this.emuDir, String(this.ctl[key].port), "presets.json");
    return fs.readFileSync(f, "utf8");
  }
  emuFile(key, name) {
    const f = path.join(this.emuDir, String(this.ctl[key].port), name);
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null;
  }
  async haCalls() { return (await (await fetch(this.ha.url + "/__mock/calls")).json()).calls; }
  // fail the next `count` Home Assistant calls with `status` (0 clears)
  async haFail(status = 500, count = 1) { await fetch(this.ha.url + "/__mock/fail", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status, count }) }); }
  // change a Home Assistant entity as if the device did (emits state_changed to the studio's live socket)
  async haState(entity_id, state, attributes) {
    const r = await fetch(this.ha.url + "/__mock/state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entity_id, state, attributes }) });
    return r.json();
  }
  async haEntity(entity_id) {
    return (await fetch(`${this.ha.url}/api/states/${entity_id}`, { headers: { authorization: "Bearer " + HA_TOKEN } })).json();
  }
  // { enabled?: bool, drop?: true, pong?: bool }: refuse / drop the HA WebSocket
  async haWs(opts) { await fetch(this.ha.url + "/__mock/ws", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(opts) }); }
  async debug() { return (await fetch(`http://127.0.0.1:${this.debugPort}/`, { signal: AbortSignal.timeout(5000) })).json(); }
  // put the stack back the way it started: all emulators powered and running, outlets on
  async heal() {
    for (const k of Object.keys(this.ctl)) {
      let st = null;
      try { st = await this.emuState(k); } catch {}
      if (!st) { await this.startEmu(k); continue; }
      if (!st.power && !st.booting) await this.emu(k, "/__emu/power", { on: true });
    }
    for (const c of Object.values(this.ctl)) if (c.outlet) {
      await fetch(`${this.ha.url}/api/services/switch/turn_on`, { method: "POST", headers: { authorization: "Bearer " + HA_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ entity_id: c.outlet }) }).catch(() => {});
    }
    for (const k of Object.keys(this.ctl)) {
      const t0 = Date.now();
      for (;;) { const st = await this.emuState(k).catch(() => null); if (st?.power && !st.booting) break; if (Date.now() - t0 > 10000) throw new Error(`${k} did not come back`); await sleep(100); }
    }
  }
}
