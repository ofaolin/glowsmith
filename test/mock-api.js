#!/usr/bin/env node
// Development mock of the Glowsmith server (docs/ARCHITECTURE.md), for
// working on www/ without the real backend. Zero dependencies.
//
//   node test/mock-api.js [--port 17080] [--emu c_roof=127.0.0.1:9101,c_tree=127.0.0.1:9102]
//
// Serves www/, implements /api/* with in-memory fake data (+ SSE), and
// /c/:id/* — proxied to a virtual controller when --emu maps that id, or
// answered by a small built-in stub WLED (JSON API, presets, uploads, /ws live view).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf("--" + k); return i >= 0 ? args[i + 1] : d; };
const PORT = +arg("port", 17080);
const WWW = path.resolve(__dirname, "..", "www");
const EMU = Object.fromEntries((arg("emu", "") || "").split(",").filter(Boolean).map(s => s.split("=")));
const EMPTY = args.includes("--empty");

/* ---------------------------------------------------------------- data */
const now = () => new Date().toISOString();
let controllers = EMPTY ? [] : [
  { id: "c_roof", name: "Roofline", host: "192.168.1.50", color: "#6aa8ff", outlet: null, order: 0 },
  { id: "c_tree", name: "Front tree", host: "192.168.1.51", color: "#4cc38a", outlet: { entity_id: "switch.tree_outlet", offDelaySec: 5, bootWaitSec: 30 }, order: 1 },
  { id: "c_porch", name: "Porch arch", host: "192.168.1.52", color: "#f0b44c", outlet: { entity_id: "switch.porch_outlet", offDelaySec: 5, bootWaitSec: 30 }, order: 2 },
  { id: "c_shed", name: "Garden shed", host: "192.168.1.77", color: "#c04dff", outlet: null, order: 3 },
];
let schedules = EMPTY ? [] : [
  { id: "s_1", name: "Evening lights on", enabled: true, controllers: ["c_roof", "c_tree"], trigger: { type: "sun", event: "sunset", offsetMin: -15, days: [0, 1, 2, 3, 4, 5, 6] }, season: { from: "11-15", to: "01-10" }, action: { type: "power", on: true }, lastRun: { at: new Date(Date.now() - 20 * 3600e3).toISOString(), ok: true, detail: "2 controllers on" } },
  { id: "s_2", name: "Christmas scene", enabled: true, controllers: ["c_roof"], trigger: { type: "time", time: "18:00", days: [5, 6] }, season: null, action: { type: "preset", ps: 1 }, lastRun: null },
  { id: "s_3", name: "Lights off", enabled: true, controllers: ["c_roof", "c_tree", "c_porch"], trigger: { type: "time", time: "23:30", days: [0, 1, 2, 3, 4, 5, 6] }, season: null, action: { type: "power", on: false }, lastRun: { at: new Date(Date.now() - 4 * 3600e3).toISOString(), ok: false, detail: "Porch arch: no answer after 30 s" } },
  { id: "s_4", name: "Dim at night", enabled: false, controllers: ["c_tree"], trigger: { type: "time", time: "22:00", days: [1, 2, 3, 4, 5] }, season: null, action: { type: "brightness", bri: 60 }, lastRun: null },
];
let settings = { location: EMPTY ? null : { lat: 40.76, lon: -111.89 }, ha: EMPTY ? null : { url: "http://homeassistant.local:8123", token: "secret" } };
let layouts = [];
let log = [
  { at: new Date(Date.now() - 4 * 3600e3).toISOString(), kind: "schedule", scheduleId: "s_3", controllerId: "c_porch", ok: false, msg: "Lights off: Porch arch didn't answer after 30 s" },
  { at: new Date(Date.now() - 4 * 3600e3 + 2000).toISOString(), kind: "schedule", scheduleId: "s_3", controllerId: "c_roof", ok: true, msg: "Lights off: Roofline off" },
  { at: new Date(Date.now() - 20 * 3600e3).toISOString(), kind: "schedule", scheduleId: "s_1", ok: true, msg: "Evening lights on: 2 controllers on" },
  { at: new Date(Date.now() - 26 * 3600e3).toISOString(), kind: "power", controllerId: "c_tree", ok: true, msg: "Front tree turned on (outlet, booted in 7 s)" },
];
// Home Assistant entities (lights carry their light attributes, like HA's states)
const NOSUP = { brightness: false, rgb: false, kelvin: false, effect: false };
const GOVEE_FX = ["Sunrise", "Sunset", "Aurora", "Rainbow", "Fireworks", "Candlelight", "Snowflake", "Christmas", "Halloween", "Party", "Breathe", "Ocean"];
const haEntities = [
  { entity_id: "switch.tree_outlet", name: "Tree outlet", state: "on", device_class: "outlet" },
  { entity_id: "switch.porch_outlet", name: "Porch outlet", state: "off", device_class: "outlet" },
  { entity_id: "switch.garage_plug", name: "Garage smart plug", state: "on", device_class: "outlet" },
  { entity_id: "light.patio_string", name: "Patio string lights", state: "off", brightness: 180, rgb: null, kelvin: null, effect: null, supports: { ...NOSUP, brightness: true } },
  { entity_id: "light.govee_porch_strip", name: "Govee porch strip", state: "on", brightness: 200, rgb: [255, 120, 30], kelvin: null, effect: null, supports: { brightness: true, rgb: true, kelvin: true, effect: true }, effect_list: GOVEE_FX, min_kelvin: 2000, max_kelvin: 9000 },
  ...[1, 2, 3].map(i => ({ entity_id: `light.govee_strip_seg_${i}`, name: `Govee strip segment ${i}`, state: "on", brightness: 255, rgb: [[255, 0, 0], [0, 255, 40], [255, 255, 255]][i - 1], kelvin: null, effect: null, supports: { brightness: true, rgb: true, kelvin: false, effect: false }, group: "Govee strip" })),
  { entity_id: "light.hue_lamp", name: "Hue lamp", state: "off", brightness: 120, rgb: null, kelvin: 2700, effect: null, supports: { brightness: true, rgb: false, kelvin: true, effect: false }, min_kelvin: 2200, max_kelvin: 6500 },
  { entity_id: "switch.patio_plug", name: "Patio plug", state: "off", device_class: "outlet" },
  { entity_id: "input_boolean.holiday_mode", name: "Holiday mode", state: "on" },
  { entity_id: "fan.porch_fan", name: "Porch fan", state: "off" },
];
for (const e of haEntities) { e.supports ||= { ...NOSUP }; e.effect_list ||= []; }
let devices = EMPTY ? [] : [
  { id: "d_govee", name: "Porch strip", color: "#ff8a3d", order: 0, entities: ["light.govee_porch_strip"] },
  { id: "d_segs", name: "Govee strip", color: "#c04dff", order: 1, entities: ["light.govee_strip_seg_1", "light.govee_strip_seg_2", "light.govee_strip_seg_3"] },
  { id: "d_hue", name: "Hue lamp", color: "#f0b44c", order: 2, entities: ["light.hue_lamp"] },
  { id: "d_patio", name: "Patio plug", color: "#4cc38a", order: 3, entities: ["switch.patio_plug"] },
];
const haCalls = [];
const discoverable = [
  { host: "192.168.1.50", name: "Roofline", mac: "a8032a1b2c3d" },
  { host: "192.168.1.63", name: "WLED-Kitchen", mac: "a8032a9f8e7d" },
  { host: "192.168.1.64", name: "Window matrix", mac: "a8032a112233" },
];
const uid = p => p + "_" + crypto.randomBytes(3).toString("hex");

/* ------------------------------------------------- stub WLED controllers */
const FX = ["Solid", "Blink", "Breathe", "Wipe", "Wipe Random", "Random Colors", "Sweep", "Dynamic", "Colorloop", "Rainbow", "Scan", "Scan Dual", "Fade", "Theater", "Theater Rainbow", "Running", "Saw", "Twinkle", "Dissolve", "Dissolve Rnd", "Sparkle", "Sparkle Dark", "Sparkle+", "Strobe", "Strobe Rainbow", "Strobe Mega", "Blink Rainbow", "Android", "Chase", "Chase Random", "Chase Rainbow", "Chase Flash", "Chase Flash Rnd", "Rainbow Runner", "Colorful", "Traffic Light", "Sweep Random", "Chase 2", "Aurora", "Stream", "Scanner", "Lighthouse", "Fireworks", "Rain", "Tetrix", "Fire Flicker", "Gradient", "Loading", "Rolling Balls", "Fairy", "Two Dots", "Fairytwinkle", "Running Dual", "RSVD", "Chase 3", "Tri Wipe", "Tri Fade", "Lightning", "ICU", "Multi Comet", "Scanner Dual", "Stream 2", "Oscillate", "Pride 2015", "Juggle", "Palette", "Fire 2012", "Colorwaves", "Bpm", "Fill Noise", "Noise 1", "Noise 2", "Noise 3", "Noise 4", "Colortwinkles", "Lake", "Meteor", "Meteor Smooth", "Railway", "Ripple", "Twinklefox", "Twinklecat", "Halloween Eyes", "Solid Pattern", "Solid Pattern Tri", "Spots", "Spots Fade", "Glitter", "Candle", "Fireworks Starburst", "Fireworks 1D", "Bouncing Balls", "Sinelon", "Sinelon Dual", "Sinelon Rainbow", "Popcorn", "Drip", "Plasma", "Percent", "Ripple Rainbow", "Heartbeat", "Pacifica", "Candle Multi", "Solid Glitter", "Sunrise", "Phased", "Twinkleup", "Noise Pal", "Sine", "Phased Noise", "Flow", "Chunchun", "Dancing Shadows", "Washing Machine", "Rotozoomer", "Blends", "TV Simulator", "Dynamic Smooth", "Black Hole", "GEQ", "Gravimeter"];
const FXD = FX.map(n => {
  if (n === "Solid") return "";
  if (n === "RSVD") return "";
  if (/^(Rainbow|Colorloop|Rainbow Runner|Chase Rainbow|Theater Rainbow|Blink Rainbow|Strobe Rainbow|Sinelon Rainbow|Pride 2015|Flow)$/.test(n)) return "!,!;;!";
  if (/^(Aurora|Pacifica|Lake|Fire 2012|Colorwaves|Bpm|Juggle|Palette|Noise Pal|Plasma|Blends|Phased Noise|Fill Noise)$/.test(n)) return "!,!;;!";
  if (/^(Noise 1|Noise 2|Noise 3|Noise 4|TV Simulator|Rotozoomer)$/.test(n)) return "!,!;;";
  if (n === "Black Hole") return "Fade rate,Outer Y freq.,Outer X freq.,Inner X freq.,Inner Y freq.,Solid;;;2";
  if (n === "GEQ") return "Fade speed,Ripple decay,# of bands,,,Color bars;!,,Peaks;!;2f;c1=255,c2=64,pal=11,si=0";
  if (n === "Gravimeter") return "Rate of fall,Sensitivity;!,!;!;1v;ix=128,m12=2,si=0";
  if (n === "Sunrise") return "Time [min],Width;;!;;sx=60";
  if (n === "Candle" || n === "Candle Multi") return "!,!;!,!;!;01;sx=96,ix=224,pal=0";
  if (n === "Bouncing Balls") return "Gravity,# of balls,,,,,Overlay;!,!,!;!;1;m12=1";
  if (n === "Percent") return ",% of fill,,,,One color;!,!;!";
  return "!,!;!,!,!;!";
});
const PALS = ["Default", "* Random Cycle", "* Color 1", "* Colors 1&2", "* Color Gradient", "* Colors Only", "Party", "Cloud", "Lava", "Ocean", "Forest", "Rainbow", "Rainbow Bands", "Sunset", "Rivendell", "Breeze", "Red & Blue", "Yellowout", "Analogous", "Splash", "Pastel", "Sunset 2", "Beach", "Vintage", "Departure", "Landscape", "Beech", "Sherbet", "Hult", "Hult 64", "Drywet", "Jul", "Grintage", "Rewhi", "Tertiary", "Fire", "Icefire", "Cyane", "Light Pink", "Autumn", "Magenta", "Magred", "Yelmag", "Yelblu", "Orange & Teal", "Tiamat", "April Night", "Orangery", "C9", "Sakura", "Aurora", "Atlantica", "C9 2", "C9 New", "Temperature", "Aurora 2", "Retro Clown", "Candy", "Toxy Reaf", "Fairy Reaf", "Semi Blue", "Pink Candy", "Red Reaf", "Aqua Flash", "Yelblu Hot", "Lite Light", "Red Flash", "Blink Red", "Red Shift", "Red Tide", "Candy2"];
function palx() {
  const p = { 0: [[0, 85, 0, 171], [42, 132, 0, 124], [84, 181, 0, 75], [127, 229, 0, 27], [170, 232, 23, 0], [212, 171, 85, 0], [255, 85, 0, 171]], 1: ["r", "r", "r", "r"], 2: ["c1"], 3: ["c1", "c1", "c2", "c2"], 4: ["c3", "c2", "c1"], 5: ["c1", "c2", "c3"] };
  for (let i = 6; i < PALS.length; i++) {
    const h = (i * 47) % 360, stops = [];
    for (let k = 0; k < 4; k++) { const [r, g, b] = hsl((h + k * 50) % 360, 0.9, 0.5); stops.push([Math.round(k * 255 / 3), r, g, b]); }
    p[i] = stops;
  }
  return p;
}
function hsl(h, s, l) { const a = s * Math.min(l, 1 - l), f = n => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); }; return [f(0), f(8), f(4)]; }
const PALX = palx();

function makeWled(id, name, count, segs, presets) {
  const seg = segs.map((s, i) => ({ id: i, start: 0, stop: count, len: count, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, cct: 127, col: [[255, 160, 80], [0, 0, 0], [0, 0, 0]], fx: 0, sx: 128, ix: 128, pal: 0, c1: 128, c2: 128, c3: 16, sel: i === 0, rev: false, mi: false, o1: false, o2: false, o3: false, ...s }));
  return {
    id, alive: true, files: {}, ws: new Set(), lvClient: null, pmt: 1700000000,
    presetsText: JSON.stringify(presets),
    state: { on: true, bri: 160, transition: 7, ps: -1, pl: -1, nl: { on: false }, lor: 0, mainseg: 0, seg },
    info: { ver: "0.14.4", vid: 2405180, name, leds: { count, pwr: 1450, fps: 42, maxpwr: 5000, maxseg: 32, rgbw: false }, str: false, udpport: 21324, live: false, ws: 0, fxcount: FX.length, palcount: PALS.length, wifi: { bssid: "", rssi: -58, signal: 84, channel: 6 }, fs: { u: 24, t: 983, pmt: 1700000000 }, arch: "esp32", core: "v3.3.6", freeheap: 182000, uptime: 3600, brand: "WLED", product: "FOSS", mac: "a8032a" + id.slice(-4).padEnd(6, "0"), ip: "192.168.1.50" },
  };
}
const RGW = [[255, 0, 0], [0, 255, 32], [255, 255, 255]];
const wleds = {
  c_roof: makeWled("c_roof", "Roofline", 300,
    RGW.map((c, i) => ({ start: i, stop: 300, grp: 1, spc: 2, col: [c, [0, 0, 0], [0, 0, 0]], n: "Color " + (i + 1) })),
    { 0: {}, 1: { n: "Christmas classic", on: true, bri: 160, seg: RGW.map((c, i) => ({ id: i, start: i, stop: 300, grp: 1, spc: 2, col: [c, [0, 0, 0], [0, 0, 0]], fx: 0 })) },
      2: { n: "Warm white", on: true, bri: 200, seg: [{ id: 0, start: 0, stop: 300, col: [[255, 170, 90], [0, 0, 0], [0, 0, 0]], fx: 0 }, { id: 1, stop: 0 }, { id: 2, stop: 0 }] },
      3: { n: "Candy cane chase", on: true, seg: [{ id: 0, start: 0, stop: 300, col: [[255, 0, 0], [255, 255, 255], [0, 0, 0]], fx: 28, sx: 160 }] },
      4: { n: "Halloween", on: true, seg: [{ id: 0, start: 0, stop: 300, col: [[255, 80, 0], [128, 0, 255], [0, 0, 0]], fx: 17 }] },
      5: { n: "Evening rotation", on: true, playlist: { ps: [1, 2, 3], dur: [600, 600, 600], transition: [10, 10, 10], repeat: 0, end: 0 } } }),
  c_tree: makeWled("c_tree", "Front tree", 200,
    [{ start: 0, stop: 200, fx: 74, col: [[0, 200, 40], [255, 180, 0], [255, 0, 0]], pal: 5 }],
    { 0: {}, 1: { n: "Twinkle", on: true, seg: [{ id: 0, fx: 74 }] }, 2: { n: "Solid green", on: true, seg: [{ id: 0, fx: 0, col: [[0, 200, 40]] }] } }),
  c_porch: makeWled("c_porch", "Porch arch", 120, [{ fx: 0, col: [[255, 120, 40], [0, 0, 0], [0, 0, 0]] }], { 0: {} }),
  c_shed: makeWled("c_shed", "Garden shed", 60, [{ fx: 0 }], { 0: {} }),
};
wleds.c_tree.state.ps = 1;
wleds.c_roof.state.ps = 1;
wleds.c_shed.alive = false;
// the studio's shared settings file on each controller (v1 format; WLED 404s when it doesn't exist yet)
for (const w of Object.values(wleds)) w.files["/wled-studio.json"] = JSON.stringify({ v: 1, favFx: w.id === "c_roof" ? [28, 17, 74] : [], favColors: ["#ff0000", "#00ff20", "#ffffff", "#ffb060"], mySets: [], folders: { scenes: w.id === "c_roof" ? ["Holidays"] : [], playlists: [] }, inFolder: { scenes: w.id === "c_roof" ? { 1: "Holidays", 4: "Holidays" } : {}, playlists: {} }, effects: [] });            // unreachable

/* -------------------------------------------------------------- status */
const outletState = { c_tree: "on", c_porch: "off" };
function statusOf(c) {
  const w = wleds[c.id];
  const outlet = c.outlet ? { entity_id: c.outlet.entity_id, state: outletState[c.id] || "off" } : null;
  const booting = bootingIds.has(c.id), shutting = shuttingIds.has(c.id);
  const online = !!w && w.alive && (!outlet || outlet.state === "on") && !booting;
  return {
    id: c.id, online, lastSeen: online ? now() : new Date(Date.now() - 3 * 3600e3).toISOString(), latencyMs: online ? 38 + Math.round(Math.random() * 40) : null,
    error: online ? null : booting ? null : outlet && outlet.state === "off" ? "powered off" : "no answer (timeout)",
    info: w && online ? { name: w.info.name, ver: w.info.ver, leds: { count: w.info.leds.count, maxseg: 32 }, ip: c.host, mac: w.info.mac, arch: "esp32" } : null,
    state: w && online ? { on: w.state.on, bri: w.state.bri, ps: w.state.ps, pl: w.state.pl } : null,
    outlet,
    power: booting ? "booting" : shutting ? "shutting-down" : !online ? (outlet && outlet.state === "off" ? "off" : "unknown") : w.state.on ? "on" : "off",
  };
}
const bootingIds = new Set(), shuttingIds = new Set();

/* ----------------------------------------------------------------- SSE */
const sseClients = new Set();
function emit(event, data) { const s = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const r of sseClients) r.write(s); }
setInterval(() => emit("ping", { t: Date.now() }), 25000);
const pushStatus = id => { const c = controllers.find(x => x.id === id); if (c) emit("status", statusOf(c)); };
function addLog(e) { e.at = now(); log.unshift(e); log = log.slice(0, 300); emit("log", e); }

/* ------------------------------------------------------------- helpers */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8", ".jpg": "image/jpeg", ".ico": "image/x-icon" };
function send(res, code, obj, headers = {}) { const b = typeof obj === "string" ? obj : JSON.stringify(obj); res.writeHead(code, { "Content-Type": typeof obj === "string" ? "text/plain" : "application/json", "Cache-Control": "no-store", ...headers }); res.end(b); }
function body(req) { return new Promise(r => { const ch = []; req.on("data", c => ch.push(c)); req.on("end", () => r(Buffer.concat(ch))); }); }
async function json(req) { const b = await body(req); try { return JSON.parse(b.toString() || "{}"); } catch { return {}; } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
function nextTimes(s, days) {
  const out = [], t0 = new Date();
  for (let d = 0; d < days; d++) {
    const day = new Date(t0); day.setDate(t0.getDate() + d);
    if (!s.trigger.days.includes(day.getDay())) continue;
    let hh, mm;
    if (s.trigger.type === "time") [hh, mm] = s.trigger.time.split(":").map(Number);
    else { const base = s.trigger.event === "sunset" ? 17 * 60 + 2 : 7 * 60 + 41; const m = base + (s.trigger.offsetMin || 0); hh = Math.floor(m / 60); mm = m % 60; }
    day.setHours(hh, mm, 0, 0);
    if (day > t0) out.push(day);
  }
  return out;
}

/* ------------------------------------------------- Home Assistant devices */
const DOMAINS = ["light", "switch", "input_boolean", "fan"];
function checkDevice(b) {
  if (!b.name || !String(b.name).trim()) return "Give the device a name";
  if (!Array.isArray(b.entities) || !b.entities.length || b.entities.length > 16) return "Choose 1 to 16 Home Assistant entities";
  const bad = b.entities.find(id => !DOMAINS.includes(String(id).split(".")[0]));
  if (bad) return `${bad} can't be used: only lights, switches, input booleans and fans`;
  const missing = b.entities.find(id => !haEntities.some(e => e.entity_id === id));
  if (missing) return `${missing} isn't in Home Assistant`;
  return null;
}
function deviceStatus(d) {
  const ents = d.entities.map(id => {
    const e = haEntities.find(x => x.entity_id === id);
    if (!e) return { entity_id: id, name: id, state: "unavailable", available: false, on: null, brightness: null, rgb: null, kelvin: null, effect: null, supports: { ...NOSUP }, effect_list: [], min_kelvin: null, max_kelvin: null };
    const available = e.state !== "unavailable", on = available ? e.state === "on" : null;
    return { entity_id: id, name: e.name, state: e.state, available, on, brightness: on && e.supports.brightness ? e.brightness : null,
      rgb: on ? e.rgb || null : null, kelvin: on ? e.kelvin || null : null, effect: on ? e.effect || null : null,
      supports: e.supports, effect_list: e.effect_list, min_kelvin: e.min_kelvin ?? null, max_kelvin: e.max_kelvin ?? null };
  });
  const avail = ents.filter(e => e.available);
  return { id: d.id, kind: d.entities.every(id => id.startsWith("light.")) ? "light" : "switch", available: avail.length > 0,
    on: avail.length ? avail.some(e => e.on) : null, entities: ents, updatedAt: now() };
}

/* ------------------------------------------------------------ /api/* */
async function handleApi(req, res, u) {
  const p = u.pathname, m = req.method;
  await sleep(60 + Math.random() * 120);
  let mm;
  if (p === "/api/health") return send(res, 200, { ok: true, version: "3.0.0-mock", uptime: process.uptime() });
  if (p === "/api/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    res.write(`event: hello\ndata: ${JSON.stringify({ version: "3.0.0-mock" })}\n\n`);
    sseClients.add(res); req.on("close", () => sseClients.delete(res)); return;
  }
  if (p === "/api/controllers" && m === "GET") return send(res, 200, { controllers });
  if (p === "/api/controllers" && m === "POST") {
    const b = await json(req); if (!b.name || !b.host) return send(res, 400, { error: "name and host are required" });
    const c = { id: uid("c"), name: b.name, host: b.host, color: b.color || "#6aa8ff", outlet: b.outlet || null, order: controllers.length };
    controllers.push(c); wleds[c.id] = makeWled(c.id, c.name, 150, [{ fx: 0, col: [[255, 140, 60], [0, 0, 0], [0, 0, 0]] }], { 0: {} });
    emit("controllers", { controllers }); return send(res, 200, c);
  }
  if (p === "/api/controllers/reorder" && m === "POST") {
    const { ids = [] } = await json(req); ids.forEach((id, i) => { const c = controllers.find(x => x.id === id); if (c) c.order = i; });
    controllers.sort((a, b) => a.order - b.order); emit("controllers", { controllers }); return send(res, 200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/controllers\/([^/]+)$/))) {
    const c = controllers.find(x => x.id === mm[1]); if (!c) return send(res, 404, { error: "no such controller" });
    if (m === "PATCH") { Object.assign(c, await json(req), { id: c.id }); emit("controllers", { controllers }); return send(res, 200, c); }
    if (m === "DELETE") { controllers = controllers.filter(x => x !== c); emit("controllers", { controllers }); return send(res, 200, { ok: true }); }
  }
  if ((mm = p.match(/^\/api\/controllers\/([^/]+)\/status$/))) { const c = controllers.find(x => x.id === mm[1]); return c ? send(res, 200, statusOf(c)) : send(res, 404, { error: "no such controller" }); }
  if (p === "/api/status") return send(res, 200, Object.fromEntries(controllers.map(c => [c.id, statusOf(c)])));
  if ((mm = p.match(/^\/api\/controllers\/([^/]+)\/power$/)) && m === "POST") {
    const c = controllers.find(x => x.id === mm[1]); if (!c) return send(res, 404, { error: "no such controller" });
    const { on } = await json(req), w = wleds[c.id];
    if (!w || !w.alive) { await sleep(2500); addLog({ kind: "power", controllerId: c.id, ok: false, msg: `${c.name}: no answer` }); return send(res, 504, { error: `${c.name} didn't answer. Is it plugged in and on the Wi-Fi?` }); }
    if (on) {
      if (c.outlet && outletState[c.id] !== "on") {
        outletState[c.id] = "on"; bootingIds.add(c.id); pushStatus(c.id);
        await sleep(3500); bootingIds.delete(c.id);
      }
      w.state.on = true; wsBroadcast(w);
    } else {
      w.state.on = false; wsBroadcast(w);
      if (c.outlet) { shuttingIds.add(c.id); pushStatus(c.id); await sleep(1500); shuttingIds.delete(c.id); outletState[c.id] = "off"; }
    }
    pushStatus(c.id); addLog({ kind: "power", controllerId: c.id, ok: true, msg: `${c.name} turned ${on ? "on" : "off"}` });
    return send(res, 200, statusOf(c));
  }
  if (p === "/api/probe" && m === "POST") {
    const { host = "" } = await json(req); await sleep(700);
    if (/^(192\.168\.1\.(5\d|6\d)|wled[\w.-]*|127\.0\.0\.1(:\d+)?|localhost(:\d+)?)$/.test(host.trim()))
      return send(res, 200, { ok: true, info: { name: discoverable.find(d => d.host === host)?.name || "WLED", ver: "0.14.4", leds: { count: 150, maxseg: 32 }, ip: host, mac: "a8032a000000", arch: "esp32" } });
    return send(res, 200, { ok: false, error: `No WLED answered at ${host} (timed out after 5 s)` });
  }
  if (p === "/api/discover") { await sleep(2200); return send(res, 200, { found: discoverable }); }

  if (p === "/api/schedules" && m === "GET") return send(res, 200, { schedules });
  if (p === "/api/schedules" && m === "POST") { const s = { id: uid("s"), enabled: true, lastRun: null, season: null, ...(await json(req)) }; schedules.push(s); emit("schedules", { schedules }); return send(res, 200, s); }
  if (p === "/api/schedules/upcoming") {
    const days = +u.searchParams.get("days") || 7;
    const next = schedules.filter(s => s.enabled).flatMap(s => nextTimes(s, days).map(at => ({ scheduleId: s.id, at: at.toISOString() }))).sort((a, b) => a.at.localeCompare(b.at));
    const sun = settings.location ? { sunrise: new Date(new Date().setHours(7, 41, 0, 0)).toISOString(), sunset: new Date(new Date().setHours(17, 2, 0, 0)).toISOString() } : null;
    return send(res, 200, { next, sun });
  }
  if ((mm = p.match(/^\/api\/schedules\/([^/]+)\/run$/)) && m === "POST") {
    const s = schedules.find(x => x.id === mm[1]); if (!s) return send(res, 404, { error: "no such schedule" });
    await sleep(900); s.lastRun = { at: now(), ok: true, detail: `${s.controllers.length} controller(s) done` };
    addLog({ kind: "schedule", scheduleId: s.id, ok: true, msg: `${s.name}: ran by hand` }); emit("schedules", { schedules }); return send(res, 200, { ok: true, lastRun: s.lastRun });
  }
  if ((mm = p.match(/^\/api\/schedules\/([^/]+)$/))) {
    const s = schedules.find(x => x.id === mm[1]); if (!s) return send(res, 404, { error: "no such schedule" });
    if (m === "PATCH") { Object.assign(s, await json(req), { id: s.id }); emit("schedules", { schedules }); return send(res, 200, s); }
    if (m === "DELETE") { schedules = schedules.filter(x => x !== s); emit("schedules", { schedules }); return send(res, 200, { ok: true }); }
  }
  if (p === "/api/log") return send(res, 200, { entries: log.slice(0, +u.searchParams.get("limit") || 100) });
  if (p === "/api/settings" && m === "GET") return send(res, 200, { location: settings.location, ha: settings.ha ? { url: settings.ha.url, tokenSet: !!settings.ha.token, ok: true } : { url: "", tokenSet: false } });
  if (p === "/api/settings" && m === "PUT") {
    const b = await json(req);
    if ("location" in b) settings.location = b.location;
    if (b.ha) settings.ha = { url: b.ha.url, token: b.ha.token ?? settings.ha?.token ?? null };
    return send(res, 200, { location: settings.location, ha: settings.ha ? { url: settings.ha.url, tokenSet: !!settings.ha.token } : null });
  }
  if (p === "/api/ha/test") { await sleep(800); return settings.ha?.url ? send(res, 200, settings.ha.token ? { ok: true, version: "2024.11.3" } : { ok: false, error: "401 Unauthorized: check the access token" }) : send(res, 200, { ok: false, error: "Home Assistant isn't set up yet" }); }
  if (p === "/api/ha/entities") { const doms = (u.searchParams.get("domain") || "").split(",").filter(Boolean); return send(res, 200, { entities: haEntities.filter(e => !doms.length || doms.includes(e.entity_id.split(".")[0])).map(e => ({ entity_id: e.entity_id, name: e.name, domain: e.entity_id.split(".")[0], supports: e.supports, effect_list: e.effect_list, device_class: e.device_class, group: e.group, min_kelvin: e.min_kelvin, max_kelvin: e.max_kelvin, state: e.entity_id === "switch.tree_outlet" ? outletState.c_tree : e.entity_id === "switch.porch_outlet" ? outletState.c_porch : e.state })) }); }

  if (p === "/api/devices" && m === "GET") return send(res, 200, { devices });
  if (p === "/api/devices/status") return send(res, 200, Object.fromEntries(devices.map(d => [d.id, deviceStatus(d)])));
  if (p === "/api/devices" && m === "POST") {
    const b = await json(req), err = checkDevice(b); if (err) return send(res, 400, { error: err });
    const d = { id: uid("d"), name: b.name.trim(), color: b.color || "#6aa8ff", order: devices.length, entities: b.entities };
    devices.push(d); emit("devices", { devices }); emit("device", deviceStatus(d)); return send(res, 200, d);
  }
  if (p === "/api/devices/reorder" && m === "POST") {
    const { ids = [] } = await json(req); ids.forEach((id, i) => { const d = devices.find(x => x.id === id); if (d) d.order = i; });
    devices.sort((a, b) => a.order - b.order); emit("devices", { devices }); return send(res, 200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/devices\/([^/]+)\/command$/)) && m === "POST") {
    const d = devices.find(x => x.id === mm[1]); if (!d) return send(res, 404, { error: "no such device" });
    if (!settings.ha?.token) return send(res, 503, { error: "Home Assistant isn't connected" });
    const b = await json(req);
    for (const id of b.entity_id ? [b.entity_id] : d.entities) {
      const e = haEntities.find(x => x.entity_id === id); if (!e || e.state === "unavailable") continue;
      const isLight = id.startsWith("light.");
      const on = b.on ?? (isLight && (b.brightness != null || b.rgb || b.kelvin || b.effect) ? true : undefined);
      if (on === undefined) continue;
      haCalls.push({ at: now(), service: `${id.split(".")[0]}.${on ? "turn_on" : "turn_off"}`, entity_id: id, data: b });
      e.state = on ? "on" : "off";
      if (on && isLight) {
        if (b.brightness != null && e.supports.brightness) e.brightness = b.brightness;
        if (b.rgb && e.supports.rgb) { e.rgb = b.rgb; e.kelvin = null; e.effect = null; }
        if (b.kelvin && e.supports.kelvin) { e.kelvin = b.kelvin; e.rgb = null; e.effect = null; }
        if (b.effect && e.supports.effect) e.effect = b.effect;
      }
    }
    await sleep(250);
    devices.filter(x => x.entities.some(id => (b.entity_id ? [b.entity_id] : d.entities).includes(id))).forEach(x => x !== d && emit("device", deviceStatus(x)));
    const st = deviceStatus(d); emit("device", st); return send(res, 200, st);
  }
  if ((mm = p.match(/^\/api\/devices\/([^/]+)$/))) {
    const d = devices.find(x => x.id === mm[1]); if (!d) return send(res, 404, { error: "no such device" });
    if (m === "GET") return send(res, 200, d);
    if (m === "PATCH") { const b = await json(req), err = checkDevice({ ...d, ...b }); if (err) return send(res, 400, { error: err }); Object.assign(d, b, { id: d.id }); emit("devices", { devices }); emit("device", deviceStatus(d)); return send(res, 200, d); }
    if (m === "DELETE") {
      devices = devices.filter(x => x !== d);
      let touched = false; for (const s of schedules) if (s.devices?.includes(d.id)) { s.devices = s.devices.filter(x => x !== d.id); touched = true; }
      emit("devices", { devices }); if (touched) emit("schedules", { schedules }); return send(res, 200, { ok: true });
    }
  }
  if (p === "/__mock/calls") return send(res, 200, { calls: haCalls });
  if (p === "/__mock/set" && m === "POST") {    // { entity_id, state?, brightness?, rgb?, ... } — an outside change in HA
    const b = await json(req), e = haEntities.find(x => x.entity_id === b.entity_id); if (!e) return send(res, 404, { error: "no such entity" });
    Object.assign(e, b); for (const d of devices) if (d.entities.includes(e.entity_id)) emit("device", deviceStatus(d));
    return send(res, 200, e);
  }

  if (p === "/api/layouts" && m === "GET") return send(res, 200, { layouts: layouts.map(l => ({ id: l.id, name: l.name, updatedAt: l.updatedAt, controllers: [...new Set((l.runs || []).map(r => r.controllerId))] })) });
  if (p === "/api/layouts" && m === "POST") { const l = { ...(await json(req)), id: uid("l"), updatedAt: now() }; layouts.push(l); emit("layouts", { id: l.id }); return send(res, 200, l); }
  if ((mm = p.match(/^\/api\/layouts\/([^/]+)$/))) {
    const i = layouts.findIndex(x => x.id === mm[1]);
    if (m === "GET") return i < 0 ? send(res, 404, { error: "no such layout" }) : send(res, 200, layouts[i]);
    if (m === "PUT") { const l = { ...(await json(req)), id: mm[1], updatedAt: now() }; if (i < 0) layouts.push(l); else layouts[i] = l; emit("layouts", { id: l.id }); return send(res, 200, l); }
    if (m === "DELETE") { if (i >= 0) layouts.splice(i, 1); emit("layouts", { id: mm[1] }); return send(res, 200, { ok: true }); }
  }
  return send(res, 404, { error: "unknown endpoint " + p });
}

/* ----------------------------------------------- /c/:id/* stub + proxy */
const queues = {};
function queued(id, fn) { const q = queues[id] || Promise.resolve(); const p = q.then(fn, fn); queues[id] = p.catch(() => {}); return p; }
function mergeSeg(w, list) {
  for (const s of list) {
    const id = s.id ?? w.state.mainseg ?? 0;
    const i = w.state.seg.findIndex(x => x.id === id);
    if (s.stop === 0) { if (i >= 0) w.state.seg.splice(i, 1); continue; }
    if (i >= 0) Object.assign(w.state.seg[i], s); else w.state.seg.push({ id, start: 0, stop: w.info.leds.count, grp: 1, spc: 0, of: 0, on: true, bri: 255, col: [[255, 160, 80], [0, 0, 0], [0, 0, 0]], fx: 0, sx: 128, ix: 128, pal: 0, c1: 128, c2: 128, c3: 16, ...s });
    if ("fx" in s) w.state.pl = -1;
  }
  w.state.seg.sort((a, b) => a.id - b.id);
}
function applyState(w, b) {
  if (b.ps != null && b.ps > 0) {
    const pr = JSON.parse(w.presetsText)[b.ps];
    if (pr) {
      if (pr.playlist) { w.state.pl = b.ps; const first = JSON.parse(w.presetsText)[pr.playlist.ps?.[0]]; if (first) applyState(w, { ...first, ps: undefined }); w.state.ps = pr.playlist.ps?.[0] ?? b.ps; }
      else { const { n, ...st } = pr; w.state.pl = -1; applyState(w, { ...st, ps: undefined }); w.state.ps = b.ps; }
    }
  }
  for (const k of ["on", "bri", "transition", "mainseg"]) if (k in b) w.state[k] = b[k];
  if (b.playlist) w.state.pl = 0;
  if (Array.isArray(b.seg)) { mergeSeg(w, b.seg); if (b.ps == null) w.state.ps = -1; }
}
function multipart(buf, ctype) {
  const bnd = "--" + /boundary=([^;]+)/.exec(ctype || "")?.[1];
  const s = buf.toString("latin1"), parts = s.split(bnd).slice(1, -1), out = [];
  for (const p of parts) {
    const i = p.indexOf("\r\n\r\n"); if (i < 0) continue;
    const head = p.slice(0, i), content = p.slice(i + 4, p.length - 2);
    out.push({ name: /name="([^"]*)"/.exec(head)?.[1], filename: /filename="([^"]*)"/.exec(head)?.[1], content: Buffer.from(content, "latin1").toString("utf8") });
  }
  return out;
}
async function handleWled(req, res, id, rest) {
  const c = controllers.find(x => x.id === id);
  if (!c) return send(res, 404, { error: "no such controller" });
  if (EMU[id]) return proxy(req, res, EMU[id], rest);
  const w = wleds[id];
  if (c.outlet && outletState[id] === "off") return send(res, 503, { error: "powered off", power: "off" });
  return queued(id, async () => {
    if (!w || !w.alive) { await sleep(5000); return send(res, 504, { error: `${c.name} didn't answer (timeout)` }); }
    await sleep(25 + Math.random() * 60);
    const u = new URL(rest, "http://x"), p = u.pathname, m = req.method;
    if (p === "/json/state" && m === "POST") { applyState(w, await json(req)); wsBroadcast(w); pushStatus(id); return send(res, 200, { success: true }); }
    if (p === "/json/state") return send(res, 200, w.state);
    if (p === "/json/info" || p === "/json/si") { w.info.ws = w.ws.size; w.info.fs.pmt = w.pmt; return send(res, 200, p === "/json/si" ? { state: w.state, info: w.info } : w.info); }
    if (p === "/json/eff") return send(res, 200, FX);
    if (p === "/json/fxdata") return send(res, 200, FXD);
    if (p === "/json/pal") return send(res, 200, PALS);
    if (p === "/json/palx") { const pg = +u.searchParams.get("page") || 0, keys = Object.keys(PALX), per = 8, m2 = Math.ceil(keys.length / per) - 1; return send(res, 200, { m: m2, p: Object.fromEntries(keys.slice(pg * per, pg * per + per).map(k => [k, PALX[k]])) }); }
    if (p === "/json" || p === "/json/") return send(res, 200, { state: w.state, info: w.info, effects: FX, palettes: PALS });
    if (p === "/cfg.json") return send(res, 200, { light: { gc: { col: 2.8, bri: 1 } } });
    if (p === "/presets.json") return send(res, 200, w.presetsText, { "Content-Type": "application/json" });
    if (p === "/upload" && m === "POST") {
      const parts = multipart(await body(req), req.headers["content-type"]);
      for (const f of parts) if (f.filename) { const fn = f.filename.startsWith("/") ? f.filename : "/" + f.filename; if (fn === "/presets.json") { w.presetsText = f.content; w.pmt++; } else w.files[fn] = f.content; }
      return send(res, 200, "File Uploaded!");
    }
    if (m === "GET" && w.files[p] != null) return send(res, 200, w.files[p], { "Content-Type": "application/json" });
    if (p === "/" || p === "/index.htm") return send(res, 200, `<html><body style="background:#111;color:#eee;font-family:sans-serif"><h1>WLED (mock) — ${c.name}</h1></body></html>`, { "Content-Type": "text/html" });
    return send(res, 404, "Not found");
  });
}
function proxy(req, res, target, rest) {
  const [host, port = 80] = target.split(":");
  const pr = http.request({ host, port, path: rest, method: req.method, headers: { ...req.headers, host: target, connection: "close" } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  pr.on("error", () => send(res, 502, { error: "controller unreachable" }));
  req.pipe(pr);
}

/* ---------------------------------------------------- tiny WebSocket */
function wsFrame(data, binary) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const len = payload.length, head = len < 126 ? Buffer.from([binary ? 0x82 : 0x81, len]) : len < 65536 ? Buffer.from([binary ? 0x82 : 0x81, 126, len >> 8, len & 255]) : null;
  return Buffer.concat([head, payload]);
}
function wsSend(sock, data, binary) { if (!sock.destroyed) sock.write(wsFrame(data, binary)); }
function wsBroadcast(w) { w.info.ws = w.ws.size; const m = JSON.stringify({ state: w.state, info: w.info }); for (const s of w.ws) wsSend(s, m); }
function covers(s, p) { if (p < s.start || p >= s.stop) return false; const len = s.stop - s.start, per = (s.grp || 1) + (s.spc || 0); const v = (((p - s.start - (s.of || 0)) % len) + len) % len; return v % per < (s.grp || 1); }
function liveFrame(w, t) {
  const n = Math.min(w.info.leds.count, 256), out = Buffer.alloc(2 + n * 3); out[0] = 76; out[1] = 1;
  const k = w.info.leds.count / n;
  for (let i = 0; i < n; i++) {
    const p = Math.floor(i * k); let c = [0, 0, 0];
    if (w.state.on) for (let j = w.state.seg.length - 1; j >= 0; j--) { const s = w.state.seg[j]; if (s.on !== false && covers(s, p)) { c = s.col?.[0] || [0, 0, 0]; if (s.fx) { const f = 0.55 + 0.45 * Math.sin(t / 300 * (s.sx || 128) / 128 + p * 0.25); c = c.map(v => v * f); } break; } }
    const b = w.state.on ? w.state.bri / 255 : 0;
    out[2 + i * 3] = c[0] * b; out[3 + i * 3] = c[1] * b; out[4 + i * 3] = c[2] * b;
  }
  return out;
}
setInterval(() => {
  const t = Date.now();
  for (const w of Object.values(wleds)) if (w.lvClient && !w.lvClient.destroyed) wsSend(w.lvClient, liveFrame(w, t), true);
}, 50);
function onUpgrade(req, sock) {
  const m = req.url.match(/^\/c\/([^/]+)\/ws/);
  const c = m && controllers.find(x => x.id === m[1]);
  if (!c) return sock.destroy();
  if (EMU[c.id]) {   // pipe raw to the virtual controller
    const [host, port] = EMU[c.id].split(":");
    const up = net.connect(+port || 80, host, () => {
      up.write(`GET /ws HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${k === "host" ? EMU[c.id] : v}`).join("\r\n") + "\r\n\r\n");
      up.pipe(sock); sock.pipe(up);
    });
    up.on("error", () => sock.destroy()); sock.on("error", () => up.destroy());
    return;
  }
  const w = wleds[c.id];
  if (!w || !w.alive || (c.outlet && outletState[c.id] === "off")) return sock.destroy();
  const key = req.headers["sec-websocket-key"];
  const acc = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
  w.ws.add(sock);
  setTimeout(() => wsBroadcast(w), 30);
  let buf = Buffer.alloc(0);
  sock.on("data", d => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const op = buf[0] & 15, masked = buf[1] & 128; let len = buf[1] & 127, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      const need = off + (masked ? 4 : 0) + len; if (buf.length < need) return;
      const mask = masked ? buf.slice(off, off + 4) : null; off += masked ? 4 : 0;
      const pl = Buffer.from(buf.slice(off, off + len)); if (mask) for (let i = 0; i < pl.length; i++) pl[i] ^= mask[i & 3];
      buf = buf.slice(need);
      if (op === 8) { sock.end(); return; }
      if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8a, pl.length]), pl])); continue; }
      if (op === 1) {
        try {
          const msg = JSON.parse(pl.toString());
          if ("lv" in msg) { if (msg.lv) w.lvClient = sock; else if (w.lvClient === sock) w.lvClient = null; }
          if (msg.v) wsSend(sock, JSON.stringify({ state: w.state, info: { ...w.info, ws: w.ws.size } }));
          const { lv, v, ...st } = msg; if (Object.keys(st).length) { applyState(w, st); wsBroadcast(w); pushStatus(c.id); }
        } catch {}
      }
    }
  });
  const gone = () => { w.ws.delete(sock); if (w.lvClient === sock) w.lvClient = null; w.info.ws = w.ws.size; };
  sock.on("close", gone); sock.on("error", gone);
}

/* -------------------------------------------------------------- server */
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://x");
    if (u.pathname.startsWith("/api/") || u.pathname.startsWith("/__mock/")) return await handleApi(req, res, u);
    const m = u.pathname.match(/^\/c\/([^/]+)(\/.*)?$/);
    if (m) return await handleWled(req, res, m[1], (m[2] || "/") + u.search);
    let fp = decodeURIComponent(u.pathname); if (fp.endsWith("/")) fp += "index.html";
    if (fp === "/studio/index.html") { res.writeHead(302, { Location: "/" }); return res.end(); }
    const file = path.join(WWW, fp);
    if (!file.startsWith(WWW)) return send(res, 403, "forbidden");
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, "Not found");
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
      res.end(data);
    });
  } catch (e) { console.error(e); if (!res.headersSent) send(res, 500, { error: String(e.message || e) }); }
});
server.on("upgrade", onUpgrade);
server.listen(PORT, () => console.log(`mock Glowsmith server on http://127.0.0.1:${PORT}` + (Object.keys(EMU).length ? ` (emu: ${JSON.stringify(EMU)})` : "")));
