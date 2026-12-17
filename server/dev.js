#!/usr/bin/env node
// Local development without Docker (npm run dev):
//   4 virtual controllers (9101-9104, one a 16x16 matrix) + mock Home Assistant (9200) + the studio (8080),
//   data in ./.dev-data, seeded on first run with the controllers, their
//   outlets, the Home Assistant settings and a few Home Assistant devices
//   (the mock's Govee strips, Hue lamp and patio plug; seeded once devices.json is missing).
//
//   node server/dev.js [--seed-only] [--emu-host 127.0.0.1] [--ha-url http://127.0.0.1:9200] [--fresh]
//
// --seed-only only writes the seed data (used by docker-compose.dev.yml).
// --fresh     deletes the dev data first.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomic } from "./lib/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const seedOnly = args.includes("--seed-only");
const emuHost = opt("--emu-host", "127.0.0.1");
const haUrl = opt("--ha-url", "http://127.0.0.1:9200");
const dataDir = path.resolve(process.env.DATA_DIR || path.join(ROOT, ".dev-data"));
const port = Number(process.env.PORT) || 8080;

const CONTROLLERS = [
  { id: "c_roof", name: "Roofline", port: 9101, leds: 300, color: "#6aa8ff", outlet: "switch.roofline_outlet" },
  { id: "c_tree", name: "Tree", port: 9102, leds: 200, color: "#7be0a0", outlet: "switch.tree_outlet" },
  { id: "c_prch", name: "Porch", port: 9103, leds: 60, color: "#ffb86a", outlet: null },
  { id: "c_mtrx", name: "Matrix", port: 9104, leds: 256, color: "#d49bff", outlet: null, matrix: "16x16" },
];

// Home Assistant devices, on the mock's demo entities (emu/ha-mock.js DEMO_ENTITIES)
const DEVICES = [
  { id: "d_prch", name: "Porch strip", color: "#4cc38a", entities: ["light.govee_porch_strip"] },
  { id: "d_segs", name: "Govee strip", color: "#c49bff", entities: ["light.govee_strip_seg_1", "light.govee_strip_seg_2", "light.govee_strip_seg_3"] },
  { id: "d_lamp", name: "Hue lamp", color: "#ffe36a", entities: ["light.hue_lamp"] },
  { id: "d_plug", name: "Patio plug", color: "#6ae0e0", entities: ["switch.patio_plug"] },
];

async function seed() {
  if (args.includes("--fresh")) fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const f = n => path.join(dataDir, n);
  if (!fs.existsSync(f("controllers.json"))) {
    await writeAtomic(f("controllers.json"), JSON.stringify({ controllers: CONTROLLERS.map((c, i) => ({
      id: c.id, name: c.name, host: `${emuHost}:${c.port}`, color: c.color,
      outlet: c.outlet ? { entity_id: c.outlet, offDelaySec: 3, bootWaitSec: 15 } : null, order: i,
      ddpPort: c.port,        // the virtual controllers take DDP on the UDP port with their HTTP port's number
    })) }, null, 1));
    console.log(`dev: seeded ${CONTROLLERS.length} virtual controllers in ${dataDir}`);
  } else {
    // dev data from before shows: give the seeded virtual controllers their DDP port
    const d = JSON.parse(fs.readFileSync(f("controllers.json"), "utf8"));
    let n = 0;
    for (const c of d.controllers || []) {
      const seedC = CONTROLLERS.find(x => x.id === c.id);
      if (seedC && c.ddpPort === undefined && c.host === `${emuHost}:${seedC.port}`) { c.ddpPort = seedC.port; n++; }
    }
    if (n) { await writeAtomic(f("controllers.json"), JSON.stringify(d, null, 1)); console.log(`dev: set the DDP port of ${n} virtual controllers`); }
  }
  if (!fs.existsSync(f("devices.json"))) {
    await writeAtomic(f("devices.json"), JSON.stringify({ devices: DEVICES.map((d, i) => ({ ...d, order: i })) }, null, 1));
    console.log(`dev: seeded ${DEVICES.length} Home Assistant devices`);
  }
  if (!fs.existsSync(f("settings.json"))) {
    await writeAtomic(f("settings.json"), JSON.stringify({ location: { lat: 40.7128, lon: -74.006 }, ha: { url: haUrl, token: "test" } }, null, 1));
    console.log(`dev: Home Assistant → ${haUrl} (mock, token "test")`);
  }
}

function waitPort(p, ms = 15000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect(p, "127.0.0.1");
      s.once("connect", () => { s.destroy(); resolve(); });
      s.once("error", () => { s.destroy(); if (Date.now() - t0 > ms) reject(new Error(`port ${p} did not open`)); else setTimeout(tryOnce, 200); });
    };
    tryOnce();
  });
}

const children = [];
function run(name, file, argv, env = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, file), ...argv], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = `[${name}] `;
  for (const s of [child.stdout, child.stderr]) {
    let buf = "";
    s.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { process.stdout.write(prefix + buf.slice(0, i) + "\n"); buf = buf.slice(i + 1); } });
  }
  child.on("exit", (code, sig) => { console.log(`${prefix}exited (${sig || code})`); if (!stopping) stop(1); });
  children.push(child);
  return child;
}

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 1500).unref();
  Promise.all(children.map(c => c.exitCode !== null ? null : new Promise(r => c.once("exit", r)))).then(() => process.exit(code));
}

await seed();
if (!seedOnly) {
  process.on("SIGINT", () => stop(0));
  process.on("SIGTERM", () => stop(0));
  const emuArgs = CONTROLLERS.flatMap(c => ["--port", String(c.port), "--name", c.name, "--leds", String(c.leds), ...(c.matrix ? ["--matrix", c.matrix] : []), "--model", "gl-c-015wl-d"]);   // like the Gledopto boxes in use
  if (fs.existsSync(path.join(ROOT, "emu/wled-emu.js"))) run("emu", "emu/wled-emu.js", emuArgs);
  else console.warn("dev: emu/wled-emu.js not found, starting without virtual controllers");
  run("ha", "emu/ha-mock.js", ["--port", "9200", "--token", "test",
    "--link", `switch.roofline_outlet=http://127.0.0.1:9101`, "--link", `switch.tree_outlet=http://127.0.0.1:9102`]);
  try { await waitPort(9200); for (const c of CONTROLLERS) await waitPort(c.port); }
  catch (e) { console.warn("dev: " + e.message); }
  run("studio", "server/index.js", [], { PORT: String(port), DATA_DIR: dataDir });
  await waitPort(port).catch(() => {});
  console.log(`\ndev: open http://localhost:${port}/   (Ctrl-C stops everything)\n`);
}
