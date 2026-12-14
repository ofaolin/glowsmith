#!/usr/bin/env node
// Screenshots for the README and the GitHub Pages site (docs/screenshots/).
//
//   cd test/e2e && npm install && npx playwright install chromium   # once
//   node tools/screenshots.mjs [--out docs/screenshots] [--keep]
//
// Starts its own stack on unused ports (virtual controllers 9301-9304, mock Home
// Assistant 9400, Glowsmith 8090, data in a temp dir), so a running `npm run dev`
// is left alone. Seeds a demo house: a layout traced over a public-domain photo
// (test/vision/photos/craftsman-bungalow.jpg), a spiral tree, a 16x16 matrix, a
// few schedules and an effect on every controller, then captures each page.
// --keep leaves the stack running afterwards (Ctrl-C stops it).
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const OUT = path.resolve(ROOT, args.includes("--out") ? args[args.indexOf("--out") + 1] : "docs/screenshots");
const KEEP = args.includes("--keep");
const PORT = 8090, HA = 9400;
const CTL = [
  { id: "c_roof", name: "Roofline", port: 9301, leds: 300, color: "#6aa8ff", outlet: "switch.roofline_outlet" },
  { id: "c_tree", name: "Tree", port: 9302, leds: 200, color: "#7be0a0", outlet: "switch.tree_outlet" },
  { id: "c_prch", name: "Porch", port: 9303, leds: 60, color: "#ffb86a", outlet: null },
  { id: "c_mtrx", name: "Matrix", port: 9304, leds: 256, color: "#d49bff", outlet: null, matrix: "16x16" },
];
const TZ = "America/New_York";

let chromium;
try { ({ chromium } = await import(path.join(ROOT, "test/e2e/node_modules/playwright/index.mjs"))); }
catch { console.error("Playwright not found: cd test/e2e && npm install && npx playwright install chromium"); process.exit(1); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const portFree = p => new Promise(r => { const s = net.createServer(); s.once("error", () => r(false)); s.listen(p, "127.0.0.1", () => s.close(() => r(true))); });
const answers = p => new Promise(r => { const s = net.connect(p, "127.0.0.1"); s.once("connect", () => { s.destroy(); r(true); }); s.once("error", () => { s.destroy(); r(false); }); });
const waitPort = async p => { for (let i = 0; i < 150; i++) { if (await answers(p)) return; await sleep(100); } throw new Error(`port ${p} did not open`); };
for (const p of [PORT, HA, ...CTL.map(c => c.port)]) if (!(await portFree(p)) || await answers(p)) { console.error(`port ${p} is in use`); process.exit(1); }

// ------------------------------------------------------------------ stack ---
const data = fs.mkdtempSync(path.join(os.tmpdir(), "glowsmith-shots-"));
const write = (f, o) => fs.writeFileSync(path.join(data, f), JSON.stringify(o, null, 1));
write("controllers.json", { controllers: CTL.map((c, i) => ({ id: c.id, name: c.name, host: `127.0.0.1:${c.port}`, color: c.color,
  outlet: c.outlet ? { entity_id: c.outlet, offDelaySec: 3, bootWaitSec: 15 } : null, order: i })) });
write("settings.json", { location: { lat: 40.7128, lon: -74.006 }, ha: { url: `http://127.0.0.1:${HA}`, token: "test" }, onboarded: true,
  colorSets: { holidays: ["christmas", "halloween", "july4"], teams: [] } });

const children = [];
const run = (file, argv, env = {}) => {
  const c = spawn(process.execPath, [path.join(ROOT, file), ...argv], { cwd: ROOT, env: { ...process.env, ...env }, stdio: "ignore" });
  children.push(c);
};
const stop = () => { for (const c of children) if (c.exitCode === null) c.kill("SIGTERM"); fs.rmSync(data, { recursive: true, force: true }); };
process.on("SIGINT", () => { stop(); process.exit(0); });
process.on("uncaughtException", e => { console.error(e); stop(); process.exit(1); });
process.on("unhandledRejection", e => { console.error(e); stop(); process.exit(1); });

run("emu/wled-emu.js", CTL.flatMap(c => ["--port", String(c.port), "--name", c.name, "--leds", String(c.leds), ...(c.matrix ? ["--matrix", c.matrix] : [])]));
run("emu/ha-mock.js", ["--port", String(HA), "--token", "test", ...CTL.filter(c => c.outlet).flatMap(c => ["--link", `${c.outlet}=http://127.0.0.1:${c.port}`])]);
await waitPort(HA); for (const c of CTL) await waitPort(c.port);
run("server/index.js", [], { PORT: String(PORT), DATA_DIR: data, TZ });
await waitPort(PORT);

// ------------------------------------------------------------------- seed ---
const BASE = `http://localhost:${PORT}`;
const api = async (m, p, b) => {
  const r = await fetch(BASE + p, { method: m, headers: { "content-type": "application/json" }, body: b && JSON.stringify(b) });
  if (!r.ok) throw new Error(`${m} ${p}: ${r.status} ${await r.text()}`);
  return r.json();
};
const wled = (port, st) => fetch(`http://127.0.0.1:${port}/json/state`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(st) });

const photo = "data:image/jpeg;base64," + fs.readFileSync(path.join(ROOT, "test/vision/photos/craftsman-bungalow.jpg")).toString("base64");
const k = 1600 / 1024, P = pts => pts.map(([x, y]) => [Math.round(x * k), Math.round(y * k)]);   // photo px → layout units
await api("POST", "/api/layouts", {
  name: "Front of house", canvas: { w: 1600, h: 1200 },
  background: { src: photo, x: 0, y: 0, w: 1600, h: 1200, opacity: 0.6, locked: true, style: "photo" },
  runs: [
    { id: "r1", name: "Front gable", controllerId: "c_roof", start: 0, count: 70, points: P([[72, 345], [124, 116], [245, 180]]), bulbSize: 12 },
    { id: "r2", name: "Porch eave", controllerId: "c_roof", start: 70, count: 110, points: P([[245, 182], [738, 238]]), bulbSize: 12 },
    { id: "r3", name: "Upper gable", controllerId: "c_roof", start: 180, count: 80, points: P([[478, 178], [690, 92], [805, 150]]), bulbSize: 12 },
    { id: "r4", name: "Window", controllerId: "c_prch", start: 0, count: 60, closed: true, points: P([[762, 322], [908, 322], [908, 446], [762, 446]]), bulbSize: 10 },
  ],
  sections: [
    { id: "s1", name: "Gables", color: "#6aa8ff", controllerId: "c_roof", ranges: [[0, 70], [180, 260]] },
    { id: "s2", name: "Porch eave", color: "#ffb86a", controllerId: "c_roof", ranges: [[70, 180]] },
    { id: "s3", name: "Window", color: "#7be0a0", controllerId: "c_prch", ranges: [[0, 60]] },
  ],
});
const spiral = [];
for (let i = 0; i <= 300; i++) { const t = i / 300, r = 40 + 300 * t, a = t * Math.PI * 10; spiral.push([Math.round(400 + r * Math.sin(a)), Math.round(100 + 1000 * t + 40 * Math.cos(a))]); }
await api("POST", "/api/layouts", { name: "Tree", canvas: { w: 800, h: 1200 },
  runs: [{ id: "t1", name: "Tree", controllerId: "c_tree", start: 0, count: 200, points: spiral, bulbSize: 12 }],
  sections: [{ id: "ts1", name: "Top", color: "#ffe36a", controllerId: "c_tree", ranges: [[0, 60]] }, { id: "ts2", name: "Bottom", color: "#7be0a0", controllerId: "c_tree", ranges: [[60, 200]] }] });
await api("POST", "/api/layouts", { name: "Matrix panel", canvas: { w: 600, h: 600 },
  runs: [{ id: "m1", name: "Panel", controllerId: "c_mtrx", start: 0, count: 256, shape: "matrix",
    matrix: { x: 50, y: 50, w: 500, h: 500, cols: 16, rows: 16, serpentine: true, origin: "tl" }, bulbSize: 18 }] });

// what the lights are doing (WLED effect ids: 13 Theater, 80 Twinklefox, 102 Candle Multi, 152 DNA)
await wled(9301, { on: true, bri: 200, seg: [{ id: 0, fx: 13, sx: 60, ix: 128, pal: 0, col: [[255, 30, 20], [20, 210, 70], [255, 200, 120]] }] });
await wled(9302, { on: true, bri: 220, seg: [{ id: 0, fx: 80, sx: 120, ix: 180, pal: 0, col: [[255, 170, 60], [20, 180, 60], [200, 20, 30]] }] });
await wled(9303, { on: true, bri: 200, seg: [{ id: 0, fx: 102, sx: 100, ix: 200, pal: 35 }] });
await wled(9304, { on: true, bri: 180, seg: [{ id: 0, fx: 152, sx: 120, ix: 200, pal: 6 }] });

const all = CTL.map(c => c.id), every = [0, 1, 2, 3, 4, 5, 6], weekdays = [1, 2, 3, 4, 5];
for (const s of [
  { name: "Lights on at sunset", controllers: all, trigger: { type: "sun", event: "sunset", offsetMin: -15, days: every }, action: { type: "power", on: true } },
  { name: "Lights off", controllers: all, trigger: { type: "time", time: "23:00", days: every }, action: { type: "power", on: false } },
  { name: "Christmas tree", controllers: ["c_tree"], trigger: { type: "sun", event: "sunset", offsetMin: 0, days: every }, season: { from: "11-25", to: "01-06" }, action: { type: "brightness", bri: 220 } },
  { name: "Weekend late show", controllers: ["c_roof", "c_mtrx"], trigger: { type: "time", time: "21:30", days: [5, 6] }, action: { type: "brightness", bri: 255 } },
  { name: "Early morning glow", controllers: ["c_prch"], trigger: { type: "time", time: "05:30", days: weekdays }, action: { type: "power", on: true } },
  { name: "Off at sunrise", controllers: ["c_prch"], trigger: { type: "sun", event: "sunrise", offsetMin: 0, days: weekdays }, action: { type: "power", on: false } },
]) await api("POST", "/api/schedules", { enabled: true, season: null, ...s });

// ---------------------------------------------------------------- capture ---
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: "dark", timezoneId: TZ };
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: "dark", timezoneId: TZ };
// photo-heavy pages as JPEG (a 2x PNG of a photo is several MB), the rest as PNG
const shot = (p, name) => p.screenshot({ path: path.join(OUT, name), ...(name.endsWith(".jpg") ? { type: "jpeg", quality: 85 } : {}) })
  .then(() => console.log("  " + path.relative(ROOT, path.join(OUT, name))));
async function page(opts) {
  const ctx = await browser.newContext(opts);
  const p = await ctx.newPage();
  p.on("pageerror", e => console.warn("page error:", e.message));
  return p;
}

let p = await page(desktop);
await p.goto(BASE + "/"); await sleep(5000);
await shot(p, "dashboard.jpg");
await p.goto(BASE + "/layout.html"); await sleep(2500);
await p.locator("[data-mode=live]").click(); await sleep(3000);
await shot(p, "layouts.jpg");
await p.goto(BASE + "/schedules.html"); await sleep(2500);
await shot(p, "schedules.png");
await p.goto(BASE + "/settings.html"); await sleep(2500);
await shot(p, "settings.png");

// the Forge: one layer per run, each with its own look
await p.goto(BASE + "/studio.html?c=c_roof"); await sleep(2500);
const layer = n => p.locator(".st-layers").getByText(n, { exact: true });
await layer("Layer 1").click(); await p.getByRole("button", { name: "Delete" }).click(); await sleep(300);
await p.getByRole("button", { name: "One layer per run", exact: true }).click(); await sleep(500);
for (const [run, fx] of [["Upper gable", "Twinklefox"], ["Front gable", "Running"]]) {
  await layer(run).click(); await sleep(300);
  await p.getByRole("button", { name: /^Solid/ }).click();
  await p.getByPlaceholder(/Search all effects/).fill(fx); await sleep(300);
  await p.locator(".fxi", { hasText: new RegExp(`^\\W*${fx}\\W*$`) }).first().click();
  await p.getByRole("button", { name: "Done" }).click(); await sleep(300);
}
await layer("Porch eave").click(); await sleep(300);
await p.getByRole("button", { name: "Pattern", exact: true }).click();
await p.getByRole("button", { name: "Color sets" }).click(); await sleep(400);
await p.locator("button.gi", { hasText: "Christmas" }).click(); await sleep(300);
await p.locator(".si", { hasText: "Red, green & white" }).first().click(); await sleep(300);
await p.getByRole("button", { name: "Done" }).click(); await sleep(300);
if (await p.locator("[data-animbtn]").getAttribute("aria-pressed") !== "true") await p.locator("[data-animbtn]").click();
await sleep(2500);
await shot(p, "forge.png");
await layer("Upper gable").click(); await p.getByRole("button", { name: /^Twinklefox/ }).click(); await sleep(1500);
await shot(p, "forge-effects.png");
await p.keyboard.press("Escape");

await p.goto(BASE + "/setup.html"); await sleep(2500);
await shot(p, "setup.png");
await p.context().close();

p = await page(phone);
await p.goto(BASE + "/"); await sleep(4000);
await shot(p, "phone-dashboard.jpg");
await p.goto(BASE + "/studio.html?c=c_tree"); await sleep(4000);
await shot(p, "phone-forge.png");
await browser.close();

if (KEEP) console.log(`\nstack still running on ${BASE} (Ctrl-C stops it)`);
else stop();
