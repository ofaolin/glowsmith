// The player while it starts and stops: a stop or another play during a start
// (engines being made, a slow hand-back of the show before) wins, and nothing
// of the overtaken runs is left behind; WLED's clock never stalls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../../www/engine/wled-engine.js";
import { Player } from "../lib/player.js";

const wait = ms => new Promise(r => setTimeout(r, ms));
const cue = (dur = 2000) => ({ id: "q_a", controllerId: "A", at: 0, dur, state: { seg: [{ fx: 9 }] }, bri: 255, beat: null, fadeIn: 0, fadeOut: 0 });
const mkShow = (id, durationMs = 20000) => ({ id, name: id, kind: "timeline", outputs: [{ controllerId: "A", channel: 1, leds: 10 }],
  timeline: { durationMs, bpm: null, beatOffsetMs: 0, cues: [cue(Math.min(2000, durationMs))] }, audio: null });

function setup(t, { shows, liveFalseMs = 0, engines = null } = {}) {
  const ctl = { id: "A", name: "A", host: "127.0.0.1", ddpPort: 5999 };
  let emits = 0;
  const mk = async o => {
    const e = await createEngine(o);
    if (engines) { engines.made++; const d = e.destroy.bind(e); e.destroy = () => { engines.destroyed++; d(); }; }
    return e;
  };
  const player = new Player({
    shows: { get: id => shows[id], audioPath: () => null },
    controllers: { get: () => ctl, list: () => [ctl], status: () => null, ensurePowered: async () => {}, pollSoon() {},
      link: () => ({ json: () => wait(liveFalseMs) }) },
    sender: { send() {} }, emit: () => { emits++; }, createEngine: mk, delays: () => ({}),
  });
  t.after(() => player.close());
  return { player, emits: () => emits };
}

test("player: a stop while a show is starting wins", async t => {
  const { player } = setup(t, { shows: { a: mkShow("a") } });
  const p = player.play("a");
  assert.equal((await player.stop()).state, "idle");
  const r = await p;
  assert.equal(r.replaced, true, "the play that was stopped says so");
  await wait(300);
  assert.equal(player.status().state, "idle", "still stopped, not playing");
});

test("player: plays one after another during a slow hand-back: the last one plays, nothing is left running", async t => {
  const engines = { made: 0, destroyed: 0 };
  const { player, emits } = setup(t, { shows: { a: mkShow("a"), b: mkShow("b"), c: mkShow("c") }, liveFalseMs: 300, engines });
  await player.play("a");
  const pB = player.play("b");
  await wait(20);
  const pC = player.play("c");
  const [rb, rc] = await Promise.all([pB, pC]);
  assert.equal(rc.showId, "c");
  assert.equal(rc.state, "playing");
  assert.equal(player.cur.showId, "c", "the show asked for last is the one playing");
  assert.ok(rb.replaced || rb.showId === "b", "b either played briefly or says it was replaced");
  player.close();
  assert.equal(engines.destroyed, engines.made, "every run's engines are freed");
  const e0 = emits();
  await wait(1200);
  assert.equal(emits() - e0, 0, "no run keeps sending its status");
});

test("player: two plays at once: the later one plays, the earlier one's engines are freed", async t => {
  const engines = { made: 0, destroyed: 0 };
  const { player } = setup(t, { shows: { a: mkShow("a"), b: mkShow("b") }, engines });
  const [ra, rb] = await Promise.all([player.play("a"), player.play("b")]);
  assert.equal(ra.replaced, true);
  assert.equal(rb.showId, "b");
  assert.equal(player.cur.showId, "b");
  assert.equal(engines.made - engines.destroyed, 1, "only the playing show's engine is alive");
});

test("player: a looping timeline made shorter while it plays: WLED's clock keeps running", async t => {
  const shows = { a: mkShow("a", 600) };
  const { player } = setup(t, { shows });
  await player.play("a", { loop: true });
  await wait(900);   // in the second lap
  const lane = player.cur.lanes.get("A");
  const clocks = [];
  const render = lane.render.bind(lane);
  lane.render = (at, clock) => { clocks.push(clock); return render(at, clock); };
  const tl = { ...shows.a.timeline, durationMs: 300, cues: [cue(300)] };
  shows.a = { ...shows.a, timeline: tl };
  player.updateTimeline(shows.a);
  await wait(400);
  assert.ok(clocks.length > 5, `frames: ${clocks.length}`);
  assert.ok(clocks.every((c, i) => !i || c > clocks[i - 1]), `the clock goes forward on every frame: ${clocks.map(Math.round)}`);
  assert.ok(clocks.at(-1) - clocks[0] > 250, "…at the speed of time");
});

test("player: stop returns at once; the controllers are handed back in the background; a play right after isn't undone; close waits", async t => {
  const ctl = { id: "A", name: "A", host: "127.0.0.1", ddpPort: 5999 };
  const handBacks = [];
  const player = new Player({
    shows: { get: () => mkShow("a"), audioPath: () => null },
    controllers: { get: () => ctl, list: () => [ctl], status: () => null, ensurePowered: async () => {}, pollSoon() {},
      link: () => ({ json: async (_p, body) => { handBacks.push(Date.now()); await wait(400); return body; } }) },
    sender: { send() {} }, createEngine, delays: () => ({}),
  });
  t.after(() => player.close());
  await player.play("a");
  let t0 = Date.now();
  const st = await player.stop();
  assert.equal(st.state, "idle");
  assert.ok(Date.now() - t0 < 200, `stop didn't wait for the hand-back (${Date.now() - t0} ms)`);
  assert.equal(handBacks.length, 1, "the hand-back is on its way");
  // play again right away: it plays, and keeps playing once the old hand-back lands
  await player.play("a");
  await wait(500);
  assert.equal(player.status().state, "playing");
  assert.equal(handBacks.length, 1, "no further hand-back for a controller that is streaming again");
  // shutting down hands the run back, and the promise waits for it (bounded by the caller)
  t0 = Date.now();
  await player.close();
  assert.equal(handBacks.length, 2);
  assert.ok(Date.now() - t0 >= 350, "close waited for the hand-back");
});

test("player: a name that won't resolve doesn't hold the show; the address it last reported stands in; IPv6 is refused clearly", async t => {
  const ctls = {
    A: { id: "A", name: "A", host: "127.0.0.1", ddpPort: 5999 },
    B: { id: "B", name: "B", host: "slow.local", ddpPort: 5999 },
    C: { id: "C", name: "C", host: "[::1]", ddpPort: 5999 },
    D: { id: "D", name: "D", host: "nope.invalid", ddpPort: 5999 },
  };
  const show = { ...mkShow("a"), outputs: Object.keys(ctls).map((id, i) => ({ controllerId: id, channel: 1 + i * 30, leds: 10 })) };
  let known = null;
  const player = new Player({
    shows: { get: () => show, audioPath: () => null },
    controllers: { get: id => ctls[id], list: () => Object.values(ctls), status: id => id === "B" ? known : null, ensurePowered: async () => {}, pollSoon() {}, link: () => null },
    sender: { send() {} }, createEngine, delays: () => ({}),
    lookup: host => host === "nope.invalid" ? Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND nope.invalid"), { code: "ENOTFOUND" })) : new Promise(() => {}), lookupMs: 100,
  });
  t.after(() => player.close());
  let t0 = Date.now();
  let st = await player.play("a");
  assert.ok(Date.now() - t0 < 1000, `started within the lookup's bound (${Date.now() - t0} ms)`);
  const out = id => st.outputs.find(o => o.controllerId === id);
  assert.equal(out("A").error, null);
  assert.match(out("B").error, /couldn't be found in 0.1 s/);
  assert.match(out("C").error, /IPv6/);
  assert.match(out("D").error, /ENOTFOUND/);
  await player.stop();
  // the address B reported while it was online stands in when its name is slow (not when the name doesn't exist)
  known = { online: true, info: { ip: "127.0.0.1" } };
  st = await player.play("a");
  assert.equal(out("B").error, null);
  assert.equal(out("B").ip, "127.0.0.1");
  assert.match(out("D").error, /ENOTFOUND/);
});
