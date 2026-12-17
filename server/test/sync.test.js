// Timing: each controller's delay (settings.shows.delays: its frames go out
// that much early), and the sync check (every controller flashes on a
// metronome's beats, with clicks from the server or a browser).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { startApp, api, request, delay, tmpDir } from "./helpers.js";
import { makeFseq } from "./fseq-helpers.js";
import { startEmulator } from "../../emu/wled-emu.js";
import { createEngine } from "../../www/engine/wled-engine.js";
import { effectState } from "../../www/js/show-timeline.js";
import { validateOutputs } from "../lib/shows.js";
import { Player, SYNC_LEAD_MS, SYNC_FLASH_MS } from "../lib/player.js";
import { clickTrack, CLICK_RATE } from "../lib/audio-out.js";

async function until(fn, ms = 4000, what = "condition") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}
const solid = rgb => effectState({ fx: 0, col: [rgb, [0, 0, 0], [0, 0, 0]] });
const cue = (id, controllerId, at, dur, rgb) => ({ id, controllerId, at, dur, state: solid(rgb) });
const px = (emu, i = 0) => emu.rt ? [...emu.rt.pixels.subarray(i * 3, i * 3 + 3)] : null;

// A Player with fake controllers (told apart by their DDP port) and a sender that
// records, for each frame sent, where the show was (ms since its start) and the first pixel.
function rig(t, { show = null, file = null, delays = {}, leds = { A: 10, B: 10 } } = {}) {
  const ids = Object.keys(leds), sent = [];
  const ctl = Object.fromEntries(ids.map((id, i) => [id, { id, name: id, host: "127.0.0.1", ddpPort: 5000 + i }]));
  const player = new Player({
    shows: { get: () => show, sequencePath: () => file, audioPath: () => null },
    controllers: {
      get: id => ctl[id], list: () => ids.map(id => ctl[id]), status: id => ({ info: { leds: { count: leds[id] } } }),
      ensurePowered: async () => {}, link: () => null, pollSoon() {},
    },
    sender: { send(ip, port, buf) { const c = player.cur; sent.push({ id: ids[port - 5000], pos: performance.now() - c.t0, lap: c.laps, px: [...buf.subarray(0, 3)] }); } },
    createEngine, delays: () => delays,
  });
  t.after(() => player.close());
  return { player, sent, of: id => sent.filter(x => x.id === id) };
}
const first = (list, pred) => list.find(pred) || null;

test("settings: each controller's delay is checked; a show's outputs keep no delay of their own", async t => {
  const s = await startApp();
  t.after(() => s.close());
  let r = await api(s.base, "/api/settings");
  assert.deepEqual(r.json().shows.delays, {}, "none by default");
  r = await api(s.base, "/api/settings", "PUT", { shows: { delays: { c_a: 120, c_b: 0 } } });
  assert.equal(r.status, 200, r.text());
  assert.deepEqual(r.json().shows.delays, { c_a: 120 }, "0 = no delay: left out");
  r = await api(s.base, "/api/settings", "PUT", { shows: { latencyMs: 50 } });
  assert.deepEqual(r.json().shows.delays, { c_a: 120 }, "other show settings leave the delays alone");
  for (const bad of [{ c_a: 501 }, { c_a: -10 }, { c_a: 12.5 }, { c_a: "100" }, { "bad id!": 10 }, [10], null])
    assert.equal((await api(s.base, "/api/settings", "PUT", { shows: { delays: bad } })).status, 400, JSON.stringify(bad));
  assert.deepEqual((await api(s.base, "/api/settings")).json().shows.delays, { c_a: 120 }, "a bad change keeps what was saved");
  // the delay belongs to the controller (its Wi-Fi, its strings), not to a show
  assert.deepEqual(validateOutputs([{ controllerId: "c_a", channel: 1, leds: 10, delayMs: 100 }]), [{ controllerId: "c_a", channel: 1, leds: 10 }]);
});

test("timeline: a late controller's frames go out early, hold the last frame at the end, and follow changes at once", async t => {
  const tl = { durationMs: 2000, bpm: null, beatOffsetMs: 0, cues: [] };
  for (const id of ["A", "B", "C"]) tl.cues.push(cue(`q_${id}1`, id, 0, 1000, [255, 0, 0]), cue(`q_${id}2`, id, 1000, 1000, [0, 255, 0]));
  const show = { id: "sh_t", name: "Two colors", kind: "timeline", outputs: ["A", "B", "C"].map((id, i) => ({ controllerId: id, channel: 1 + i * 30, leds: 10 })), timeline: tl, audio: null };
  const delays = { A: 400 };
  const { player, of } = rig(t, { show, delays, leds: { A: 10, B: 10, C: 10 } });
  await player.play("sh_t");
  setTimeout(() => { delays.C = 300; }, 300);   // set while it plays
  await until(() => player.status().state === "idle", 4000, "the end");
  const green = id => first(of(id), x => x.px[1] === 255).pos;
  assert.ok(green("A") >= 575 && green("A") < 700, `A (400 ms late) turns green ~400 ms early: at ${green("A")}`);
  assert.ok(green("B") >= 975 && green("B") < 1100, `B on time: ${green("B")}`);
  assert.ok(green("C") >= 675 && green("C") < 800, `C picked up its new delay: ${green("C")}`);
  assert.ok(of("A")[0].px[0] === 255, "A starts red");
  // the end: A holds the last frame (never past the show), and stops with the others
  const lastA = of("A").at(-1), lastB = of("B").at(-1);
  assert.deepEqual(lastA.px, [0, 255, 0]);
  assert.ok(Math.abs(lastA.pos - lastB.pos) < 30, "all controllers stop together");
  assert.ok(of("A").filter(x => x.pos > 1650).every(x => x.px[1] === 255), "held, not dark");
  assert.equal(player.status().last.reason, "finished");
});

test("timeline loop: a late controller is already in the next lap", async t => {
  const tl = { durationMs: 2000, bpm: null, beatOffsetMs: 0, cues: [] };
  for (const id of ["A", "B"]) tl.cues.push(cue(`q_${id}1`, id, 0, 1000, [255, 0, 0]), cue(`q_${id}2`, id, 1000, 1000, [0, 255, 0]));
  const show = { id: "sh_l", name: "Loop", kind: "timeline", outputs: [{ controllerId: "A", channel: 1, leds: 10 }, { controllerId: "B", channel: 31, leds: 10 }], timeline: tl, audio: null };
  const { player, of } = rig(t, { show, delays: { A: 400 } });
  await player.play("sh_l", { loop: true });
  await until(() => player.status().state === "playing" && player.cur.laps >= 1 && player.status().positionMs > 300, 4000, "the second lap");
  await player.stop();
  const redAgain = id => first(of(id), x => (x.lap > 0 || x.pos > 1000) && x.px[0] === 255);
  const a = redAgain("A"), b = redAgain("B");
  assert.equal(a.lap, 0, "A starts the next lap during this one");
  assert.ok(a.pos >= 1575 && a.pos < 1700, `A wraps ~400 ms before the end: ${a.pos}`);
  assert.equal(b.lap, 1);
  assert.ok(b.pos < 100, `B wraps on time: ${b.pos}`);
});

test("sequence (.fseq): a late controller gets frames that many steps ahead; the end holds the last frame", async t => {
  const dir = tmpDir(), file = path.join(dir, "s.fseq");
  // frame n: controller A's channels (1-30) all n, B's (31-60) all n too
  const frames = Array.from({ length: 80 }, (_, n) => Buffer.alloc(60, n));
  fs.writeFileSync(file, makeFseq(frames, { stepMs: 25, compression: "zlib", framesPerBlock: 10 }));
  const show = { id: "sh_s", name: "Counting", kind: "sequence", outputs: [{ controllerId: "A", channel: 1, leds: 10 }, { controllerId: "B", channel: 31, leds: 10 }], sequence: {}, audio: null };
  const { player, of } = rig(t, { show, file, delays: { A: 210 } });   // ≈ 8 frames (the nearest whole frame)
  await player.play("sh_s");
  await until(() => player.status().state === "idle", 4000, "the end");
  const ahead = id => of(id).map(x => x.px[0] - Math.floor(x.pos / 25));
  const a = of("A");
  assert.ok(a.slice(0, -10).every(x => { const d = x.px[0] - Math.floor(x.pos / 25); return d >= 7 && d <= 9; }), `A 8 frames ahead: ${ahead("A").join(",")}`);
  assert.ok(of("B").every(x => { const d = x.px[0] - Math.floor(x.pos / 25); return d >= -1 && d <= 1; }), `B on time: ${ahead("B").join(",")}`);
  assert.equal(a[0].px[0], 8, "A starts 8 frames in");
  assert.equal(a.at(-1).px[0], 79, "A holds the last frame");
  assert.ok(a.filter(x => x.px[0] === 79).length >= 6, "for the frames it's ahead");
});

test("sync check (player): white on each beat, each controller its delay early, then it ends", async t => {
  const { player, of } = rig(t, { delays: { A: 100 } });
  const st = await player.syncTest({ seconds: 5, bpm: 120 });
  assert.equal(st.mode, "sync");
  assert.deepEqual(st.sync, { bpm: 120, beatMs: 500, flashMs: SYNC_FLASH_MS, leadMs: SYNC_LEAD_MS });
  assert.deepEqual(st.outputs.map(o => o.controllerId), ["A", "B"], "every controller");
  await until(() => player.status().state === "playing" && player.status().positionMs > 2000, 4000, "three beats");
  await player.stop();
  const ons = id => { const out = []; let was = false; for (const x of of(id)) { const lit = x.px[0] > 0; if (lit && !was) out.push(x.pos); was = lit; } return out; };
  const a = ons("A"), b = ons("B");
  assert.ok(a.length >= 3 && b.length >= 2, `flashes: A ${a}, B ${b}`);
  for (const [k, at] of a.entries()) assert.ok(Math.abs(at - (900 + k * 500)) < 25, `A flashes 100 ms early: ${a}`);
  for (const [k, at] of b.entries()) assert.ok(Math.abs(at - (1000 + k * 500)) < 25, `B on the beat: ${b}`);
  // short, and white
  const on = of("B").filter(x => x.px[0] > 0);
  assert.ok(on.every(x => x.px[0] === x.px[1] && x.px[1] === x.px[2]), "white");
  const offAfter = first(of("B"), x => x.pos > b[0] && x.px[0] === 0).pos;
  assert.ok(offAfter - b[0] >= SYNC_FLASH_MS - 15 && offAfter - b[0] < SYNC_FLASH_MS + 30, `a short flash: ${offAfter - b[0]} ms`);
  // between flashes it keeps sending (WLED leaves realtime mode after 2.5 s without frames)
  const gaps = of("B").slice(1).map((x, i) => x.pos - of("B")[i].pos);
  assert.ok(Math.max(...gaps) < 150, `frames at least every 100 ms: ${Math.max(...gaps)}`);
  assert.equal(player.status().last.mode, "sync");
});

test("sync check: bounds and errors", async t => {
  const { player } = rig(t, { leds: { A: null } });
  await assert.rejects(player.syncTest({ seconds: 2 }), /seconds must be 5-120/);
  await assert.rejects(player.syncTest({ seconds: 121 }), /seconds/);
  await assert.rejects(player.syncTest({ bpm: 20 }), /bpm must be 40-240/);
  await assert.rejects(player.syncTest({ bpm: NaN }), /bpm/);
  await assert.rejects(player.syncTest({}), /no controller to flash/);
});

test("the click track: MPEG-1 Layer I frames, a click at each beat and silence between", () => {
  const b = clickTrack({ durationMs: 3000, beatMs: 600, leadMs: 1000 });
  const FRAME = 128, SAMPLES = 384;
  assert.equal(b.length % FRAME, 0);
  assert.equal(b.length / FRAME, Math.ceil(3 * CLICK_RATE / SAMPLES));
  const loud = [];
  for (let f = 0; f < b.length / FRAME; f++) {
    assert.deepEqual([...b.subarray(f * FRAME, f * FRAME + 4)], [0xff, 0xff, 0x44, 0xc0], "every frame: Layer I, 48 kHz, mono");
    if (b.subarray(f * FRAME + 4, f * FRAME + 20).some(v => v)) loud.push(f);   // some subband has bits
  }
  const starts = loud.filter((f, i) => loud[i - 1] !== f - 1).map(f => f * SAMPLES / CLICK_RATE * 1000);
  assert.equal(starts.length, 4, `clicks at ${starts}`);
  starts.forEach((ms, k) => assert.ok(Math.abs(ms - (1000 + k * 600)) <= 10, `click ${k} at ${ms} ms`));
});

test("sync check (API): flashes the controllers, clicks from the server, stops", async t => {
  const dir = tmpDir();
  const log = path.join(dir, "fake-player.log");
  const fake = path.join(dir, "fake-player.mjs");
  fs.writeFileSync(fake, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n"); process.on("SIGTERM", () => { fs.appendFileSync(${JSON.stringify(log)}, "stopped\\n"); process.exit(0); }); setInterval(() => {}, 1000);`);
  const a = await startEmulator({ name: "A", leds: 20 });
  const s = await startApp({ audioCommand: `"${process.execPath}" "${fake}" {file} {start}` });
  t.after(async () => { await s.close(); await a.close(); });

  let r = await api(s.base, "/api/player/sync-test", "POST", {});
  assert.equal(r.status, 409, "no controllers yet");
  const ca = (await api(s.base, "/api/controllers", "POST", { name: "A", host: `127.0.0.1:${a.port}`, ddpPort: a.ddpPort })).json();
  await s.app.controllers.poll(ca.id);
  assert.equal((await api(s.base, "/api/player/sync-test", "POST", { seconds: 1 })).status, 400);
  assert.equal((await api(s.base, "/api/player/sync-test", "POST", { bpm: 1000 })).status, 400);
  assert.equal((await api(s.base, "/api/player/sync-test", "POST", { bpm: "fast" })).status, 400);
  assert.equal((await request(s.base, "/api/player/sync-test")).status, 405);

  // the song plays in a browser: no clicks from the server (the browser that started it makes them)
  r = await api(s.base, "/api/player/sync-test", "POST", { seconds: 5, bpm: 100 });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().mode, "sync");
  assert.equal(r.json().name, "Sync check");
  assert.equal(r.json().audio, null);
  assert.equal(r.json().sync.beatMs, 600);
  await until(() => px(a)?.[0] > 100, 3000, "a white flash");
  assert.deepEqual(px(a), [180, 180, 180]);
  await until(() => px(a)?.[0] === 0, 1000, "dark again after the flash");
  assert.ok(!fs.existsSync(log));

  // from the server: a click track for the same beats, through the same player as songs
  await api(s.base, "/api/settings", "PUT", { shows: { sound: "server" } });
  r = await api(s.base, "/api/player/sync-test", "POST", { seconds: 5, bpm: 120 });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().audio.player, path.basename(process.execPath));
  await until(() => fs.existsSync(log) && fs.readFileSync(log, "utf8").includes("["), 3000, "the player program starts");
  const [file, start] = JSON.parse(fs.readFileSync(log, "utf8").split("\n")[0]);
  assert.equal(start, "0.000");
  assert.deepEqual([...fs.readFileSync(file).subarray(0, 4)], [0xff, 0xff, 0x44, 0xc0]);
  assert.equal(fs.statSync(file).size, Math.ceil(5 * 48000 / 384) * 128);
  r = await api(s.base, "/api/player/stop", "POST", {});
  assert.equal(r.json().state, "idle");
  assert.equal(r.json().last.mode, "sync");
  await until(() => fs.readFileSync(log, "utf8").includes("stopped"), 3000, "the clicks stop with it");
  // written in a folder of the server's own (no one else can plant a link there), and removed once the check ends
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0, "a private folder");
  await until(() => !fs.existsSync(file), 3000, "the click file removed");
});
