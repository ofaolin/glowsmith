// Run with an explicit time zone: these tests pin TZ=America/New_York.
process.env.TZ = "America/New_York";

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Scheduler, occurrencesBetween, validateSchedule, inSeason } from "../lib/scheduler.js";
import { JsonFile } from "../lib/store.js";
import { tmpDir, silent } from "./helpers.js";

const NYC = { lat: 40.7128, lon: -74.006 };

function setup(schedules, { start, location = null, file } = {}) {
  const clock = { t: Date.parse(start), now() { return this.t; } };
  const f = file || path.join(tmpDir(), "schedules.json");
  const store = new JsonFile(f, { schedules: [] }, { log: silent }).load();
  if (schedules) store.data.schedules = schedules.map((s, i) => ({ id: "s" + i, enabled: true, controllers: ["c1"], season: null, action: { type: "power", on: true }, lastRun: null, ...s }));
  const runs = [];
  const sched = new Scheduler({
    store, clock, log: silent, getLocation: () => location,
    execute: async (s) => { runs.push({ id: s.id, at: new Date(clock.t).toISOString() }); return { ok: true, detail: "done" }; },
  });
  // advance the clock in 15 s ticks up to `to`
  const runUntil = async (to) => { const end = Date.parse(to); while (clock.t < end) { clock.t = Math.min(clock.t + 15000, end); await sched.tick(); } };
  return { clock, store, sched, runs, runUntil, file: f };
}

test("TZ is America/New_York", () => {
  assert.equal(new Date("2025-01-15T12:00:00Z").getTimezoneOffset(), 300);
  assert.equal(new Date("2025-07-15T12:00:00Z").getTimezoneOffset(), 240);
});

test("a daily time schedule runs exactly once per day at its local time", async () => {
  const { runs, runUntil, store } = setup([{ trigger: { type: "time", time: "17:30", days: [0, 1, 2, 3, 4, 5, 6] } }], { start: "2025-01-10T17:00:00-05:00" });
  await runUntil("2025-01-12T18:00:00-05:00");
  assert.deepEqual(runs.map(r => r.at), ["2025-01-10T22:30:00.000Z", "2025-01-11T22:30:00.000Z", "2025-01-12T22:30:00.000Z"]);
  assert.equal(store.get().schedules[0].lastRun.ok, true);
  assert.equal(store.get().schedules[0].lastSlot, "2025-01-12T22:30:00.000Z");
});

test("weekday filter", async () => {
  // 2025-01-13 is a Monday
  const { runs, runUntil } = setup([{ trigger: { type: "time", time: "07:00", days: [1, 3] } }], { start: "2025-01-12T00:00:00-05:00" });
  await runUntil("2025-01-19T00:00:00-05:00");
  assert.deepEqual(runs.map(r => new Date(r.at).getDay()), [1, 3]);
});

test("disabled schedules don't run", async () => {
  const { runs, runUntil } = setup([{ enabled: false, trigger: { type: "time", time: "17:30" } }], { start: "2025-01-10T17:00:00-05:00" });
  await runUntil("2025-01-10T18:00:00-05:00");
  assert.equal(runs.length, 0);
});

test("seasons wrap the year end (inclusive)", () => {
  const s = { from: "11-15", to: "01-10" };
  const d = (m, day) => new Date(2025, m - 1, day, 12);
  assert.equal(inSeason(s, d(11, 14)), false);
  assert.equal(inSeason(s, d(11, 15)), true);
  assert.equal(inSeason(s, d(12, 31)), true);
  assert.equal(inSeason(s, d(1, 1)), true);
  assert.equal(inSeason(s, d(1, 10)), true);
  assert.equal(inSeason(s, d(1, 11)), false);
  assert.equal(inSeason(s, d(7, 4)), false);
  assert.equal(inSeason({ from: "06-01", to: "08-31" }, d(7, 4)), true);
  assert.equal(inSeason({ from: "06-01", to: "08-31" }, d(9, 1)), false);
});

test("a wrapping season schedule runs across New Year and stops after", async () => {
  const sched = { id: "x", enabled: true, trigger: { type: "time", time: "18:00" }, season: { from: "12-30", to: "01-02" } };
  const occ = occurrencesBetween(sched, Date.parse("2025-12-25T00:00:00-05:00"), Date.parse("2026-01-10T00:00:00-05:00"), null);
  assert.deepEqual(occ.map(d => `${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${d.getMinutes()}`), ["12-30 18:0", "12-31 18:0", "1-1 18:0", "1-2 18:0"]);
});

test("DST spring forward: a 02:30 schedule runs once, at 03:30 EDT", async () => {
  const { runs, runUntil } = setup([{ trigger: { type: "time", time: "02:30" } }], { start: "2025-03-08T12:00:00-05:00" });
  await runUntil("2025-03-10T12:00:00-04:00");
  assert.deepEqual(runs.map(r => r.at), ["2025-03-09T07:30:00.000Z", "2025-03-10T06:30:00.000Z"]);
  // 2025-03-08 02:30 EST was before the start
});

test("DST fall back: a 01:30 schedule runs once (first 01:30), not again an hour later", async () => {
  const { runs, runUntil } = setup([{ trigger: { type: "time", time: "01:30" } }], { start: "2025-11-01T12:00:00-04:00" });
  await runUntil("2025-11-03T12:00:00-05:00");
  assert.deepEqual(runs.map(r => r.at), ["2025-11-02T05:30:00.000Z", "2025-11-03T06:30:00.000Z"]);
});

test("17:30 local is the right UTC instant on both sides of a DST change", async () => {
  const { runs, runUntil } = setup([{ trigger: { type: "time", time: "17:30" } }], { start: "2025-03-08T00:00:00-05:00" });
  await runUntil("2025-03-10T00:00:00-04:00");
  assert.deepEqual(runs.map(r => r.at), ["2025-03-08T22:30:00.000Z", "2025-03-09T21:30:00.000Z"]);
});

test("no double run across a restart", async () => {
  const a = setup([{ trigger: { type: "time", time: "17:30" } }], { start: "2025-01-10T17:29:50-05:00" });
  await a.runUntil("2025-01-10T17:30:10-05:00");
  assert.equal(a.runs.length, 1);
  // "restart": a new scheduler reading the same file, 20 s later
  const b = setup(null, { start: "2025-01-10T17:30:30-05:00", file: a.file });
  assert.equal(b.store.get().schedules.length, 1);
  await b.sched.tick();
  await b.runUntil("2025-01-10T17:35:00-05:00");
  assert.equal(b.runs.length, 0);
});

test("on start, missed runs older than 2 minutes are skipped, newer ones run", async () => {
  const late = setup([{ trigger: { type: "time", time: "17:30" } }], { start: "2025-01-10T17:32:30-05:00" });
  await late.sched.tick();
  assert.equal(late.runs.length, 0);
  const recent = setup([{ trigger: { type: "time", time: "17:30" } }], { start: "2025-01-10T17:31:30-05:00" });
  await recent.sched.tick();
  assert.equal(recent.runs.length, 1);
});

test("a long gap between ticks (sleep) runs only the latest missed occurrence within the grace window", async () => {
  const s = setup([{ trigger: { type: "time", time: "17:30" } }, { trigger: { type: "time", time: "17:31" } }], { start: "2025-01-10T17:00:00-05:00" });
  await s.sched.tick();
  s.clock.t = Date.parse("2025-01-10T17:31:30-05:00");
  await s.sched.tick();
  assert.deepEqual(s.runs.map(r => r.id).sort(), ["s0", "s1"]);
  s.clock.t = Date.parse("2025-01-10T19:00:00-05:00");   // asleep for 1.5 h
  await s.sched.tick();
  assert.equal(s.runs.length, 2);
});

test("an occurrence that comes due while the schedule is still running (manual run, slow boot) runs right after", async () => {
  const clock = { t: Date.parse("2025-01-10T17:29:00-05:00"), now() { return this.t; } };
  const store = new JsonFile(path.join(tmpDir(), "schedules.json"), { schedules: [] }, { log: silent }).load();
  store.data.schedules = [{ id: "s0", name: "x", enabled: true, controllers: ["c1"], season: null, action: { type: "power", on: true }, lastRun: null, trigger: { type: "time", time: "17:30" } }];
  const runs = [];
  let release;
  const sched = new Scheduler({
    store, clock, log: silent, getLocation: () => null,
    execute: async (s, { manual }) => { runs.push(manual ? "manual" : new Date(clock.t).toISOString()); if (manual) await new Promise(r => { release = r; }); return { ok: true, detail: "done" }; },
  });
  await sched.tick();
  const manual = sched.runNow("s0");
  for (let i = 0; i < 12; i++) { clock.t += 15000; await sched.tick(); }   // 17:30 passes while the manual run is busy
  assert.deepEqual(runs, ["manual"]);
  release(); await manual;
  clock.t += 15000; await sched.tick(); await sched.idle();
  assert.equal(runs.length, 2);
  assert.equal(store.get().schedules[0].lastSlot, "2025-01-10T22:30:00.000Z");
  clock.t += 15000; await sched.tick(); await sched.idle();
  assert.equal(runs.length, 2);   // and only once
});

test("sun schedule: sunset −15 min in New York on 2024-06-20 (sunset 20:30)", async () => {
  const { runs, runUntil } = setup([{ trigger: { type: "sun", event: "sunset", offsetMin: -15 } }], { start: "2024-06-20T12:00:00-04:00", location: NYC });
  await runUntil("2024-06-20T23:00:00-04:00");
  assert.equal(runs.length, 1);
  const at = new Date(runs[0].at);
  assert.equal(at.getHours(), 20);
  assert.ok(Math.abs(at.getMinutes() - 15) <= 2, runs[0].at);
});

test("sun schedules without a location don't run", async () => {
  const { runs, runUntil } = setup([{ trigger: { type: "sun", event: "sunrise", offsetMin: 0 } }], { start: "2024-06-20T00:00:00-04:00" });
  await runUntil("2024-06-20T12:00:00-04:00");
  assert.equal(runs.length, 0);
});

test("upcoming lists the next occurrences in order", () => {
  const { sched } = setup([
    { trigger: { type: "time", time: "17:30", days: [1, 2, 3, 4, 5] } },
    { trigger: { type: "sun", event: "sunrise", offsetMin: 0 } },
  ], { start: "2025-01-13T12:00:00-05:00", location: NYC });   // Monday noon
  const next = sched.upcoming(7);
  assert.equal(next.filter(n => n.scheduleId === "s0").length, 5);
  assert.equal(next.filter(n => n.scheduleId === "s1").length, 7);
  for (let i = 1; i < next.length; i++) assert.ok(next[i - 1].at <= next[i].at);
  assert.ok(Date.parse(next[0].at) > Date.parse("2025-01-13T12:00:00-05:00"));
});

test("a failing action is recorded in lastRun and doesn't stop the scheduler", async () => {
  const s = setup([{ trigger: { type: "time", time: "17:30" } }], { start: "2025-01-10T17:29:00-05:00" });
  s.sched.execute = async () => { throw new Error("boom"); };
  await s.runUntil("2025-01-10T17:31:00-05:00");
  assert.deepEqual({ ok: s.store.get().schedules[0].lastRun.ok, detail: s.store.get().schedules[0].lastRun.detail }, { ok: false, detail: "boom" });
});

test("validateSchedule", () => {
  const ok = { name: "Evening", controllers: ["c1"], trigger: { type: "time", time: "7:05" }, action: { type: "preset", ps: 3 } };
  const v = validateSchedule(ok, { controllerIds: new Set(["c1"]) });
  assert.equal(v.trigger.time, "07:05");
  assert.deepEqual(v.trigger.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(v.enabled, true);
  const bad = [
    { ...ok, name: "" }, { ...ok, controllers: [] }, { ...ok, controllers: ["nope"] },
    { ...ok, trigger: { type: "time", time: "25:00" } }, { ...ok, trigger: { type: "time", time: "10:00", days: [] } },
    { ...ok, trigger: { type: "time", time: "10:00", days: [7] } }, { ...ok, trigger: { type: "sun", event: "noon" } },
    { ...ok, trigger: { type: "sun", event: "sunset", offsetMin: 1.5 } }, { ...ok, season: { from: "13-01", to: "01-01" } },
    { ...ok, action: { type: "preset", ps: 0 } }, { ...ok, action: { type: "brightness", bri: 300 } },
    { ...ok, action: { type: "state", state: [] } }, { ...ok, action: { type: "nuke" } }, null, [],
  ];
  for (const b of bad) assert.throws(() => validateSchedule(b, { controllerIds: new Set(["c1"]) }), e => e.status === 400, JSON.stringify(b));
});

test("start(): ticks land just after multiples of tickMs (on the minute for 15 s)", async () => {
  const store = new JsonFile(path.join(tmpDir(), "schedules.json"), { schedules: [] }, { log: silent }).load();
  const sched = new Scheduler({ store, log: silent, getLocation: () => null, execute: async () => ({ ok: true }), tickMs: 200 });
  const at = [];
  sched.tick = async () => { at.push(Date.now()); };
  sched.start();
  await new Promise(r => setTimeout(r, 700));
  sched.stop();
  const timed = at.slice(1);    // the first one is the immediate tick on start
  assert.ok(timed.length >= 2, JSON.stringify(at));
  for (const t of timed) assert.ok(t % 200 < 120, `tick at +${t % 200} ms past a multiple of 200`);
  const n = at.length;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(at.length, n, "no ticks after stop()");
});
