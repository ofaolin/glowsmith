// node --test emu/test   (uses ports 19111-19119)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startEmulator, parseArgs, VirtualWled } from "../wled-emu.js";

const sleep = ms => new Promise(r => setTimeout(r, ms));
let emu, base;
const jp = m => { try { return JSON.parse(m); } catch { return {}; } };
const j = async (p, body) => {
  const r = await fetch(base + p, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: r.status, headers: r.headers, body: await r.json() };
};
before(async () => {
  emu = await startEmulator({ port: 19111, name: "Test Roof", leds: 120, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "emu-test-")) });
  base = emu.url;
});
after(async () => { await emu.close(); });

function wsOpen(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url); ws.binaryType = "arraybuffer";
    const msgs = [];
    ws.onmessage = ev => msgs.push(ev.data);
    ws.onopen = () => resolve({ ws, msgs });
    ws.onerror = reject;
  });
}
async function until(fn, ms = 3000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timeout"); await sleep(25); } }

test("CLI parsing: several controllers per process", () => {
  const a = parseArgs(["--port", "9101", "--name", "Roofline", "--leds", "300", "--port", "9102", "--name", "Tree", "--leds", "200", "--flaky", "--data", "/tmp/x"]);
  assert.equal(a.ctrls.length, 2);
  assert.deepEqual(a.ctrls[1], { port: 9102, name: "Tree", leds: 200 });
  assert.equal(a.flaky, true); assert.equal(a.data, "/tmp/x");
  assert.throws(() => parseArgs(["--bogus"]));
});

test("info / eff / fxdata / pal / palx / si / json / cfg", async () => {
  const info = (await j("/json/info")).body;
  assert.equal(info.ver, "16.0.1"); assert.equal(info.name, "Test Roof");
  assert.equal(info.leds.count, 120); assert.equal(info.leds.maxseg, 32);
  assert.equal(info.fxcount, 220); assert.equal(info.palcount, 72);
  assert.equal(typeof info.fs.pmt, "number");
  const eff = (await j("/json/eff")).body, fxd = (await j("/json/fxdata")).body, pal = (await j("/json/pal")).body;
  assert.equal(eff.length, 220); assert.equal(fxd.length, 220); assert.equal(pal.length, 72);
  const p0 = (await j("/json/palx?page=0")).body, p8 = (await j("/json/palx?page=8")).body;
  assert.equal(p0.m, 9); assert.ok(p0.p["0"]); assert.ok(p8.p["71"]);
  assert.deepEqual((await j("/json/palx?page=9")).body.p, {});   // WLED quirk: m counts one empty last page
  const si = (await j("/json/si")).body; assert.ok(si.state.seg && si.info.leds);
  const all = (await j("/json")).body; assert.equal(all.effects.length, 220); assert.equal(all.palettes.length, 72);
  const cfg = (await j("/cfg.json")).body; assert.equal(cfg.light.gc.col, 2.2); assert.equal(cfg.hw.led.total, 120);
  assert.equal((await j("/json/bogus")).status, 501);
});

test("CORS like WLED", async () => {
  const r = await fetch(base + "/json/state");
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  const o = await fetch(base + "/json/state", { method: "OPTIONS" });
  assert.equal(o.status, 200);
  assert.equal(o.headers.get("access-control-allow-methods"), "*");
});

test("state merge semantics (WLED's own deserializeState)", async () => {
  let r = await j("/json/state", { transition: 0, seg: [{ id: 0, start: 0, stop: 60, fx: 9, sx: 50 }, { id: 1, start: 60, stop: 120, col: [[0, 0, 255]] }] });
  assert.deepEqual(r.body, { success: true });
  r = await j("/json/state", { seg: [{ id: 1, ix: 7 }], v: true });
  const s = r.body;
  assert.equal(s.seg.length, 2);
  assert.equal(s.seg[0].fx, 9); assert.equal(s.seg[0].sx, 50);
  assert.equal(s.seg[1].ix, 7); assert.deepEqual(s.seg[1].col[0], [0, 0, 255]);
  r = await j("/json/state", { seg: [{ id: 0, sx: "~5" }], v: true });
  assert.equal(r.body.seg[0].sx, 55);
  r = await j("/json/si", { bri: 77, v: true });
  assert.equal(r.body.state.bri, 77); assert.ok(r.body.info);
  assert.equal((await j("/json/state", "{bad json")).status, 400);
  assert.equal((await j("/json/state", "[1,2]")).status, 400);
  // garbage values never crash the controller
  await j("/json/state", { seg: [{ id: 99, stop: 5 }, { id: "x", start: -5, stop: 1e9, grp: 0, fx: 999, pal: -1, col: [["a"], null, {}] }, null, 5], bri: "lots", on: [], ps: {}, playlist: { ps: "no" } });
  assert.equal((await j("/json/info")).status, 200);
  await j("/json/state", { seg: [{ id: 0, start: 0, stop: 120 }, { id: 1, stop: 0 }, { id: 2, stop: 0 }] });
});

test("presets: psave, ps, pdel, pmt changes, presets.json persistence", async () => {
  const pmt0 = (await j("/json/info")).body.fs.pmt;
  await j("/json/state", { transition: 0, seg: [{ id: 0, fx: 0, col: [[1, 2, 3]] }] });
  await j("/json/state", { psave: 5, n: "Dim blue", ib: true, sb: true });
  const presets = (await j("/presets.json")).body;
  assert.equal(presets[5].n, "Dim blue");
  assert.deepEqual(presets[5].seg[0].col[0], [1, 2, 3]);
  const pmt1 = (await j("/json/info")).body.fs.pmt;
  assert.ok(pmt1 > pmt0, `${pmt1} > ${pmt0}`);
  await j("/json/state", { seg: [{ id: 0, col: [[9, 9, 9]] }] });
  assert.equal((await j("/json/state")).body.ps, -1);
  await j("/json/state", { ps: 5 });
  let st = (await j("/json/state")).body;
  assert.equal(st.ps, 5); assert.deepEqual(st.seg[0].col[0], [1, 2, 3]);
  await j("/json/state", { seg: [{ id: 0, sx: 10 }] });
  assert.equal((await j("/json/state")).body.ps, -1);   // changed: no longer in the preset
  // persisted on "disk"
  const file = JSON.parse(fs.readFileSync(path.join(emu.dataDir, "presets.json"), "utf8"));
  assert.equal(file[5].n, "Dim blue"); assert.deepEqual(file[0], {});
  await j("/json/state", { pdel: 5 });
  assert.equal((await j("/presets.json")).body[5], undefined);
  assert.ok((await j("/json/info")).body.fs.pmt > pmt1);
});

async function upload(name, data, type = "application/octet-stream") {
  const fd = new FormData();
  fd.append("data", new Blob([data], { type }), name);
  return fetch(base + "/upload", { method: "POST", body: fd });
}

test("upload round-trip is byte exact; uploaded presets.json is used", async () => {
  const bin = crypto.randomBytes(70000);
  const r = await upload("/blob.bin", bin);
  assert.equal(r.status, 200); assert.equal(await r.text(), "File Uploaded!");
  const back = Buffer.from(await (await fetch(base + "/blob.bin")).arrayBuffer());
  assert.ok(back.equals(bin));
  const text = JSON.stringify({ id: "abc", until: 123, what: "ünïcödé ✓" });
  await upload("wled-studio.lock", text, "application/json");
  assert.equal(await (await fetch(base + "/wled-studio.lock")).text(), text);
  assert.equal((await fetch(base + "/nope.json")).status, 404);
  await upload("../../escape.txt", "x");                       // path is confined to the controller's files
  assert.ok(fs.existsSync(path.join(emu.dataDir, "escape.txt")));
  assert.ok(!fs.existsSync(path.join(emu.dataDir, "..", "..", "escape.txt")));
  assert.equal((await fetch(base + "/upload", { method: "POST", body: "garbage", headers: { "content-type": "multipart/form-data; boundary=zz" } })).status, 400);

  const pmt0 = (await j("/json/info")).body.fs.pmt;
  const presets = { 0: {}, 7: { n: "Red", on: true, bri: 200, seg: [{ id: 0, fx: 0, col: [[255, 0, 0]] }] }, 8: { n: "Green", seg: [{ id: 0, fx: 0, col: [[0, 255, 0]] }] }, 9: { n: "Blue", seg: [{ id: 0, fx: 0, col: [[0, 0, 255]] }] } };
  await upload("/presets.json", JSON.stringify(presets), "application/json");
  assert.ok((await j("/json/info")).body.fs.pmt > pmt0);
  await j("/json/state", { ps: 7 });
  const st = (await j("/json/state")).body;
  assert.equal(st.ps, 7); assert.equal(st.bri, 200); assert.deepEqual(st.seg[0].col[0], [255, 0, 0]);
});

test("playlists advance on a timer, repeat and end", async () => {
  const presets = (await j("/presets.json")).body;
  presets[20] = { n: "PL", playlist: { ps: [8, 9], dur: [3, 3], transition: 0, repeat: 1, end: 7 } };
  await upload("/presets.json", JSON.stringify(presets), "application/json");
  await j("/json/state", { ps: 20 });
  const seen = [];
  await until(async () => {
    const s = (await j("/json/state")).body;
    if (s.pl === 20 && !seen.includes(s.ps)) seen.push(s.ps);
    return s.pl === -1 && s.ps === 7;
  }, 4000);
  assert.ok(seen.includes(8) && seen.includes(9), seen.join());
  // direct playlist through the API, stopped by a manual effect change
  await j("/json/state", { playlist: { ps: [8, 9], dur: 50, repeat: 0 } });
  await until(async () => (await j("/json/state")).body.pl === 0);
  await j("/json/state", { seg: [{ id: 0, fx: 9 }] });
  assert.equal((await j("/json/state")).body.pl, -1);
});

test("websocket: state+info on connect, pushes on change, live view frames", async () => {
  const { ws, msgs } = await wsOpen(base.replace("http", "ws") + "/ws");
  await until(() => msgs.length >= 1);
  const first = JSON.parse(msgs[0]);
  assert.ok(first.state && first.info); assert.equal(first.info.ws, 1);
  msgs.length = 0;
  await j("/json/state", { bri: 33 });
  await until(() => msgs.some(m => typeof m === "string" && jp(m).state?.bri === 33));
  ws.send("ping");
  await until(() => msgs.includes("pong"));
  ws.send(JSON.stringify({ seg: [{ id: 0, fx: 0, col: [[0, 200, 0]] }], transition: 0 }));
  await until(() => msgs.some(m => typeof m === "string" && jp(m).state?.seg?.[0]?.col?.[0]?.[1] === 200));
  ws.send(JSON.stringify({ v: true }));
  ws.send(JSON.stringify({ lv: true }));
  await until(() => msgs.filter(m => typeof m !== "string").length >= 5);
  const fr = new Uint8Array(msgs.find(m => typeof m !== "string"));
  assert.equal(fr[0], 76); assert.equal(fr[1], 1); assert.equal(fr.length, 2 + 120 * 3);
  // live view is pre-brightness strip content (ws.cpp): solid green
  const last = new Uint8Array(msgs.filter(m => typeof m !== "string").pop());
  assert.deepEqual([...last.slice(2, 5)], [0, 200, 0]);
  ws.send("garbage{"); ws.send(new Uint8Array([1, 2, 3]));
  ws.send(JSON.stringify({ lv: false }));
  await sleep(150);
  const n = msgs.length; await sleep(200);
  assert.ok(msgs.length - n <= 1, "frames stop after lv:false");
  ws.close();
  await until(async () => (await j("/__emu/state")).body.wsClients === 0);
});

test("power off refuses connections; power on boots after ~2 s with fresh state", async () => {
  await j("/json/state", { bri: 11 });
  const r = await j("/__emu/power", { on: false });
  assert.equal(r.body.on, false);
  await assert.rejects(fetch(base + "/json/info"));
  await assert.rejects(wsOpen(base.replace("http", "ws") + "/ws"));
  assert.equal((await j("/__emu/state")).body.power, false);
  await j("/__emu/power", { on: true });
  await assert.rejects(fetch(base + "/json/info"));         // still booting
  await sleep(2300);
  const st = (await j("/json/state")).body;
  assert.equal(st.bri, 128);                                   // state lost, like a real power cycle
  assert.equal((await j("/presets.json")).body[7].n, "Red");   // presets kept
});

test("flaky mode: 503s, latency, max ~4 connections", async () => {
  const f = await startEmulator({ port: 19112, name: "Flaky", leds: 10, flaky: true, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "emu-flaky-")) });
  try {
    let n503 = 0, ok = 0, minT = Infinity;
    for (let i = 0; i < 60; i++) {
      const t0 = Date.now();
      const r = await fetch(f.url + "/json/info", { headers: { connection: "close" } });
      minT = Math.min(minT, Date.now() - t0);
      await r.arrayBuffer();
      if (r.status === 503) n503++; else if (r.ok) ok++;
    }
    assert.ok(n503 > 0 && ok > 0, `503: ${n503}, ok: ${ok}`);
    assert.ok(minT >= 45, "latency " + minT);
    // extra connections are refused
    const socks = await Promise.all(Array.from({ length: 7 }, () => new Promise(res => {
      const s = net.connect(f.port, "127.0.0.1"); let closed = false;
      s.on("close", () => { closed = true; }); s.on("error", () => {});
      setTimeout(() => res({ s, get closed() { return closed; } }), 300);
    })));
    const refused = socks.filter(x => x.closed).length;
    assert.ok(refused >= 3, "refused " + refused);
    socks.forEach(x => x.s.destroy());
  } finally { await f.close(); }
});

test("stats: concurrent requests, per-path counts, reset", async () => {
  await fetch(base + "/__emu/stats/reset", { method: "POST" });
  await Promise.all([1, 2, 3].map(() => fetch(base + "/json/info").then(r => r.arrayBuffer())));
  await fetch(base + "/json/state").then(r => r.arrayBuffer());
  const st = (await j("/__emu/state")).body.stats;
  assert.equal(st.byPath["/json/info"], 3);
  assert.equal(st.byPath["/json/state"], 1);
  assert.ok(st.maxInflight >= 1 && st.maxInflight <= 3);
  assert.equal(st.inflight, 0);
  assert.ok(st.maxConnections >= 1);
  await fetch(base + "/__emu/stats/reset", { method: "POST" });
  const z = (await j("/__emu/state")).body.stats;
  assert.equal(z.requests, 0); assert.deepEqual(z.byPath, {}); assert.equal(z.maxInflight, 0);
});

test("events: on/off and power transitions are logged in order", async () => {
  const n0 = (await j("/__emu/state")).body.events.length;
  await j("/json/state", { on: false });
  await j("/json/state", { on: true });
  const ev = (await j("/__emu/state")).body.events.slice(n0).map(e => e.ev);
  assert.deepEqual(ev, ["off", "on"]);
});

test("ha-mock: /__mock/fail fails the next N calls, status 0 clears", async () => {
  const { createHaMock } = await import("../ha-mock.js");
  const m = createHaMock({ token: "t" });
  const port = await m.listen(0, "127.0.0.1");
  const u = `http://127.0.0.1:${port}`, auth = { headers: { authorization: "Bearer t" } };
  const fail = b => fetch(u + "/__mock/fail", { method: "POST", body: JSON.stringify(b) });
  try {
    await fail({ status: 502, count: 2 });
    assert.equal((await fetch(u + "/api/", auth)).status, 502);
    assert.equal((await fetch(u + "/api/", auth)).status, 502);
    assert.equal((await fetch(u + "/api/", auth)).status, 200);
    await fail({ status: 500, count: 100 });
    assert.equal((await fetch(u + "/api/", auth)).status, 500);
    await fail({ status: 0 });
    assert.equal((await fetch(u + "/api/", auth)).status, 200);
    await fail({});
    assert.equal((await fetch(u + "/api/", auth)).status, 500);
    assert.equal((await fetch(u + "/api/", auth)).status, 200);
  } finally { await m.close(); }
});

test("model gl-c-015wl-d: answers take ESP32 time, live view ~25 fps, flagged in /json/info", async () => {
  const e = await startEmulator({ port: 0, name: "Gledopto", leds: 120, model: "gl-c-015wl-d", dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "emu-gled-")) });
  try {
    const t0 = Date.now(); const info = await (await fetch(e.url + "/json/info")).json(); const ms = Date.now() - t0;
    assert.equal(info.emulatedModel, "Gledopto GL-C-015WL-D");
    assert.ok(ms >= 14, `answered in ${ms} ms; a real board takes tens of ms`);
    assert.equal(e.maxConn, 10);
    assert.throws(() => new VirtualWled({ model: "nope" }), /unknown model/);
  } finally { await e.close(); }
});
