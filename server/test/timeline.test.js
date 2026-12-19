// Timeline shows (made in the app), show lists, sound from the server, show
// power, the listen API and schedules that play shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startApp, api, request, delay, tmpDir } from "./helpers.js";
import { startEmulator } from "../../emu/wled-emu.js";
import { createEngine } from "../../www/engine/wled-engine.js";
import { LaneRenderer, effectState, cueAt, beatGrid, snapToBeat, cueLevels } from "../../www/js/show-timeline.js";
import { validateTimeline } from "../lib/shows.js";
import { audioCommand, splitCommand, mp3SampleRate, soundDeviceProblem, explainPlayerError, NO_SOUND_DEVICE } from "../lib/audio-out.js";
import { nextLocalTime } from "../lib/app.js";
import { validateSchedule } from "../lib/scheduler.js";

async function until(fn, ms = 4000, what = "condition") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

const solid = rgb => effectState({ fx: 0, col: [rgb, [0, 0, 0], [0, 0, 0]] });
const cue = (id, controllerId, at, dur, rgb, extra = {}) => ({ id, controllerId, at, dur, state: solid(rgb), ...extra });
const px = (emu, i = 0) => emu.rt ? [...emu.rt.pixels.subarray(i * 3, i * 3 + 3)] : null;

async function setup(t, opts = {}) {
  const a = await startEmulator({ name: "A", leds: 20 });
  const b = await startEmulator({ name: "B", leds: 10 });
  const s = await startApp(opts);
  t.after(async () => { await s.close(); await a.close(); await b.close(); });
  const mk = async (emu, name) => (await api(s.base, "/api/controllers", "POST", { name, host: `127.0.0.1:${emu.port}`, ddpPort: emu.ddpPort })).json();
  const ca = await mk(a, "A"), cb = await mk(b, "B");
  await s.app.controllers.poll(ca.id); await s.app.controllers.poll(cb.id);
  return { s, a, b, ca, cb };
}

async function timelineShow(s, name, cues, durationMs = 4000, extra = {}) {
  let r = await api(s.base, "/api/shows", "POST", { name, kind: "timeline" });
  assert.equal(r.status, 201, r.text());
  const show = r.json();
  r = await request(s.base, `/api/shows/${show.id}/timeline`, { method: "PUT", body: JSON.stringify({ durationMs, bpm: null, beatOffsetMs: 0, cues, ...extra }), headers: { "content-type": "application/json", "if-match": `"${show.updatedAt}"` } });
  assert.equal(r.status, 200, r.text());
  return r.json();
}

test("timeline validation", () => {
  const ok = validateTimeline({ durationMs: 5000, bpm: 120, beatOffsetMs: 10, cues: [cue("q_a", "c_a", 0, 9000, [255, 0, 0], { beat: "pulse", fadeIn: 100, junk: 1 })] });
  assert.equal(ok.cues[0].dur, 5000, "a cue is cut at the end of the show");
  assert.equal(ok.cues[0].bri, 255);
  assert.equal(ok.cues[0].junk, undefined);
  assert.throws(() => validateTimeline({ durationMs: 500, cues: [] }), /durationMs/);
  assert.throws(() => validateTimeline({ durationMs: 5000, cues: [cue("q_a", "c_a", 0, 100, [1, 2, 3]), cue("q_a", "c_a", 200, 100, [1, 2, 3])] }), /twice/);
  assert.throws(() => validateTimeline({ durationMs: 5000, cues: [cue("q_a", "c_a", 5000, 100, [1, 2, 3])] }), /inside the show/);
  assert.throws(() => validateTimeline({ durationMs: 5000, cues: [{ ...cue("q_a", "c_a", 0, 100, [1, 2, 3]), beat: "wobble" }] }), /beat/);
  assert.throws(() => validateTimeline({ durationMs: 5000, cues: [{ ...cue("q_a", "c_a", 0, 100, [1, 2, 3]), state: { seg: [] } }] }), /state/);
  // only segment keys survive (no presets, playlists, network settings…)
  const v = validateTimeline({ durationMs: 5000, cues: [{ ...cue("q_a", "c_a", 0, 100, [1, 2, 3]), state: { ps: 3, nl: { on: true }, seg: [{ fx: 2, psave: 1 }] } }] });
  assert.deepEqual(v.cues[0].state, { seg: [{ fx: 2 }] });
});

test("beat grid, snapping, cue lookup and levels", () => {
  const tl = { durationMs: 4000, bpm: 120, beatOffsetMs: 100, cues: [] };
  assert.deepEqual(beatGrid(tl, 0, 2000), [100, 600, 1100, 1600]);
  assert.equal(snapToBeat(tl, 830), 600);
  assert.equal(snapToBeat(tl, 900), 1100);
  assert.equal(snapToBeat(tl, 830, 2), 850);
  assert.equal(snapToBeat({ ...tl, bpm: null }, 830), 830);
  const cues = [{ id: "q_1", at: 0, dur: 1000 }, { id: "q_2", at: 500, dur: 1000 }, { id: "q_3", at: 3000, dur: 100 }];
  assert.equal(cueAt(cues, 200).id, "q_1");
  assert.equal(cueAt(cues, 700).id, "q_2", "the later cue is on top");
  assert.equal(cueAt(cues, 2000), null);
  const c = { at: 1000, dur: 1000, bri: 255, fadeIn: 200, fadeOut: 0, beat: null };
  assert.equal(cueLevels(tl, c, 1100).k, 0.5);
  const p = { at: 0, dur: 4000, bri: 255, beat: "pulse" };
  assert.ok(cueLevels(tl, p, 1100).k > 0.99 && cueLevels(tl, p, 1550).k < 0.4, "pulse: bright on the beat, dim before the next");
});

test("lane renderer: gaps are dark, cues restart the same way, preview = lights", async () => {
  const tl = { durationMs: 4000, bpm: null, beatOffsetMs: 0, cues: [
    cue("q_r", "c_a", 0, 1000, [255, 0, 0]),
    { id: "q_fx", controllerId: "c_a", at: 2000, dur: 1500, state: effectState({ fx: 66, sx: 200, pal: 6 }), bri: 128 },
  ] };
  const mk = () => LaneRenderer.create({ createEngine, leds: 30, timeline: tl, controllerId: "c_a" });
  const one = await mk(), two = await mk();
  assert.deepEqual([...one.render(100).subarray(0, 3)], [255, 0, 0]);
  assert.ok(one.render(1500).every(v => v === 0), "between cues: dark");
  // two renderers fed the same times give the same frames (what the editor previews is what plays)
  const run = r => { const out = []; for (let t = 2000; t < 3500; t += 25) out.push(Buffer.from(r.render(t, 10000 + t)).toString("hex")); return out; };
  two.render(100); two.render(1500);
  assert.deepEqual(run(one), run(two));
  // played again (a loop: time jumps back), the effect starts over the same way
  const again = run(one);
  assert.deepEqual(again, run(two));
  one.destroy(); two.destroy();
});

test("timeline show: save with If-Match, play on two controllers, edits apply while playing", async t => {
  const { s, a, b, ca, cb } = await setup(t);
  let r = await api(s.base, "/api/shows", "POST", { name: "Made here", kind: "timeline" });
  const show = r.json();
  assert.equal(show.kind, "timeline");
  assert.equal(show.timeline.cues.length, 0);
  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  assert.equal(r.status, 409);
  assert.match(r.json().error, /empty/);
  r = await request(s.base, `/api/shows/${show.id}/sequence`, { method: "PUT", body: Buffer.from("x"), headers: { "content-type": "application/octet-stream" } });
  assert.equal(r.status, 409, "a timeline show has no .fseq");

  const tl = { durationMs: 20000, bpm: 120, beatOffsetMs: 0, cues: [cue("q_a", ca.id, 0, 20000, [255, 0, 0]), cue("q_b", cb.id, 0, 20000, [0, 0, 255])] };
  const put = (body, tag) => request(s.base, `/api/shows/${show.id}/timeline`, { method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(tag ? { "if-match": `"${tag}"` } : {}) } });
  r = await put(tl, show.updatedAt);
  assert.equal(r.status, 200, r.text());
  const saved = r.json();
  r = await put(tl, show.updatedAt);
  assert.equal(r.status, 409, "based on an old version");
  assert.equal(r.json().updatedAt, saved.updatedAt);

  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  assert.equal(r.status, 200, r.text());
  await until(() => px(a)?.[0] === 255 && px(b)?.[2] === 255, 4000, "red on A, blue on B");
  assert.deepEqual(px(a, 19), [255, 0, 0]);

  // change A's cue to green while it plays
  tl.cues[0] = cue("q_a", ca.id, 0, 20000, [0, 255, 0]);
  r = await put(tl, saved.updatedAt);
  assert.equal(r.status, 200, r.text());
  await until(() => px(a)?.[1] === 255 && px(a)?.[0] === 0, 3000, "A turns green");
  await api(s.base, "/api/player/stop", "POST", {});
  await until(() => !a.rt, 3000, "A back to its own effect");
});

test("show lists: one after another, skipping shows that can't play, then idle", async t => {
  const { s, a, ca } = await setup(t);
  s.app.player.gapMs = 50;
  const one = await timelineShow(s, "One", [cue("q_1", ca.id, 0, 1000, [255, 0, 0])], 1000);
  const two = await timelineShow(s, "Two", [cue("q_2", ca.id, 0, 1000, [0, 255, 0])], 1000);
  const empty = (await api(s.base, "/api/shows", "POST", { name: "Empty", kind: "timeline" })).json();
  const seen = [];
  const send = s.app.sse.send.bind(s.app.sse);
  s.app.sse.send = (ev, d) => { if (ev === "player" && d.state === "playing" && seen.at(-1) !== d.name) seen.push(d.name); return send(ev, d); };

  let r = await api(s.base, "/api/player/list", "POST", { shows: [one.id, empty.id, two.id] });
  assert.equal(r.status, 200, r.text());
  let st = r.json();
  assert.equal(st.name, "One");
  assert.equal(st.list.count, 2, "the empty show is left out");
  assert.equal(st.list.next.name, "Two");
  await until(() => px(a)?.[1] === 255, 3000, "the second show");
  await until(() => s.app.player.status().state === "idle" && !s.app.player.list, 3000, "the list ends");
  assert.deepEqual(seen, ["One", "Two"]);
  await until(() => !a.rt, 3000, "A handed back after the list");

  // on repeat until a time: stop() ends it
  r = await api(s.base, "/api/player/list", "POST", { shows: [one.id, two.id], loop: true, until: "23:59" });
  st = r.json();
  assert.equal(st.list.loop, true);
  assert.ok(st.list.untilAt);
  await delay(2300);
  assert.equal(s.app.player.status().state, "playing", "still going round");
  r = await api(s.base, "/api/player/stop", "POST", {});
  assert.equal(r.json().state, "idle");
  assert.equal(r.json().list, null);

  r = await api(s.base, "/api/player/list", "POST", { shows: [empty.id] });
  assert.equal(r.status, 409);
});

test("nextLocalTime: later today or tomorrow", () => {
  const now = new Date(2026, 11, 14, 20, 30).getTime();
  assert.equal(nextLocalTime("22:00", now), new Date(2026, 11, 14, 22, 0).getTime());
  assert.equal(nextLocalTime("17:00", now), new Date(2026, 11, 15, 17, 0).getTime());
  assert.equal(nextLocalTime("20:30", now), new Date(2026, 11, 15, 20, 30).getTime());
});

test("sound command: ffplay or mpg123, seeking, custom command", () => {
  const dir = tmpDir();
  // an MP3 frame header: MPEG-1 Layer III, 48 kHz, after an ID3 tag
  const mp3 = path.join(dir, "song.mp3");
  fs.writeFileSync(mp3, Buffer.concat([Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x02"), Buffer.alloc(2), Buffer.from([0xff, 0xfb, 0x94, 0x00]), Buffer.alloc(400)]));
  assert.equal(mp3SampleRate(mp3), 48000);
  const both = { ffplay: "/usr/bin/ffplay", mpg123: "/usr/bin/mpg123" };
  let c = audioCommand({ file: mp3, type: "audio/mpeg", startMs: 2500 }, { player: "auto" }, both);
  assert.equal(c.name, "ffplay");
  assert.deepEqual(c.args, ["-nodisp", "-autoexit", "-loglevel", "error", "-ss", "2.500", mp3]);
  c = audioCommand({ file: mp3, type: "audio/mpeg", startMs: 2400 }, { player: "mpg123", device: "hw:1,0" }, both);
  assert.deepEqual(c.args, ["-q", "-o", "alsa", "-a", "hw:1,0", "-k", "100", mp3], "2.4 s at 48 kHz = 100 frames of 1152 samples");
  assert.throws(() => audioCommand({ file: "x.m4a", type: "audio/mp4" }, { player: "auto" }, { mpg123: "/usr/bin/mpg123" }), /only plays MP3/);
  assert.throws(() => audioCommand({ file: mp3, type: "audio/mpeg" }, { player: "auto" }, {}), /no sound player/);
  c = audioCommand({ file: "/data/a b.mp3", type: "audio/mpeg", startMs: 1500 }, {}, {}, 'play "{file}" trim {start}');
  assert.deepEqual([c.bin, ...c.args], ["play", "/data/a b.mp3", "trim", "1.500"]);
  assert.deepEqual(splitCommand('a "b c" d'), ["a", "b c", "d"]);
});

test("sound from the server: the song starts with the show and stops with it; the delay holds the lights", async t => {
  const dir = tmpDir();
  const log = path.join(dir, "fake-player.log");
  const fake = path.join(dir, "fake-player.mjs");
  fs.writeFileSync(fake, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n"); process.on("SIGTERM", () => { fs.appendFileSync(${JSON.stringify(log)}, "stopped\\n"); process.exit(0); }); setInterval(() => {}, 1000);`);
  const { s, a, ca } = await setup(t, { audioCommand: `"${process.execPath}" "${fake}" {file} {start}` });
  const show = await timelineShow(s, "Loud", [cue("q_1", ca.id, 0, 10000, [255, 0, 0])], 10000);
  await request(s.base, `/api/shows/${show.id}/audio`, { method: "PUT", body: Buffer.alloc(2000, 1), headers: { "content-type": "audio/mpeg", "x-filename": "loud.mp3" } });

  let r = await api(s.base, "/api/settings", "PUT", { shows: { sound: "server", latencyMs: 400 } });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().shows.sound, "server");
  assert.equal((await api(s.base, "/api/settings", "PUT", { shows: { device: "hw:0; rm -rf /" } })).status, 400);
  assert.equal((await api(s.base, "/api/settings", "PUT", { shows: { player: "vlc" } })).status, 400, "only known players: no way to name a program from the API");

  const t0 = Date.now();
  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", { startMs: 2000 });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().audio.player, path.basename(process.execPath));
  await until(() => fs.existsSync(log) && fs.readFileSync(log, "utf8").includes("["), 3000, "the player program starts");
  const args = JSON.parse(fs.readFileSync(log, "utf8").split("\n")[0]);
  assert.deepEqual(args, [s.app.shows.audioPath(show.id), "2.000"]);
  await until(() => px(a)?.[0] === 255, 3000, "lights");
  assert.ok(Date.now() - t0 >= 380, "the lights waited for the sound delay");
  await api(s.base, "/api/player/stop", "POST", {});
  await until(() => fs.readFileSync(log, "utf8").includes("stopped"), 3000, "the player program is stopped");

  // the song stays in the browser when sound is "browser"
  await api(s.base, "/api/settings", "PUT", { shows: { sound: "browser" } });
  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  assert.equal(r.json().audio, null);
  await api(s.base, "/api/player/stop", "POST", {});
});

test("sound from the server without a sound card: said plainly; the lights play anyway", async t => {
  assert.equal(soundDeviceProblem({ platform: "linux", exists: () => false }), NO_SOUND_DEVICE);
  assert.equal(soundDeviceProblem({ platform: "linux", exists: () => true }), null);
  assert.equal(soundDeviceProblem({ platform: "darwin", exists: () => false }), null);
  assert.match(explainPlayerError("mpg123", 255, "main: [src/mpg123.c:check_fatal_output():337] error: out123 error 3: failure loading driver module\n"), /^mpg123 couldn't open the sound output/);
  assert.equal(explainPlayerError("ffplay", 1, "something else\nbad file\n"), "ffplay stopped (exit 1): bad file");

  const { s, a, ca } = await setup(t, { audioPlayers: { mpg123: "/usr/bin/mpg123" }, soundDevice: () => NO_SOUND_DEVICE });
  const show = await timelineShow(s, "Quiet", [cue("q_1", ca.id, 0, 10000, [0, 255, 0])], 10000);
  await request(s.base, `/api/shows/${show.id}/audio`, { method: "PUT", body: Buffer.alloc(2000, 1), headers: { "content-type": "audio/mpeg", "x-filename": "quiet.mp3" } });
  await api(s.base, "/api/settings", "PUT", { shows: { sound: "server" } });
  assert.equal((await api(s.base, "/api/player/sound")).json().noSoundCard, NO_SOUND_DEVICE);
  let r = await api(s.base, "/api/player/sound-test", "POST", {});
  assert.equal(r.status, 409);
  assert.match(r.json().error, /no sound card/);
  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  assert.equal(r.status, 200, r.text());
  assert.match(r.json().audio.error, /no sound card/);
  await until(() => px(a)?.[1] === 255, 3000, "the lights play without the song");
  await api(s.base, "/api/player/stop", "POST", {});
  // a chosen device: the server tries it
  await api(s.base, "/api/settings", "PUT", { shows: { device: "hw:1,0" } });
  assert.equal((await api(s.base, "/api/player/sound")).json().noSoundCard, null);
});

test("show power: devices on when a show starts, off a while after the last one", async t => {
  const { s, ca } = await setup(t);
  await s.app.stores.devices.update(d => { d.devices.push({ id: "d_fm", name: "FM transmitter", color: "#ff0000", entities: ["switch.fm"], order: 0 }); });
  const calls = [];
  s.app.devices.command = async (id, cmd) => { calls.push([id, cmd.on]); return {}; };
  let r = await api(s.base, "/api/settings", "PUT", { shows: { power: ["d_fm"], powerOffSec: 0 } });
  assert.equal(r.status, 200, r.text());
  assert.equal((await api(s.base, "/api/settings", "PUT", { shows: { power: ["d_nope"] } })).status, 400);
  const show = await timelineShow(s, "Powered", [cue("q_1", ca.id, 0, 1000, [255, 0, 0])], 1000);
  await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  assert.deepEqual(calls, [["d_fm", true]]);
  await until(() => calls.length === 2, 4000, "off after the show");
  assert.deepEqual(calls[1], ["d_fm", false]);
  // removing the device drops it from show power
  assert.equal((await api(s.base, "/api/devices/d_fm", "DELETE")).status, 200);
  assert.deepEqual((await api(s.base, "/api/settings")).json().shows.power, []);
});

test("listen API: only the playing show, without controller details", async t => {
  const { s, ca } = await setup(t);
  await api(s.base, "/api/settings", "PUT", { shows: { station: "88.1 FM" } });
  const show = await timelineShow(s, "Sing", [cue("q_1", ca.id, 0, 5000, [255, 0, 0])], 5000);
  const other = await timelineShow(s, "Other", [cue("q_1", ca.id, 0, 5000, [255, 0, 0])], 5000);
  for (const x of [show, other]) await request(s.base, `/api/shows/${x.id}/audio`, { method: "PUT", body: Buffer.alloc(3000, 7), headers: { "content-type": "audio/mpeg", "x-filename": "s.mp3" } });
  let r = await api(s.base, "/api/listen");
  assert.equal(r.json().state, "idle");
  assert.equal(r.json().station, "88.1 FM");
  assert.equal((await request(s.base, `/api/listen/audio/${show.id}`)).status, 404, "nothing plays");
  await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  r = await api(s.base, "/api/listen");
  const l = r.json();
  assert.equal(l.state, "playing"); assert.equal(l.name, "Sing"); assert.equal(l.song, true);
  assert.equal(JSON.stringify(l).includes("127.0.0.1"), false, "no controller addresses");
  r = await request(s.base, `/api/listen/audio/${show.id}`, { headers: { range: "bytes=0-99" } });
  assert.equal(r.status, 206);
  assert.equal((await request(s.base, `/api/listen/audio/${other.id}`)).status, 404, "only the song that plays");
  assert.equal((await api(s.base, "/api/listen", "POST", {})).status, 405);
  await api(s.base, "/api/player/stop", "POST", {});
  // when the next show starts: nothing scheduled, then a nightly show (the next time it fires)
  assert.equal((await api(s.base, "/api/listen")).json().upcoming, null);
  await api(s.base, "/api/schedules", "POST", { name: "Porch light", controllers: [ca.id], trigger: { type: "time", time: "17:00" }, action: { type: "power", on: true } });
  assert.equal((await api(s.base, "/api/listen")).json().upcoming, null, "only schedules that play shows");
  r = await api(s.base, "/api/schedules", "POST", { name: "Nightly", trigger: { type: "time", time: "18:30" }, action: { type: "show", shows: [show.id, other.id], loop: true, until: "22:00" } });
  assert.equal(r.status, 201, r.text());
  const up = (await api(s.base, "/api/listen")).json().upcoming;
  assert.deepEqual([up.name, up.count], ["Sing", 2]);
  const at = new Date(up.at);
  assert.ok(at > Date.now() && at - Date.now() <= 24 * 3600e3 + 60e3, up.at);
  assert.deepEqual([at.getHours(), at.getMinutes()], [18, 30]);
  await api(s.base, `/api/schedules/${r.json().id}`, "PATCH", { enabled: false });
  assert.equal((await api(s.base, "/api/listen")).json().upcoming, null, "a schedule that's off");
});

test("schedules: play shows (no lights to pick), stop the show; deleting a show updates them", async t => {
  const { s, a, ca } = await setup(t);
  const show = await timelineShow(s, "Nightly", [cue("q_1", ca.id, 0, 20000, [255, 0, 0])], 20000);
  assert.throws(() => validateSchedule({ name: "x", trigger: { type: "time", time: "18:00" }, action: { type: "show", shows: [] } }), /1-50/);
  assert.throws(() => validateSchedule({ name: "x", trigger: { type: "time", time: "18:00" }, action: { type: "show", shows: ["sh_zz"] } }, { showIds: new Set() }), /unknown show/);
  assert.throws(() => validateSchedule({ name: "x", trigger: { type: "time", time: "18:00" }, action: { type: "show", shows: ["sh_a"], until: "25:00" } }), /HH:MM/);
  let r = await api(s.base, "/api/schedules", "POST", { name: "Show time", controllers: [ca.id], trigger: { type: "time", time: "18:00" }, action: { type: "show", shows: [show.id], loop: true, until: "23:59" } });
  assert.equal(r.status, 201, r.text());
  const sch = r.json();
  assert.deepEqual(sch.controllers, [], "a show says where it plays");
  assert.deepEqual(sch.action, { type: "show", shows: [show.id], loop: true, until: "23:59" });
  r = await api(s.base, `/api/schedules/${sch.id}/run`, "POST", {});
  assert.equal(r.json().ok, true, r.text());
  assert.match(r.json().detail, /Playing "Nightly" on repeat until 23:59/);
  await until(() => px(a)?.[0] === 255, 3000, "the show plays");
  assert.equal(s.app.player.status().list.label, "Show time");

  r = await api(s.base, "/api/schedules", "POST", { name: "Lights out", trigger: { type: "time", time: "23:00" }, action: { type: "show-stop" } });
  assert.equal(r.status, 201, r.text());
  r = await api(s.base, `/api/schedules/${r.json().id}/run`, "POST", {});
  assert.match(r.json().detail, /Stopped "Nightly"/);
  assert.equal(s.app.player.status().state, "idle");

  await api(s.base, `/api/shows/${show.id}`, "DELETE");
  assert.deepEqual((await api(s.base, `/api/schedules/${sch.id}`)).json().action.shows, []);
});

test("a loop started part way through goes round from the start", async t => {
  const { s, a, ca } = await setup(t);
  const show = await timelineShow(s, "Round", [cue("q_1", ca.id, 0, 500, [255, 0, 0]), cue("q_2", ca.id, 500, 500, [0, 255, 0])], 1000);
  await api(s.base, `/api/shows/${show.id}/play`, "POST", { startMs: 800, loop: true });
  await until(() => px(a)?.[1] === 255, 2000, "green (from 0.8 s)");
  await until(() => px(a)?.[0] === 255, 2000, "red: went round to the start");
  await until(() => px(a)?.[1] === 255, 2000, "green again");
  await api(s.base, "/api/player/stop", "POST", {});
});

test("timeline save with If-Match as GET's ETag says it (W/\"…\"): accepted, like the plain version", async t => {
  const s = await startApp();
  t.after(() => s.close());
  const show = (await api(s.base, "/api/shows", "POST", { name: "Tagged", kind: "timeline" })).json();
  const etag = (await api(s.base, `/api/shows/${show.id}`)).headers.etag;
  assert.equal(etag, `W/"${show.updatedAt}"`);
  const tl = { durationMs: 20000, bpm: null, beatOffsetMs: 0, cues: [] };
  const put = tag => request(s.base, `/api/shows/${show.id}/timeline`, { method: "PUT", body: JSON.stringify(tl), headers: { "content-type": "application/json", "if-match": tag } });
  let r = await put(etag);
  assert.equal(r.status, 200, r.text());
  const v2 = r.json().updatedAt;
  r = await put(etag);
  assert.equal(r.status, 409, "the old tag, weak or not, is a conflict");
  r = await put(`"${v2}"`);
  assert.equal(r.status, 200, r.text());
  r = await put(`W/"${r.json().updatedAt}"`);
  assert.equal(r.status, 200, r.text());
});
