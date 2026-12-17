// Shows: upload a sequence and a song, map channels to controllers, play over
// DDP to virtual controllers (emu/wled-emu.js) and stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startApp, api, request, delay } from "./helpers.js";
import { startEmulator } from "../../emu/wled-emu.js";
import { makeFseq } from "./fseq-helpers.js";
import { autoOutputs, validateOutputs } from "../lib/shows.js";

async function until(fn, ms = 4000, what = "condition") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

// frame f: every LED of controller A = [f, 1, 2], of controller B = [f, 200, 100]
function twoControllerFrames(n, ledsA, ledsB) {
  return Array.from({ length: n }, (_, f) => {
    const b = Buffer.alloc((ledsA + ledsB) * 3);
    for (let i = 0; i < ledsA; i++) b.set([f, 1, 2], i * 3);
    for (let i = 0; i < ledsB; i++) b.set([f, 200, 100], (ledsA + i) * 3);
    return b;
  });
}

async function setup(t) {
  const a = await startEmulator({ name: "A", leds: 20 });
  const b = await startEmulator({ name: "B", leds: 10 });
  const s = await startApp();
  t.after(async () => { await s.close(); await a.close(); await b.close(); });
  const mk = async (emu, name) => (await api(s.base, "/api/controllers", "POST", { name, host: `127.0.0.1:${emu.port}`, ddpPort: emu.ddpPort })).json();
  const ca = await mk(a, "A"), cb = await mk(b, "B");
  await s.app.controllers.poll(ca.id); await s.app.controllers.poll(cb.id);
  return { s, a, b, ca, cb };
}

test("outputs: validation and back-to-back defaults", () => {
  assert.deepEqual(autoOutputs([{ id: "c_a", leds: 20 }, { id: "c_x" }, { id: "c_b", leds: 10 }]),
    [{ controllerId: "c_a", channel: 1, leds: 20 }, { controllerId: "c_b", channel: 61, leds: 10 }]);
  assert.throws(() => validateOutputs([{ controllerId: "c_a", channel: 0, leds: 1 }]), /channel/);
  assert.throws(() => validateOutputs([{ controllerId: "c_a", channel: 1, leds: 1 }, { controllerId: "c_a", channel: 4, leds: 1 }]), /twice/);
  assert.throws(() => validateOutputs([{ controllerId: "c_z", channel: 1, leds: 1 }], { controllerIds: new Set(["c_a"]) }), /no such controller/);
});

test("create, upload, play to two controllers over DDP, stop hands them back", async t => {
  const { s, a, b, ca, cb } = await setup(t);
  const events = [];
  const unsub = s.app.sse.send.bind(s.app.sse);
  s.app.sse.send = (ev, d) => { events.push([ev, d]); return unsub(ev, d); };

  let r = await api(s.base, "/api/shows", "POST", { name: "Jingle" });
  assert.equal(r.status, 201);
  const show = r.json();
  // default outputs: both controllers, back to back in controller order
  assert.deepEqual(show.outputs, [{ controllerId: ca.id, channel: 1, leds: 20 }, { controllerId: cb.id, channel: 61, leds: 10 }]);

  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  assert.equal(r.status, 409);
  assert.match(r.json().error, /sequence/);

  const fseq = makeFseq(twoControllerFrames(400, 20, 10), { stepMs: 25, compression: "zlib", framesPerBlock: 50, mf: "jingle.mp3" });
  r = await request(s.base, `/api/shows/${show.id}/sequence`, { method: "PUT", body: fseq, headers: { "content-type": "application/octet-stream", "x-filename": encodeURIComponent("Jingle Bells.fseq") } });
  assert.equal(r.status, 200, r.text());
  const seq = r.json().sequence;
  assert.equal(seq.frames, 400); assert.equal(seq.stepMs, 25); assert.equal(seq.durationMs, 10000);
  assert.equal(seq.channels, 90); assert.equal(seq.compression, "zlib"); assert.equal(seq.media, "jingle.mp3");
  assert.equal(seq.name, "Jingle Bells.fseq");

  r = await request(s.base, `/api/shows/${show.id}/sequence`, { method: "PUT", body: Buffer.from("not a sequence at all, sorry"), headers: { "content-type": "application/octet-stream" } });
  assert.equal(r.status, 400);
  assert.equal((await api(s.base, `/api/shows/${show.id}`)).json().sequence.frames, 400, "a bad upload keeps the old sequence");

  // song: stored and served with Range
  const song = Buffer.from(Array.from({ length: 5000 }, (_, i) => i & 255));
  r = await request(s.base, `/api/shows/${show.id}/audio`, { method: "PUT", body: song, headers: { "content-type": "audio/mpeg", "x-filename": "jingle.mp3" } });
  assert.equal(r.status, 200, r.text());
  assert.deepEqual(r.json().audio.type, "audio/mpeg");
  r = await request(s.base, `/api/shows/${show.id}/audio`, { headers: { range: "bytes=100-199" } });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 100-199/5000");
  assert.deepEqual(r.body, song.subarray(100, 200));
  r = await request(s.base, `/api/shows/${show.id}/audio`, { method: "PUT", body: Buffer.from("x"), headers: { "content-type": "text/plain" } });
  assert.equal(r.status, 415);

  // play from 2 s in
  r = await api(s.base, `/api/shows/${show.id}/play`, "POST", { startMs: 2000 });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().state, "playing");
  await until(() => a.rt?.frames > 5 && b.rt?.frames > 5, 4000, "frames on both controllers");
  // each controller gets its own channels, at the frame for "now"
  const st = (await api(s.base, "/api/player")).json();
  assert.equal(st.state, "playing");
  assert.ok(st.positionMs >= 2000 && st.positionMs < 4000, `position ${st.positionMs}`);
  const fa = a.rt.pixels[0], fb = b.rt.pixels[0];
  assert.ok(fa >= 80 && fa < 160, `controller A is on frame ${fa}`);
  assert.deepEqual([...a.rt.pixels.subarray(57, 60)], [a.rt.pixels[57], 1, 2]);
  assert.deepEqual([...b.rt.pixels.subarray(0, 3)].slice(1), [200, 100]);
  assert.ok(Math.abs(fa - fb) <= 2, "both controllers are on the same frame");

  // the controllers report realtime mode, and the status carries it
  await s.app.controllers.poll(ca.id);
  assert.deepEqual(s.app.controllers.status(ca.id).live, { mode: "DDP", source: "127.0.0.1" });

  r = await api(s.base, "/api/player/stop", "POST", {});
  assert.equal(r.json().state, "idle");
  assert.equal(r.json().last.reason, "stopped");
  await until(() => !a.rt && !b.rt, 2000, "controllers to leave realtime");
  await s.app.controllers.poll(ca.id);
  assert.equal(s.app.controllers.status(ca.id).live, null);
  assert.ok(events.some(([ev, d]) => ev === "player" && d.state === "playing"));
  assert.ok(events.some(([ev, d]) => ev === "shows" && d.id === show.id));
  const log = s.app.events.list(20).map(e => e.msg);
  assert.ok(log.some(m => /Playing "Jingle" on A, B/.test(m)), log.join("\n"));
});

test("a show plays to its end, or loops", async t => {
  const { s, a } = await setup(t);
  const show = (await api(s.base, "/api/shows", "POST", { name: "Short" })).json();
  await request(s.base, `/api/shows/${show.id}/sequence`, { method: "PUT", body: makeFseq(twoControllerFrames(8, 20, 10), { stepMs: 25 }), headers: { "content-type": "application/octet-stream" } });
  await api(s.base, `/api/shows/${show.id}/play`, "POST", {});
  await until(() => s.app.player.status().state === "idle", 3000, "the end");
  assert.equal(s.app.player.status().last.reason, "finished");
  await until(() => !a.rt, 2000, "realtime to end");

  await api(s.base, `/api/shows/${show.id}/play`, "POST", { loop: true });
  await delay(600);
  assert.equal(s.app.player.status().state, "playing");
  assert.ok(a.rt.frames > 15, `looped: ${a.rt.frames} frames`);
  await api(s.base, "/api/player/stop", "POST", {});
});

test("test pattern: WLED's Rainbow runs across the outputs in channel order", async t => {
  const { s, a, b, ca, cb } = await setup(t);
  // B first in the sequence, then A
  const show = (await api(s.base, "/api/shows", "POST", { name: "Order", outputs: [{ controllerId: cb.id, channel: 1, leds: 10 }, { controllerId: ca.id, channel: 31, leds: 20 }] })).json();
  const r = await api(s.base, `/api/shows/${show.id}/test`, "POST", { seconds: 2 });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().mode, "test");
  await until(() => a.rt?.frames > 3 && b.rt?.frames > 3, 3000, "test frames");
  const lit = px => px.some(v => v > 0);
  assert.ok(lit(a.rt.pixels) && lit(b.rt.pixels));
  // a gradient: B's last LED and A's first are close in color (one continuous strip)
  const near = (p, q) => Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]);
  assert.ok(near([...b.rt.pixels.subarray(27, 30)], [...a.rt.pixels.subarray(0, 3)]) < 120);
  await api(s.base, "/api/player/stop", "POST", {});
});

test("an unreachable controller is skipped; deleting a controller drops its outputs", async t => {
  const { s, a, ca, cb } = await setup(t);
  const show = (await api(s.base, "/api/shows", "POST", { name: "Gone" })).json();
  await request(s.base, `/api/shows/${show.id}/sequence`, { method: "PUT", body: makeFseq(twoControllerFrames(200, 20, 10), { stepMs: 25 }), headers: { "content-type": "application/octet-stream" } });
  await s.app.controllers.update(cb.id, { host: "nonexistent-host.invalid" });
  const st = (await api(s.base, `/api/shows/${show.id}/play`, "POST", {})).json();
  assert.equal(st.outputs.find(o => o.controllerId === ca.id).error, null);
  assert.ok(st.outputs.find(o => o.controllerId === cb.id).error);
  await until(() => a.rt?.frames > 2, 3000, "frames on A");
  await api(s.base, `/api/shows/${show.id}`, "DELETE");
  assert.equal(s.app.player.status().state, "idle");
  assert.equal((await api(s.base, `/api/shows/${show.id}`)).status, 404);

  const show2 = (await api(s.base, "/api/shows", "POST", { name: "Two" })).json();
  assert.equal(show2.outputs.length, 2);
  await api(s.base, `/api/controllers/${cb.id}`, "DELETE");
  assert.deepEqual((await api(s.base, `/api/shows/${show2.id}`)).json().outputs.map(o => o.controllerId), [ca.id]);
});
