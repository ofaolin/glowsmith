// Wires everything together. createApp() is used by index.js and the tests.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonFile, cleanTmp } from "./store.js";
import { createLogger } from "./logger.js";
import { HttpError, sendJson, sendJsonFor, sendError, readJson } from "./http-util.js";
import { Controllers, isId, normalizeHost } from "./controllers.js";
import { proxyHttp, ControllerLink } from "./proxy.js";
import { proxyWebSocket, rejectUpgrade } from "./ws-proxy.js";
import { HaClient, normalizeHaUrl, OUTLET_DOMAINS, entityList } from "./ha.js";
import { HaLive } from "./ha-live.js";
import { Devices, deviceKind } from "./devices.js";
import { Scheduler, validateSchedule } from "./scheduler.js";
import { EventLog } from "./eventlog.js";
import { SseHub } from "./sse.js";
import { Layouts, MAX_LAYOUT_BYTES } from "./layouts.js";
import { Views, MAX_VIEW_BYTES } from "./views.js";
import { Effects, MAX_EFFECT_BYTES } from "./effects.js";
import { createStatic } from "./static.js";
import { discover as mdnsDiscover } from "./mdns.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "../..");

function readVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).version || "dev"; } catch { return "dev"; }
}

// the WLED release the effect previews are compiled from (www/engine/version.json, written by engine/build.sh)
function readEngineVersion() {
  try { const v = JSON.parse(fs.readFileSync(path.join(REPO, "www/engine/version.json"), "utf8")); return v && typeof v.wled === "string" ? { wled: v.wled, commit: String(v.commit || "").slice(0, 7) } : null; } catch { return null; }
}

const JSON_LIMIT = 256 * 1024;
const bad = msg => { throw new HttpError(400, msg); };

// settings.colorSets: which catalog entries (www/js/colorsets/) the user wants.
// Ids are short slugs; unknown ids are kept (the catalog lives in the browser
// and may gain or rename entries), duplicates dropped, lists capped.
export const COLORSET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const COLORSET_MAX = 400;
const SETUP_STEP_RE = /^[a-z][a-z0-9-]{0,23}$/;
export function validateColorSets(v) {
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) bad("colorSets must be { holidays: [ids], teams: [ids] } or null");
  const list = k => {
    if (v[k] === undefined) return undefined;      // keep what is saved
    const a = v[k];
    if (!Array.isArray(a)) bad(`colorSets.${k} must be an array of ids`);
    if (a.length > COLORSET_MAX) bad(`colorSets.${k} has too many entries (max ${COLORSET_MAX})`);
    for (const x of a) if (typeof x !== "string" || !COLORSET_ID_RE.test(x)) bad(`colorSets.${k} entries must be short ids like "christmas" (got ${JSON.stringify(x).slice(0, 60)})`);
    return [...new Set(a)];
  };
  const out = {};
  for (const k of ["holidays", "teams"]) { const a = list(k); if (a) out[k] = a; }
  return out;
}

export function createApp(opts = {}) {
  const o = {
    dataDir: opts.dataDir || process.env.DATA_DIR || path.join(REPO, "data"),
    wwwDir: opts.wwwDir || path.join(REPO, "www"),
    env: opts.env || process.env,
    log: opts.log || createLogger(),
    clock: opts.clock || Date,
    linkOptions: opts.linkOptions || {},
    wsOptions: opts.wsOptions || {},
    pollMs: opts.pollMs ?? 10000,
    activePollMs: opts.activePollMs ?? 5000,
    haPollMs: opts.haPollMs ?? 30000,
    bootPollMs: opts.bootPollMs ?? 1000,
    tickMs: opts.tickMs ?? 15000,
    pingMs: opts.pingMs ?? 25000,
    discover: opts.discover || mdnsDiscover,
    haTimeoutMs: opts.haTimeoutMs ?? 8000,
    haLive: opts.haLive ?? true,           // the live HA connection (WebSocket + polling fallback)
    haLivePollMs: opts.haLivePollMs ?? 15000,
    haLiveOptions: opts.haLiveOptions || {},  // { pingMs, pongTimeoutMs, backoffMs, WebSocketImpl } (tests)
    autostart: opts.autostart ?? true,    // pollers + scheduler
    // set when this runs from the pre-rename image (ghcr.io/ofaolin/wled-studio): the app asks to switch
    oldImage: opts.oldImage ?? (process.env.GLOWSMITH_OLD_IMAGE || ""),
  };
  const { log } = o;
  const version = readVersion();
  const NEW_IMAGE = "ghcr.io/ofaolin/glowsmith:latest";
  const engineVersion = readEngineVersion();
  const started = Date.now();
  fs.mkdirSync(o.dataDir, { recursive: true });
  cleanTmp(o.dataDir);

  const file = n => path.join(o.dataDir, n);
  const controllersExisted = fs.existsSync(file("controllers.json"));
  const stores = {
    controllers: new JsonFile(file("controllers.json"), { controllers: [] }, { log }).load(),
    schedules: new JsonFile(file("schedules.json"), { schedules: [] }, { log }).load(),
    settings: new JsonFile(file("settings.json"), { location: null, ha: null }, { log }).load(),
    // shallow + compact: Layouts/Effects only replace, push or splice items, and
    // layouts.json can be tens of MB of photos (see JsonFile)
    layouts: new JsonFile(file("layouts.json"), { layouts: [] }, { log, shallow: true, compact: true }).load(),
    devices: new JsonFile(file("devices.json"), { devices: [] }, { log }).load(),
    views: new JsonFile(file("views.json"), { views: [] }, { log }).load(),
    effects: new JsonFile(file("effects.json"), { effects: [] }, { log, shallow: true }).load(),
  };
  for (const [k, s] of Object.entries(stores)) {
    const key = k === "settings" ? null : k;
    if (key && !Array.isArray(s.get()[key])) s.data[key] = [];
  }

  const sse = new SseHub({ pingMs: o.pingMs, hello: () => ({ version, time: new Date().toISOString() }) });
  const emit = (ev, data) => sse.send(ev, data);
  const events = new EventLog({ file: file("log.json"), emit, log });

  // ---------- Home Assistant ----------
  let haClient = null, haOk;
  let devices = null, controllers = null;
  const live = new HaLive({
    config: () => stores.settings.get().ha, log, timeoutMs: o.haTimeoutMs, pollMs: o.haLivePollMs, ...o.haLiveOptions,
    onChange: changed => {
      devices?.onEntities(changed);
      controllers?.applyLiveOutlets(changed, id => live.states.get(id)?.state ?? null);
    },
    onReachable: () => devices?.refresh(),
  });
  const rebuildHa = () => {
    const h = stores.settings.get().ha;
    haClient = h && h.url && h.token ? new HaClient({ url: h.url, token: h.token, timeoutMs: o.haTimeoutMs }) : null;
    haOk = undefined;
    live.reconfigure();
  };
  rebuildHa();

  controllers = new Controllers({
    store: stores.controllers, ha: () => haClient, emit, log, linkOptions: o.linkOptions,
    activity: e => events.add(e),
    pollMs: o.pollMs, activePollMs: o.activePollMs, haPollMs: o.haPollMs, bootPollMs: o.bootPollMs,
  });
  const layouts = new Layouts({ store: stores.layouts, emit });
  const effects = new Effects({ store: stores.effects, emit });
  const views = new Views({ store: stores.views, emit, layoutExists: id => stores.layouts.get().layouts.some(l => l.id === id) });
  devices = new Devices({ store: stores.devices, live, ha: () => haClient, emit, log, activity: e => events.add(e) });

  // ---------- schedules ----------
  // Runs a schedule's action on each target. Targets the action doesn't apply
  // to (a preset on a Govee light, a color on a smart plug) are skipped.
  async function execute(s) {
    const a = s.action;
    const ctlResults = (s.controllers || []).map(async id => {
      const c = controllers.get(id);
      if (!c) return { ok: false, msg: `${id}: controller removed` };
      if (a.type === "light") return { ok: true, msg: `${c.name}: skipped` };
      try {
        if (a.type === "power") await controllers.setPower(id, a.on);
        else if (a.type === "preset") await controllers.sendState(id, { on: true, ps: a.ps });
        else if (a.type === "brightness") await controllers.sendState(id, { on: true, bri: a.bri });
        else if (a.type === "state") await controllers.sendState(id, a.state);
        return { ok: true, msg: `${c.name}: ok` };
      } catch (e) { return { ok: false, msg: `${c.name}: ${e.message}` }; }
    });
    const devResults = (s.devices || []).map(async id => {
      const d = devices.get(id);
      if (!d) return { ok: false, msg: `${id}: device removed` };
      const light = deviceKind(d) === "light";
      let cmd = null;
      if (a.type === "power") cmd = { on: a.on };
      else if (a.type === "brightness" && light) cmd = a.bri > 0 ? { on: true, brightness: a.bri } : { on: false };
      else if (a.type === "light" && light) {
        cmd = { on: true };
        if (a.rgb) cmd.rgb = a.rgb;
        if (a.kelvin !== undefined) cmd.kelvin = a.kelvin;
        if (a.effect !== undefined) cmd.effect = a.effect;
        if (a.bri !== undefined) cmd.brightness = a.bri;
      }
      if (!cmd) return { ok: true, msg: `${d.name}: skipped` };
      try {
        await devices.command(id, cmd, { source: "schedule" });
        return { ok: true, msg: `${d.name}: ok` };
      } catch (e) {
        events.add({ kind: "device", deviceId: id, scheduleId: s.id, ok: false, msg: `"${s.name}": ${e.message}` });
        return { ok: false, msg: e.message.startsWith(d.name + ":") ? e.message : `${d.name}: ${e.message}` };
      }
    });
    const results = await Promise.all([...ctlResults, ...devResults]);
    if (!results.length) return { ok: false, detail: "nothing to do: its controllers and devices were removed" };
    return { ok: results.every(r => r.ok), detail: results.map(r => r.msg).join("; ") };
  }
  const scheduler = new Scheduler({
    store: stores.schedules, execute, log, clock: o.clock, tickMs: o.tickMs,
    getLocation: () => stores.settings.get().location,
    onRun: (s, lastRun, { manual }) => {
      events.add({ kind: "schedule", scheduleId: s.id, ok: lastRun.ok, msg: `${manual ? "Ran" : "Schedule"} "${s.name}": ${lastRun.detail}` });
      emit("schedules", { schedules: stores.schedules.get().schedules });
    },
  });

  // ---------- seeding from the environment ----------
  const seeding = (async () => {
    const env = o.env;
    if (env.WLED_HOST && !controllersExisted && !stores.controllers.get().controllers.length) {
      try { await controllers.create({ name: "WLED", host: env.WLED_HOST }); log.info(`added controller "WLED" at ${env.WLED_HOST} (WLED_HOST)`); }
      catch (e) { log.error(`WLED_HOST=${env.WLED_HOST} ignored: ${e.message}`); }
    }
    if (env.HA_URL && env.HA_TOKEN && !stores.settings.get().ha) {
      const url = normalizeHaUrl(env.HA_URL);
      if (!url) log.error(`HA_URL=${env.HA_URL} is not a valid http(s) URL`);
      else { await stores.settings.update(d => { d.ha = { url, token: env.HA_TOKEN }; }).catch(e => log.error(e.message)); rebuildHa(); log.info(`Home Assistant at ${url} (HA_URL)`); }
    }
  })();

  // ---------- discovery ----------
  let discovering = null;
  const discover = () => discovering ||= Promise.resolve(o.discover({ log })).catch(() => []).finally(() => { discovering = null; });

  // ---------- probe ----------
  async function probe(hostIn) {
    const host = normalizeHost(hostIn);
    if (!host) bad("host must be an address like 192.168.1.50 or wled.local:80");
    const existing = controllers.list().find(c => c.host === host);
    const link = existing ? controllers.link(existing.id) : new ControllerLink({ id: "probe", host }, { ...o.linkOptions, breakerMs: 0 });
    try {
      const i = await link.json("/json/info", undefined, { timeoutMs: 5000, waitMs: 10000 });
      if (!i || typeof i !== "object" || !i.ver || !i.leds) return { ok: false, error: "that address answered, but it doesn't look like WLED" };
      return { ok: true, info: { name: i.name, ver: i.ver, leds: { count: i.leds.count, maxseg: i.leds.maxseg }, ip: i.ip, mac: i.mac, arch: i.arch } };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // ---------- settings ----------
  const publicSettings = () => {
    const s = stores.settings.get();
    return {
      location: s.location ?? null,
      ha: s.ha ? { url: s.ha.url, tokenSet: !!s.ha.token, ...(haOk !== undefined ? { ok: haOk } : {}) } : null,
      colorSets: s.colorSets ?? null,
      onboarded: s.onboarded === true,
      setupStep: s.setupStep ?? null,
    };
  };
  async function putSettings(b) {
    if (!b || typeof b !== "object" || Array.isArray(b)) bad("body must be an object");
    let loc, ha;
    if (b.location !== undefined) {
      if (b.location === null) loc = null;
      else {
        const { lat, lon } = b.location || {};
        if (typeof lat !== "number" || typeof lon !== "number" || !(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) bad("location must be { lat: -90..90, lon: -180..180 } or null");
        loc = { lat, lon };
      }
    }
    if (b.ha !== undefined) {
      if (b.ha === null) ha = null;
      else {
        if (typeof b.ha !== "object") bad("ha must be { url, token? } or null");
        const url = normalizeHaUrl(b.ha.url);
        if (!url) bad("ha.url must be an http(s) URL like http://homeassistant.local:8123");
        if (b.ha.token !== undefined && (typeof b.ha.token !== "string" || b.ha.token.length > 4096)) bad("ha.token must be a string");
        const token = b.ha.token?.trim() || stores.settings.get().ha?.token;
        if (!token) bad("ha.token is required");
        ha = { url, token };
      }
    }
    let colorSets, onboarded, setupStep;
    if (b.colorSets !== undefined) colorSets = validateColorSets(b.colorSets);
    if (b.onboarded !== undefined) {
      if (typeof b.onboarded !== "boolean") bad("onboarded must be true or false");
      onboarded = b.onboarded;
    }
    if (b.setupStep !== undefined) {
      if (b.setupStep !== null && !(typeof b.setupStep === "string" && SETUP_STEP_RE.test(b.setupStep))) bad("setupStep must be a short step name or null");
      setupStep = b.setupStep;
    }
    await stores.settings.update(d => {
      if (loc !== undefined) d.location = loc;
      if (ha !== undefined) d.ha = ha;
      if (colorSets !== undefined) d.colorSets = colorSets && { holidays: [], teams: [], ...(d.colorSets || {}), ...colorSets };
      if (onboarded !== undefined) d.onboarded = onboarded;
      if (setupStep !== undefined) d.setupStep = setupStep;
    });
    if (ha !== undefined) { rebuildHa(); controllers.lastHaPoll = 0; }
    if (loc !== undefined) scheduler.warnedNoLocation = false;
    return publicSettings();
  }
  async function haTest(b = {}) {
    const saved = stores.settings.get().ha;
    const url = b.url !== undefined ? normalizeHaUrl(b.url) : saved?.url;
    const token = b.token || saved?.token;
    if (!url) return { ok: false, error: "Home Assistant URL is not set" };
    if (!token) return { ok: false, error: "Home Assistant token is not set" };
    const usingSaved = url === saved?.url && token === saved?.token;
    try {
      const r = await new HaClient({ url, token, timeoutMs: o.haTimeoutMs }).test();
      if (usingSaved) haOk = true;
      return { ok: true, version: r.version };
    } catch (e) {
      if (usingSaved) haOk = false;
      return { ok: false, error: e.message };
    }
  }

  // ---------- routing ----------
  const serveStatic = createStatic(o.wwwDir);

  async function api(req, res, url) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const m = req.method;
    const seg = p.split("/").slice(2);   // after "/api"
    const [a, b, c] = seg;
    const body = () => readJson(req, JSON_LIMIT);
    const ok = data => sendJson(res, 200, data);
    // GETs that change rarely: gzipped, ETag + 304 (see sendJsonFor)
    const okc = (data, o = {}) => sendJsonFor(req, res, 200, data, { etag: "auto", ...o });
    const notAllowed = () => { throw new HttpError(405, `${m} not allowed here`); };

    if ((a === "health" || a === "events") && seg.length === 1 && m !== "GET" && m !== "HEAD") return notAllowed();
    if (a === "health" && seg.length === 1) {
      const warnings = Object.values(stores).map(s => s.corrupt).filter(Boolean);
      return ok({ ok: true, version, ...(engineVersion ? { engine: engineVersion } : {}), node: process.versions.node, uptime: Math.round((Date.now() - started) / 1000), ...(warnings.length ? { warnings } : {}), ...(o.oldImage ? { oldImage: o.oldImage, image: NEW_IMAGE } : {}) });
    }
    if (a === "events" && seg.length === 1) return sse.handle(req, res);

    if (a === "controllers") {
      if (seg.length === 1) {
        if (m === "GET") return ok({ controllers: controllers.list() });
        if (m === "POST") { const ctl = await controllers.create(await body()); events.add({ kind: "controller", controllerId: ctl.id, msg: `Added ${ctl.name} (${ctl.host})` }); return sendJson(res, 201, ctl); }
        return notAllowed();
      }
      if (b === "reorder" && seg.length === 2) {
        if (m !== "POST") return notAllowed();
        const { ids } = await body();
        return ok({ controllers: await controllers.reorder(ids) });
      }
      if (!isId(b)) throw new HttpError(404, "no such controller");
      if (seg.length === 2) {
        if (m === "GET") return ok(controllers.must(b));
        if (m === "PATCH") return ok(await controllers.update(b, await body()));
        if (m === "DELETE") {
          const ctl = controllers.must(b);
          await controllers.remove(b);
          // drop it from schedules
          if (stores.schedules.get().schedules.some(s => s.controllers.includes(b))) {
            await stores.schedules.update(d => { for (const s of d.schedules) s.controllers = s.controllers.filter(x => x !== b); });
            emit("schedules", { schedules: stores.schedules.get().schedules });
          }
          events.add({ kind: "controller", controllerId: b, msg: `Removed ${ctl.name}` });
          return ok({ ok: true });
        }
        return notAllowed();
      }
      if (c === "lights" && seg.length === 3) {
        if (m !== "GET") return notAllowed();
        controllers.must(b);
        return okc(layouts.lights(b));
      }
      if (c === "status" && seg.length === 3 && m === "GET") {
        controllers.must(b);
        if (url.searchParams.get("refresh")) await controllers.poll(b);
        return ok(controllers.status(b));
      }
      if (c === "power" && seg.length === 3) {
        if (m !== "POST") return notAllowed();
        const { on } = await body();
        if (typeof on !== "boolean") bad("on must be true or false");
        const ctl = controllers.must(b);
        try {
          const st = await controllers.setPower(b, on);
          events.add({ kind: "power", controllerId: b, ok: true, msg: `${ctl.name} turned ${on ? "on" : "off"}` });
          return ok(st);
        } catch (e) {
          events.add({ kind: "power", controllerId: b, ok: false, msg: `${ctl.name}: turning ${on ? "on" : "off"} failed: ${e.message}` });
          throw e instanceof HttpError ? e : new HttpError(502, e.message);
        }
      }
      throw new HttpError(404, "not found");
    }
    if (a === "status" && seg.length === 1 && m === "GET") return ok(controllers.allStatus());
    if (a === "probe" && seg.length === 1) {
      if (m !== "POST") return notAllowed();
      return ok(await probe((await body()).host));
    }
    if (a === "discover" && seg.length === 1 && m === "GET") {
      const known = new Set(controllers.list().map(x => x.host));
      const found = await discover();
      return ok({ found: found.map(f => ({ ...f, added: known.has(f.host) })) });
    }

    if (a === "devices") {
      if (seg.length === 1) {
        if (m === "GET") return ok({ devices: devices.list() });
        if (m === "POST") { const d = await devices.create(await body()); events.add({ kind: "device", deviceId: d.id, msg: `Added ${d.name} (${d.entities.join(", ")})` }); return sendJson(res, 201, d); }
        return notAllowed();
      }
      if (b === "reorder" && seg.length === 2) {
        if (m !== "POST") return notAllowed();
        const { ids } = (await body()) || {};
        return ok({ devices: await devices.reorder(ids) });
      }
      if (b === "status" && seg.length === 2) {
        if (m !== "GET") return notAllowed();
        return ok(devices.allStatus());
      }
      if (!isId(b)) throw new HttpError(404, "no such device");
      if (seg.length === 2) {
        if (m === "GET") return ok(devices.must(b));
        if (m === "PATCH") return ok(await devices.update(b, await body()));
        if (m === "DELETE") {
          const d = devices.must(b);
          await devices.remove(b);
          if (stores.schedules.get().schedules.some(s => (s.devices || []).includes(b))) {
            await stores.schedules.update(dd => { for (const s of dd.schedules) if (Array.isArray(s.devices)) s.devices = s.devices.filter(x => x !== b); });
            emit("schedules", { schedules: stores.schedules.get().schedules });
          }
          events.add({ kind: "device", deviceId: b, msg: `Removed ${d.name}` });
          return ok({ ok: true });
        }
        return notAllowed();
      }
      if (c === "status" && seg.length === 3) {
        if (m !== "GET") return notAllowed();
        devices.must(b);
        return ok(devices.status(b));
      }
      if (c === "command" && seg.length === 3) {
        if (m !== "POST") return notAllowed();
        return ok(await devices.command(b, await body()));
      }
      throw new HttpError(404, "not found");
    }

    if (a === "schedules") {
      const all = () => stores.schedules.get().schedules;
      const ids = () => new Set(controllers.list().map(x => x.id));
      const kinds = () => new Map(devices.list().map(d => [d.id, deviceKind(d)]));
      const changed = () => emit("schedules", { schedules: all() });
      if (seg.length === 1) {
        if (m === "GET") return ok({ schedules: all() });
        if (m === "POST") {
          const v = validateSchedule(await body(), { controllerIds: ids(), deviceKinds: kinds() });
          const s = await stores.schedules.update(d => {
            if (d.schedules.length >= 500) bad("too many schedules (max 500)");
            const taken = new Set(d.schedules.map(x => x.id));
            let id; do id = "s_" + Math.random().toString(36).slice(2, 8); while (taken.has(id));
            const s = { id, ...v, lastRun: null };
            d.schedules.push(s);
            return s;
          });
          changed();
          return sendJson(res, 201, s);
        }
        return notAllowed();
      }
      if (b === "upcoming" && seg.length === 2 && m === "GET") {
        const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 7, 0.01), 366);
        return ok({ next: scheduler.upcoming(days) });
      }
      if (!isId(b)) throw new HttpError(404, "no such schedule");
      if (seg.length === 2) {
        if (m === "GET") { const s = all().find(x => x.id === b); if (!s) throw new HttpError(404, "no such schedule"); return ok(s); }
        if (m === "PATCH") {
          const input = await body();
          const cur = all().find(x => x.id === b);
          if (!cur) throw new HttpError(404, "no such schedule");
          const v = validateSchedule(input, { controllerIds: ids(), deviceKinds: kinds(), partialOf: cur });
          const s = await stores.schedules.update(d => {
            const i = d.schedules.findIndex(x => x.id === b);
            if (i < 0) throw new HttpError(404, "no such schedule");
            const old = d.schedules[i];
            d.schedules[i] = { id: b, ...v, lastRun: old.lastRun ?? null, ...(old.lastSlot ? { lastSlot: old.lastSlot } : {}) };
            return d.schedules[i];
          });
          changed();
          return ok(s);
        }
        if (m === "DELETE") {
          await stores.schedules.update(d => {
            const i = d.schedules.findIndex(x => x.id === b);
            if (i < 0) throw new HttpError(404, "no such schedule");
            d.schedules.splice(i, 1);
          });
          changed();
          return ok({ ok: true });
        }
        return notAllowed();
      }
      if (c === "run" && seg.length === 3) {
        if (m !== "POST") return notAllowed();
        const r = await scheduler.runNow(b);
        return ok({ ok: r.ok, detail: r.detail, schedule: all().find(x => x.id === b) || null });
      }
      throw new HttpError(404, "not found");
    }

    if (a === "log" && seg.length === 1 && m === "GET") {
      const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit"), 10) || 100, 1), 500);
      return ok({ entries: events.list(limit) });
    }

    if (a === "settings" && seg.length === 1) {
      if (m === "GET") return ok(publicSettings());
      if (m === "PUT") return ok(await putSettings(await body()));
      return notAllowed();
    }
    if (a === "ha") {
      if (b === "test" && seg.length === 2 && m === "POST") return ok(await haTest(await body()));
      if (b === "entities" && seg.length === 2 && m === "GET") {
        if (!haClient) throw new HttpError(409, "Home Assistant isn't set up");
        const want = (url.searchParams.get("domain") || OUTLET_DOMAINS.join(",")).split(",").map(s => s.trim()).filter(Boolean);
        if (!want.every(d => /^[a-z_]+$/.test(d))) bad("domain must be a list like switch,light");
        // the live cache when connected (instant); otherwise ask HA
        const registry = await live.registry().catch(() => null);
        if (live.live && live.states.size) return ok({ entities: entityList(live.allStates(), want, registry) });
        try { return ok({ entities: await haClient.entities(want, { registry }) }); }
        catch (e) { throw new HttpError(502, e.message); }
      }
      if (b === "status" && seg.length === 2 && m === "GET") return ok(live.status());
      throw new HttpError(404, "not found");
    }

    if (a === "layouts") {
      if (seg.length === 1) {
        if (m === "GET") return okc({ layouts: layouts.list({ detail: !!url.searchParams.get("detail") }) });
        if (m === "POST") return sendJson(res, 201, await layouts.create(await readJson(req, MAX_LAYOUT_BYTES)));
        return notAllowed();
      }
      if (seg.length === 2) {
        if (m === "GET") {
          // ?bg=0: geometry only (background: null) for views that never draw the photo (the studio)
          const l = layouts.get(b), noBg = url.searchParams.get("bg") === "0";
          const v = `${l.updatedAt}${noBg ? "-nobg" : ""}`;
          return sendJsonFor(req, res, 200, noBg && l.background ? { ...l, background: null } : l,
            { etag: `W/"${v}"`, cacheKey: `layout:${b}:${v}` });
        }
        if (m === "PUT") {
          const im = String(req.headers["if-match"] || "").trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
          const l = await layouts.put(b, await readJson(req, MAX_LAYOUT_BYTES), { ifMatch: im && im !== "*" ? im : null });
          // gzipped (a layout with its photo is MBs) and cached for the GETs that follow
          return sendJsonFor(req, res, 200, l, { cacheKey: `layout:${b}:${l.updatedAt}` });
        }
        if (m === "DELETE") {
          await layouts.remove(b);
          await views.removeLayout(b).catch(e => log.warn(`views: could not remove layout ${b}: ${e.message}`));
          return ok({ ok: true });
        }
        return notAllowed();
      }
    }

    if (a === "effects") {
      if (seg.length === 1) {
        if (m === "GET") return okc({ effects: effects.list() });
        if (m === "POST") return sendJson(res, 201, await effects.create(await readJson(req, MAX_EFFECT_BYTES)));
        return notAllowed();
      }
      if (seg.length === 2) {
        if (m === "GET") return okc(effects.get(b));
        if (m === "PUT") {
          const im = String(req.headers["if-match"] || "").trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
          return ok(await effects.put(b, await readJson(req, MAX_EFFECT_BYTES), { ifMatch: im && im !== "*" ? im : null }));
        }
        if (m === "DELETE") { await effects.remove(b); return ok({ ok: true }); }
        return notAllowed();
      }
    }

    if (a === "views") {
      if (seg.length === 1) {
        if (m === "GET") return okc({ views: views.list() });
        return notAllowed();
      }
      if (seg.length === 2) {
        if (m === "GET") return okc(views.get(b));
        if (m === "PUT") {
          const im = String(req.headers["if-match"] || "").trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
          const inm = String(req.headers["if-none-match"] || "").trim() === "*";
          return ok(await views.put(b, await readJson(req, MAX_VIEW_BYTES), { ifMatch: im && im !== "*" ? im : null, ifNoneMatch: inm }));
        }
        if (m === "DELETE") { await views.remove(b); return ok({ ok: true }); }
        return notAllowed();
      }
    }
    throw new HttpError(404, "not found");
  }

  const PROXY_RE = /^\/c\/([A-Za-z0-9_-]{1,40})(\/.*)?$/;

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, "http://x"); } catch { return sendJson(res, 400, { error: "bad URL" }); }
    const pathname = url.pathname;
    try {
      if (pathname === "/api" || pathname.startsWith("/api/")) {
        await api(req, res, url);
        return;
      }
      const pm = PROXY_RE.exec(pathname);
      if (pm) {
        const [, id, rest] = pm;
        const link = controllers.link(id);
        if (!link) throw new HttpError(404, "no such controller");
        if (rest === undefined) { res.writeHead(302, { Location: `/c/${id}/` + url.search }); return res.end(); }
        if (controllers.outletOff(id)) throw new HttpError(503, "powered off", { power: "off" });
        // keep the original (still encoded) path + query
        const sub = req.url.slice(req.url.indexOf("/", 3 + id.length));
        await proxyHttp(req, res, link, sub, { log });
        return;
      }
      if (pathname === "/studio" || pathname.startsWith("/studio/")) {
        res.writeHead(301, { Location: "/" + url.search });
        return res.end();
      }
      if (await serveStatic(req, res, pathname)) return;
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
    } catch (e) {
      // don't leave an unread body on a keep-alive connection
      // (an oversized body that is being drained may keep the connection)
      if (!req.complete && (e?.status !== 413 || req.closeAfterResponse)) res.setHeader?.("Connection", "close");
      sendError(res, e, log);
    }
  }

  const server = http.createServer({ requestTimeout: 300000, headersTimeout: 30000, keepAliveTimeout: 5000 }, (req, res) => {
    handle(req, res).catch(e => { log.error("unhandled:", e); try { sendError(res, e, log); } catch {} });
  });
  server.on("clientError", (err, socket) => {
    if (socket.writable && !socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  });
  const upgradeSockets = new Set();
  server.on("upgrade", (req, socket, head) => {
    upgradeSockets.add(socket);
    socket.on("close", () => upgradeSockets.delete(socket));
    socket.on("error", () => {});
    try {
      const u = new URL(req.url, "http://x");
      const pm = PROXY_RE.exec(u.pathname);
      if (!pm || pm[2] !== "/ws") return rejectUpgrade(socket, 404, "not found");
      const link = controllers.link(pm[1]);
      if (!link) return rejectUpgrade(socket, 404, "no such controller");
      if (controllers.outletOff(pm[1])) return rejectUpgrade(socket, 503, "powered off", { power: "off" });
      proxyWebSocket(req, socket, head, link, "/ws" + u.search, o.wsOptions, log);
    } catch (e) {
      log.error("upgrade failed:", e);
      socket.destroy();
    }
  });

  let closing = null;
  const app = {
    server, stores, controllers, devices, live, scheduler, sse, events, layouts, views, effects, version, seeding, options: o,
    get ha() { return haClient; },
    async listen(port = 8080, host) {
      await seeding;
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => { server.off("error", reject); resolve(); }); });
      if (o.autostart) { controllers.start(); scheduler.start(); }
      if (o.haLive) live.start();
      return server.address().port;
    },
    // Graceful shutdown: stop timers, refuse new work, let short requests
    // finish (up to graceMs), close everything, flush storage.
    close(graceMs = 5000) {
      return closing ||= (async () => {
        scheduler.stop();
        controllers.stop();
        live.stop();
        sse.close();
        for (const s of upgradeSockets) s.destroy();
        await new Promise(resolve => {
          if (!server.listening) return resolve();
          const t = setTimeout(() => { server.closeAllConnections?.(); }, graceMs);
          server.close(() => { clearTimeout(t); resolve(); });
          server.closeIdleConnections?.();
        });
        await Promise.race([scheduler.idle(), new Promise(r => setTimeout(r, graceMs).unref())]);
        await events.flush();
        await Promise.all(Object.values(stores).map(s => s.flush()));
      })();
    },
  };
  return app;
}
