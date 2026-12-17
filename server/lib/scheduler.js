// Server-side schedules.
//
// Times are local (process TZ). Every tick looks for occurrences in
// (lastTick, now], and never further back than `graceMs` (so after a restart
// missed runs older than 2 minutes are skipped). Each schedule remembers the
// occurrence it last ran (`lastSlot`, persisted *before* running), so an
// occurrence never runs twice, across restarts too.
//
// DST: occurrences are built from local calendar fields with `new Date(y, m,
// d, hh, mm)`, so a day has at most one occurrence. A time skipped by the
// spring-forward gap runs at the shifted time (02:30 → 03:30); a time that
// happens twice in the autumn runs once, the first time.
import { HttpError } from "./http-util.js";
import { sunEvent } from "./sun.js";

const DAY = 86400000;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const MD_RE = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const md = d => String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");

export function inSeason(season, day) {
  if (!season) return true;
  const x = md(day);
  return season.from <= season.to ? x >= season.from && x <= season.to : x >= season.from || x <= season.to;
}

// The occurrence of `trigger` on the local calendar day of `day` (a Date at
// local noon), or null.
export function occurrenceOn(schedule, day, location) {
  const tr = schedule.trigger;
  const days = Array.isArray(tr.days) && tr.days.length ? tr.days : ALL_DAYS;
  if (!days.includes(day.getDay())) return null;
  if (!inSeason(schedule.season, day)) return null;
  if (tr.type === "time") {
    const [hh, mm] = tr.time.split(":").map(Number);
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm, 0, 0);
  }
  if (tr.type === "sun") {
    if (!location) return null;
    const t = sunEvent(tr.event, day, location.lat, location.lon);
    if (!t) return null;
    const ms = t.getTime() + (tr.offsetMin || 0) * 60000;
    return new Date(Math.floor(ms / 60000) * 60000);   // whole minutes
  }
  return null;
}

// Occurrences in (fromMs, toMs], ascending.
export function occurrencesBetween(schedule, fromMs, toMs, location) {
  const out = [];
  const a = new Date(fromMs), b = new Date(toMs);
  // A sun offset can move an occurrence up to 12 h off its day: look one day
  // either side.
  let day = new Date(a.getFullYear(), a.getMonth(), a.getDate() - 1, 12);
  const end = new Date(b.getFullYear(), b.getMonth(), b.getDate() + 1, 12);
  for (let i = 0; day <= end && i < 4000; i++) {
    const t = occurrenceOn(schedule, day, location);
    if (t && t.getTime() > fromMs && t.getTime() <= toMs) out.push(t);
    day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 12);
  }
  return out.sort((x, y) => x - y);
}

// ---------- validation ----------

const bad = msg => { throw new HttpError(400, msg); };
const isInt = (v, a, b) => Number.isInteger(v) && v >= a && v <= b;

// deviceKinds: Map device id → "light" | "switch" (unknown ids are refused when given)
export function validateSchedule(input, { controllerIds, deviceKinds, showIds, partialOf } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) bad("schedule must be an object");
  const src = partialOf ? { ...partialOf, ...input } : input;
  const s = {};
  s.name = typeof src.name === "string" ? src.name.trim().slice(0, 100) : "";
  if (!s.name) bad("name is required");
  s.enabled = src.enabled === undefined ? true : !!src.enabled;

  const ctl = src.controllers === undefined || src.controllers === null ? [] : src.controllers;
  const dev = src.devices === undefined || src.devices === null ? [] : src.devices;
  if (!Array.isArray(ctl)) bad("controllers must be a list of controller ids");
  if (!Array.isArray(dev)) bad("devices must be a list of device ids");
  const showAction = src.action?.type === "show" || src.action?.type === "show-stop";   // shows say where they play
  if (!ctl.length && !dev.length && !showAction) bad("pick at least one controller or device");
  if (ctl.length > 100) bad("too many controllers");
  if (dev.length > 100) bad("too many devices");
  s.controllers = [...new Set(ctl)];
  for (const id of s.controllers) {
    if (typeof id !== "string") bad("controllers must be ids");
    if (controllerIds && !controllerIds.has(id)) bad("unknown controller: " + id);
  }
  s.devices = [...new Set(dev)];
  for (const id of s.devices) {
    if (typeof id !== "string") bad("devices must be ids");
    if (deviceKinds && !deviceKinds.has(id)) bad("unknown device: " + id);
  }
  const lightDevices = s.devices.filter(id => !deviceKinds || deviceKinds.get(id) === "light").length;

  const tr = src.trigger;
  if (!tr || typeof tr !== "object") bad("trigger is required");
  let days;
  if (tr.days === undefined || tr.days === null) days = ALL_DAYS.slice();
  else {
    if (!Array.isArray(tr.days) || !tr.days.length || !tr.days.every(d => isInt(d, 0, 6))) bad("trigger.days must list weekdays 0-6 (0 = Sunday)");
    days = [...new Set(tr.days)].sort();
  }
  if (tr.type === "time") {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(tr.time || ""));
    if (!m) bad("trigger.time must be HH:MM");
    s.trigger = { type: "time", time: m[1].padStart(2, "0") + ":" + m[2], days };
  } else if (tr.type === "sun") {
    if (tr.event !== "sunrise" && tr.event !== "sunset") bad('trigger.event must be "sunrise" or "sunset"');
    const off = tr.offsetMin === undefined ? 0 : tr.offsetMin;
    if (!isInt(off, -720, 720)) bad("trigger.offsetMin must be a whole number of minutes between -720 and 720");
    s.trigger = { type: "sun", event: tr.event, offsetMin: off, days };
  } else bad('trigger.type must be "time" or "sun"');

  if (src.season === undefined || src.season === null) s.season = null;
  else {
    const se = src.season;
    if (typeof se !== "object" || !MD_RE.test(se.from) || !MD_RE.test(se.to)) bad("season must be { from: \"MM-DD\", to: \"MM-DD\" }");
    s.season = { from: se.from, to: se.to };
  }

  const a = src.action;
  if (!a || typeof a !== "object") bad("action is required");
  if (a.type === "power") {
    if (typeof a.on !== "boolean") bad("action.on must be true or false");
    s.action = { type: "power", on: a.on };
  } else if (a.type === "preset") {
    if (!isInt(a.ps, 1, 250)) bad("action.ps must be a preset id 1-250");
    s.action = { type: "preset", ps: a.ps };
  } else if (a.type === "state") {
    if (!a.state || typeof a.state !== "object" || Array.isArray(a.state)) bad("action.state must be a WLED state object");
    if (JSON.stringify(a.state).length > 32768) bad("action.state is too large");
    s.action = { type: "state", state: a.state };
  } else if (a.type === "brightness") {
    if (!isInt(a.bri, 0, 255)) bad("action.bri must be 0-255");
    s.action = { type: "brightness", bri: a.bri };
    if (!s.controllers.length && !lightDevices) bad("brightness needs a controller or a light (switches have no brightness)");
  } else if (a.type === "light") {
    const l = { type: "light" };
    if (a.rgb !== undefined && a.rgb !== null) {
      if (!Array.isArray(a.rgb) || a.rgb.length !== 3 || !a.rgb.every(v => isInt(v, 0, 255))) bad("action.rgb must be [r, g, b] with 0-255 values");
      l.rgb = a.rgb.slice();
    }
    if (a.kelvin !== undefined && a.kelvin !== null) {
      if (!isInt(a.kelvin, 1000, 20000)) bad("action.kelvin must be a whole number 1000-20000");
      if (l.rgb) bad("action: pick a color or a color temperature, not both");
      l.kelvin = a.kelvin;
    }
    if (a.effect !== undefined && a.effect !== null) {
      if (typeof a.effect !== "string" || !a.effect || a.effect.length > 100) bad("action.effect must be an effect name");
      l.effect = a.effect;
    }
    if (a.bri !== undefined && a.bri !== null) {
      if (!isInt(a.bri, 1, 255)) bad("action.bri must be 1-255");
      l.bri = a.bri;
    }
    if (Object.keys(l).length === 1) bad("action light needs rgb, kelvin, effect or bri");
    if (!lightDevices) bad("the light action needs at least one light device");
    s.action = l;
  } else if (a.type === "show") {
    if (!Array.isArray(a.shows) || !a.shows.length || a.shows.length > 50) bad("action.shows must list 1-50 shows");
    const list = [...new Set(a.shows)];
    for (const id of list) {
      if (typeof id !== "string") bad("action.shows must be show ids");
      if (showIds && !showIds.has(id)) bad("unknown show: " + id);
    }
    let until = null;
    if (a.until !== undefined && a.until !== null && a.until !== "") {
      const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(a.until));
      if (!m) bad("action.until must be HH:MM");
      until = m[1].padStart(2, "0") + ":" + m[2];
    }
    s.action = { type: "show", shows: list, loop: !!a.loop, until };
  } else if (a.type === "show-stop") {
    s.action = { type: "show-stop" };
  } else bad('action.type must be "power", "preset", "state", "brightness", "light", "show" or "show-stop"');
  if (showAction) { s.controllers = []; s.devices = []; }
  if ((s.action.type === "preset" || s.action.type === "state") && !s.controllers.length) bad(`a ${s.action.type} action needs at least one WLED controller`);
  return s;
}

// ---------- the scheduler ----------

const DEFER_MAX_MS = 15 * 60000;

export class Scheduler {
  // store: JsonFile with { schedules: [] }
  // execute(schedule) → { ok, detail }   (does the work, never throws)
  // getLocation() → { lat, lon } | null
  constructor({ store, execute, getLocation, onRun, log, clock = Date, tickMs = 15000, graceMs = 120000 }) {
    this.store = store;
    this.execute = execute;
    this.getLocation = getLocation;
    this.onRun = onRun || (() => {});
    this.log = log;
    this.clock = clock;
    this.tickMs = tickMs;
    this.graceMs = graceMs;
    this.lastTick = clock.now() - graceMs;
    this.running = new Map();    // schedule id → promise
    this.deferred = new Map();   // schedule id → window start kept while it was still running
    this.timer = null;
    this.warnedNoLocation = false;
  }

  start() {
    if (this.timer) return;
    this.lastTick = Math.max(this.lastTick, this.clock.now() - this.graceMs);
    // Ticks land just after multiples of tickMs (15 s divides a minute), so a
    // 17:30 schedule runs at 17:30:00, not up to 15 s late.
    const next = () => {
      const now = this.clock.now();
      this.timer = setTimeout(() => {
        if (!this.timer) return;
        this.tick().catch(e => this.log?.error("scheduler tick failed:", e));
        if (this.timer) next();
      }, this.tickMs - (((now % this.tickMs) + this.tickMs) % this.tickMs) + 20);
      this.timer.unref?.();
    };
    next();
    setImmediate(() => this.tick().catch(e => this.log?.error("scheduler tick failed:", e)));
  }

  stop() { clearTimeout(this.timer); this.timer = null; }

  // Waits for runs in progress.
  async idle() { await Promise.allSettled([...this.running.values()]); }

  // One tick. Returns the runs it started (promises), for tests.
  async tick() {
    const now = this.clock.now();
    const from = Math.max(this.lastTick, now - this.graceMs);
    this.lastTick = now;
    const loc = this.getLocation();
    const started = [];
    for (const s of this.store.get().schedules) {
      if (!s.enabled) { this.deferred.delete(s.id); continue; }
      if (this.running.has(s.id)) {
        // Still busy with an earlier run (a power-on can wait minutes for a
        // boot): keep the window open so an occurrence that comes due
        // meanwhile runs as soon as it's done, instead of being skipped.
        if (!this.deferred.has(s.id)) this.deferred.set(s.id, from);
        continue;
      }
      // (at most DEFER_MAX_MS late: a run stuck for hours mustn't fire a stale occurrence)
      const sFrom = this.deferred.has(s.id) ? Math.min(from, Math.max(this.deferred.get(s.id), now - DEFER_MAX_MS)) : from;
      this.deferred.delete(s.id);
      if (s.trigger?.type === "sun" && !loc) {
        if (!this.warnedNoLocation) { this.warnedNoLocation = true; this.log?.warn("sun schedules need a location (Settings)"); }
        continue;
      }
      let occ;
      try { occ = occurrencesBetween(s, sFrom, now, loc); } catch (e) { this.log?.error(`schedule ${s.id}:`, e); continue; }
      const lastSlot = s.lastSlot ? Date.parse(s.lastSlot) : -Infinity;
      occ = occ.filter(t => t.getTime() > lastSlot);
      if (!occ.length) continue;
      const slot = occ[occ.length - 1];
      started.push(this.#run(s.id, slot));
    }
    if (this.deferred.size) {
      const ids = new Set(this.store.get().schedules.map(s => s.id));
      for (const id of this.deferred.keys()) if (!ids.has(id)) this.deferred.delete(id);
    }
    return Promise.all(started);
  }

  // Runs a schedule now (manual). Returns { ok, detail }.
  runNow(id) {
    if (this.running.has(id)) throw new HttpError(409, "this schedule is already running");
    if (!this.store.get().schedules.some(s => s.id === id)) throw new HttpError(404, "no such schedule");
    return this.#run(id, null);
  }

  #run(id, slot) {
    const p = (async () => {
      if (slot) {
        // Persist the slot first: a crash or restart mid-run never re-runs it.
        await this.store.update(d => { const s = d.schedules.find(x => x.id === id); if (s) s.lastSlot = slot.toISOString(); });
      }
      const s = this.store.get().schedules.find(x => x.id === id);
      if (!s) return { ok: false, detail: "schedule removed" };
      let result;
      try { result = await this.execute(s, { manual: !slot }); }
      catch (e) { result = { ok: false, detail: e.message || String(e) }; }
      const lastRun = { at: new Date(this.clock.now()).toISOString(), ok: !!result.ok, detail: String(result.detail || "").slice(0, 500) };
      await this.store.update(d => { const x = d.schedules.find(y => y.id === id); if (x) x.lastRun = lastRun; })
        .catch(e => this.log?.error("could not save schedule result:", e));
      this.onRun(s, lastRun, { manual: !slot });
      return result;
    })().finally(() => this.running.delete(id));
    this.running.set(id, p);
    return p;
  }

  upcoming(days = 7, limit = 500) {
    const now = this.clock.now();
    const loc = this.getLocation();
    const out = [];
    for (const s of this.store.get().schedules) {
      if (!s.enabled) continue;
      for (const t of occurrencesBetween(s, now, now + days * DAY, loc)) out.push({ scheduleId: s.id, at: t.toISOString() });
    }
    return out.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0).slice(0, limit);
  }
}
