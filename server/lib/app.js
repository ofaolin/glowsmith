// Wires everything together. createApp() is used by index.js and the tests.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { JsonFile, cleanTmp } from "./store.js";
import { createLogger } from "./logger.js";
import { HttpError, sendJson, sendJsonFor, sendError, readJson, sendFileRange } from "./http-util.js";
import { Controllers, isId, normalizeHost } from "./controllers.js";
import { proxyHttp, ControllerLink } from "./proxy.js";
import { proxyWebSocket, rejectUpgrade } from "./ws-proxy.js";
import { HaClient, normalizeHaUrl, OUTLET_DOMAINS, entityList } from "./ha.js";
import { HaLive } from "./ha-live.js";
import { Devices, deviceKind } from "./devices.js";
import { Scheduler, validateSchedule, occurrencesBetween } from "./scheduler.js";
import { EventLog } from "./eventlog.js";
import { SseHub } from "./sse.js";
import { Layouts, MAX_LAYOUT_BYTES } from "./layouts.js";
import { Views, MAX_VIEW_BYTES } from "./views.js";
import { Effects, MAX_EFFECT_BYTES } from "./effects.js";
import { Shows, autoOutputs, showSummary } from "./shows.js";
import { Player, MAX_DELAY_MS, SYNC_LEAD_MS } from "./player.js";
import { AudioOut, audioCommand, findPlayers, validDevice, soundDeviceProblem, clickTrack, AUDIO_PLAYERS } from "./audio-out.js";
import { MusicCatalog, creditOf } from "./music.js";
import { StemAssets } from "./stems.js";
import { housePositions } from "../../www/js/house-map.js";
import { StemJobs } from "./stems-jobs.js";
import { DdpSender } from "./ddp.js";
import { createEngine } from "../../www/engine/wled-engine.js";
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
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
// settings.shows (see docs/ARCHITECTURE.md "Shows")
// delays: { controllerId: 0..500 ms } how late each controller shows its frames (the player sends them that much early)
export const SHOW_DEFAULTS = Object.freeze({ sound: "browser", player: "auto", device: null, latencyMs: 0, delays: {}, power: [], powerOffSec: 60, station: null });
const DELAY_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** the next time it is HH:MM (local), as epoch ms */
export function nextLocalTime(hhmm, now = Date.now()) {
  const [h, mi] = hhmm.split(":").map(Number);
  const d = new Date(now);
  let t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, mi, 0, 0).getTime();
  if (t <= now) t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, h, mi, 0, 0).getTime();
  return t;
}

function validateShowSettings(v, { deviceIds, current }) {
  if (!v || typeof v !== "object" || Array.isArray(v)) bad("shows must be an object");
  const out = { ...current, power: [...current.power] };
  if (v.sound !== undefined) { if (v.sound !== "browser" && v.sound !== "server") bad('shows.sound must be "browser" or "server"'); out.sound = v.sound; }
  if (v.player !== undefined) { if (v.player !== "auto" && !AUDIO_PLAYERS.includes(v.player)) bad(`shows.player must be "auto", ${AUDIO_PLAYERS.map(x => `"${x}"`).join(" or ")}`); out.player = v.player; }
  if (v.device !== undefined) { const d = v.device === "" ? null : v.device; if (!validDevice(d)) bad("shows.device must be an ALSA device name like hw:1,0, or null"); out.device = d; }
  if (v.latencyMs !== undefined) { if (!Number.isInteger(v.latencyMs) || v.latencyMs < -5000 || v.latencyMs > 5000) bad("shows.latencyMs must be a whole number -5000 to 5000"); out.latencyMs = v.latencyMs; }
  if (v.delays !== undefined) {   // the whole map; 0 = no delay (left out)
    if (!v.delays || typeof v.delays !== "object" || Array.isArray(v.delays)) bad("shows.delays must be { controllerId: ms }");
    const e = Object.entries(v.delays);
    if (e.length > 200) bad("shows.delays: too many controllers (max 200)");
    out.delays = {};
    for (const [id, ms] of e) {
      if (!DELAY_ID_RE.test(id)) bad(`shows.delays: bad controller id ${id.slice(0, 40)}`);
      if (!Number.isInteger(ms) || ms < 0 || ms > MAX_DELAY_MS) bad(`shows.delays.${id} must be a whole number 0-${MAX_DELAY_MS} (ms)`);
      if (ms) out.delays[id] = ms;
    }
  }
  if (v.power !== undefined) {
    if (!Array.isArray(v.power) || v.power.length > 16) bad("shows.power must list up to 16 device ids");
    for (const id of v.power) if (typeof id !== "string" || !deviceIds.has(id)) bad(`shows.power: no such device ${String(id).slice(0, 40)}`);
    out.power = [...new Set(v.power)];
  }
  if (v.powerOffSec !== undefined) { if (!Number.isInteger(v.powerOffSec) || v.powerOffSec < 0 || v.powerOffSec > 3600) bad("shows.powerOffSec must be 0-3600"); out.powerOffSec = v.powerOffSec; }
  if (v.station !== undefined) {
    if (v.station !== null && typeof v.station !== "string") bad("shows.station must be text or null");
    const st = v.station?.trim().slice(0, 40) || null;
    out.station = st;
  }
  return out;
}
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

// ---------- other web pages (CSRF) and DNS rebinding ----------
// There's no login (a home network), so the server itself refuses what a browser would only send for a page
// that isn't ours: a change (POST, PUT…) from another site, and any request under a name that isn't this
// network's (a rebinding attacker's own domain, made to point here). ALLOWED_HOSTS adds names (README).
const LAN_SUFFIXES = [".local", ".lan", ".home", ".home.arpa", ".internal", ".ts.net", ".localhost"];
/** "Host" → the name or address alone (lowercase, no port, no brackets, no final dot), or null */
export function hostName(h) {
  h = String(h || "").trim().toLowerCase();
  if (h.startsWith("[")) { const e = h.indexOf("]"); return e > 0 && net.isIPv6(h.slice(1, e)) ? h.slice(1, e) : null; }
  if (net.isIPv6(h)) return h;
  const name = h.replace(/:\d{1,5}$/, "").replace(/\.$/, "");
  return /^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/.test(name) ? name : null;
}
/** ALLOWED_HOSTS ("lights.example.com, .example.org"): names this server may also be reached by; ".x" = x and below */
export const parseAllowedHosts = v => String(v || "").split(",").map(x => x.trim().toLowerCase().replace(/^\*\./, ".").replace(/:\d+$/, "")).filter(Boolean);
/** whether a request's Host is a name of this network: an address, localhost, a one-word name, a home suffix, or ALLOWED_HOSTS */
export function hostAllowed(host, allowed = []) {
  if (host === undefined || host === "") return true;          // not a browser (they always send it)
  const h = hostName(host);
  if (!h) return false;
  if (net.isIP(h) || h === "localhost" || !h.includes(".") || LAN_SUFFIXES.some(x => h.endsWith(x))) return true;
  return allowed.some(a => a.startsWith(".") ? h === a.slice(1) || h.endsWith(a) : h === a);
}
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** why a request looks like another site's page acting through the visitor's browser (null: it doesn't) */
export function crossSiteProblem(req, pathname = "/") {
  const site = req.headers["sec-fetch-site"];
  if (!SAFE_METHODS.has(req.method)) {
    if (site === "cross-site") return "another website can't change things here";
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let oh = null;
      try { oh = new URL(origin).host.toLowerCase(); } catch {}
      // a proxy in front may pass the name the browser used in X-Forwarded-Host (a page can't set it without asking first)
      const hosts = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean).map(h => String(h).split(",")[0].trim().toLowerCase());
      if (!oh || !hosts.includes(oh)) return "another website can't change things here";
    }
  } else if (site === "cross-site" && pathname.startsWith("/c/") && req.headers["sec-fetch-mode"] !== "navigate") {
    return "another website can't reach the controllers through here";   // WLED changes things with GETs too
  }
  return null;
}
// the content types a page on another site may send without asking first (CORS "simple" requests)
const SIMPLE_TYPES = new Set(["", "text/plain", "multipart/form-data", "application/x-www-form-urlencoded"]);
const mimeOf = req => String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
const hasBody = req => Number(req.headers["content-length"]) > 0 || req.headers["transfer-encoding"] !== undefined;
/** a JSON body: only with Content-Type application/json (another site's page can't send that without asking) */
function readJsonBody(req, limit) {
  if (hasBody(req) && !/^application\/([a-z0-9.-]+\+)?json$/.test(mimeOf(req))) throw new HttpError(415, "send the body as JSON (Content-Type: application/json)");
  return readJson(req, limit);
}
/** a path segment, decoded; malformed percent-encoding → 404 */
const decodeSeg = s => { try { return decodeURIComponent(s); } catch { throw new HttpError(404, "not found"); } };
/** exactly `n` bytes of a request body (its Content-Length), read straight into one buffer of its own:
 *  no list of chunks joined at the end (twice the memory), and a worker thread can take it over as it is */
export function readExactly(req, n) {
  return new Promise((resolve, reject) => {
    const buf = Buffer.allocUnsafeSlow(n);
    let at = 0, done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      req.off("data", onData); req.off("end", onEnd); req.off("error", onErr); req.off("aborted", onAbort);
      err ? reject(err) : resolve(val);
    };
    const onData = c => {
      if (at + c.length > n) { req.closeAfterResponse = true; return finish(new HttpError(400, "more data than its Content-Length")); }
      c.copy(buf, at); at += c.length;
    };
    const onEnd = () => at === n ? finish(null, new Uint8Array(buf.buffer, buf.byteOffset, n)) : finish(new HttpError(400, "request aborted"));
    const onErr = e => finish(new HttpError(400, "request body error: " + e.message));
    const onAbort = () => finish(new HttpError(400, "request aborted"));
    req.on("data", onData); req.on("end", onEnd); req.on("error", onErr); req.on("aborted", onAbort);
  });
}
/** the listen port's visitor: the address a tunnel or proxy on this computer / network says, else the socket's.
 *  proxy: "cloudflare" (LISTEN_PROXY) trusts cf-connecting-ip; anything else only the last x-forwarded-for entry
 *  (a visitor can send a cf-connecting-ip of their own through any other proxy; the last hop's entry they can't) */
export function clientOf(req, proxy = null) {
  const peer = String(req.socket?.remoteAddress || "");
  const p = peer.replace(/^::ffff:/, "");
  const local = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(p) || p === "::1" || /^f[cd]/i.test(p) || /^fe80/i.test(p);
  if (local) {
    const cf = proxy === "cloudflare" ? String(req.headers["cf-connecting-ip"] || "").trim() : "";
    if (cf) return cf.slice(0, 64);
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").map(x => x.trim()).filter(Boolean);
    if (xff.length) return xff.at(-1).slice(0, 64);   // the last: what the proxy in front of us added
  }
  return peer;
}
/** PUT's If-Match: the version the edit is based on, from `"<v>"` or `W/"<v>"` (as GET's ETag says it); null = none, or `*` */
function ifMatch(req) {
  const im = String(req.headers["if-match"] || "").trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
  return im && im !== "*" ? im : null;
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
    // the program that plays a show's song from the server ("prog args {file} {start}"); only from the environment
    audioCommand: opts.audioCommand ?? (process.env.GLOWSMITH_AUDIO_CMD || null),
    // the listen page alone on its own port (for a tunnel or proxy to publish; nothing else is served there)
    listenPort: opts.listenPort ?? (Number((opts.env || process.env).LISTEN_PORT) || null),
    listenIdleMs: opts.listenIdleMs ?? null,    // tests: the listen port's idle timeout (default 30 s)
    // what is in front of the listen port: "cloudflare" trusts its cf-connecting-ip for the per-visitor cap (see clientOf)
    listenProxy: opts.listenProxy ?? (String((opts.env || process.env).LISTEN_PROXY || "").trim().toLowerCase() || null),
    listenMaxConnections: opts.listenMaxConnections ?? (Number((opts.env || process.env).LISTEN_MAX_CONNECTIONS) || 256),
    audioPlayers: opts.audioPlayers || null,   // tests: { ffplay: path, ... } instead of looking on PATH
    soundDevice: opts.soundDevice || null,     // tests: () => null | "why there's no sound card" (default: lib/audio-out.js soundDeviceProblem)
    musicFetch: opts.musicFetch || null,       // tests: a fake fetch for the music catalog (lib/music.js)
    musicApi: opts.musicApi || undefined,         // tests: the sources' base URLs
    musicCommonsApi: opts.musicCommonsApi || undefined,
    musicArchive: opts.musicArchive || undefined,
    stemsFetch: opts.stemsFetch || null,           // tests: the instrument separator's files (lib/stems.js)
    stemsAssets: opts.stemsAssets || undefined,
    stemsRunner: opts.stemsRunner || undefined,      // tests: separating on this server without the model (lib/stems-jobs.js)
    stemsTotalMem: opts.stemsTotalMem || undefined,
    stemsFreeMem: opts.stemsFreeMem || undefined,    // tests: () => bytes free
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
    // shallow + compact too: Shows replaces a show it changes (never edits one in place), and shows.json holds
    // every timeline (MBs): a deep copy and an indented write per save held the show's frames up ~50 ms
    shows: new JsonFile(file("shows.json"), { shows: [] }, { log, shallow: true, compact: true }).load(),
  };
  for (const [k, s] of Object.entries(stores)) {
    const key = k === "settings" ? null : k;
    if (key && !Array.isArray(s.get()[key])) s.data[key] = [];
  }

  const sse = new SseHub({ pingMs: o.pingMs, hello: () => ({ version, time: new Date().toISOString() }) });
  let onEmit = null;   // set below: what the server itself does on its own events
  const emit = (ev, data) => { onEmit?.(ev, data); sse.send(ev, data); };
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
  const shows = new Shows({ store: stores.shows, dir: file("shows"), emit });
  const ddp = new DdpSender({ log });
  devices = new Devices({ store: stores.devices, live, ha: () => haClient, emit, log, activity: e => events.add(e) });

  // ---------- shows: sound from the server, power for the show (FM transmitter, amp) ----------
  const showSettings = () => ({ ...SHOW_DEFAULTS, ...(stores.settings.get().shows || {}) });
  let players = null;   // found on PATH (cached; GET /api/player/sound looks again)
  const soundPlayers = (fresh = false) => (o.audioPlayers || (players && !fresh ? players : (players = findPlayers())));
  const audioOut = new AudioOut({ log });
  const stems = new StemAssets({ dir: file("stems-cache"), log, ...(o.stemsFetch ? { fetch: o.stemsFetch } : {}), ...(o.stemsAssets ? { assets: o.stemsAssets } : {}) });
  const stemJobs = new StemJobs({ assets: stems, log, busy: () => !!player?.cur, ...(o.stemsRunner ? { runner: o.stemsRunner } : {}), ...(o.stemsTotalMem ? { totalMem: o.stemsTotalMem } : {}),
    ...(o.stemsFreeMem ? { freeMem: o.stemsFreeMem } : {}) });
  let stemUpload = false;   // a song coming in for separation (one at a time: each is up to ~320 MB in memory)
  const plexCfg = () => { const p = stores.settings.get().music?.plex; return p?.url && p.token ? p : null; };
  const music = new MusicCatalog({ log, api: o.musicApi, commonsApi: o.musicCommonsApi, archive: o.musicArchive, plex: plexCfg, ...(o.musicFetch ? { fetch: o.musicFetch } : {}) });
  // a set GLOWSMITH_AUDIO_CMD or a chosen device knows better; tests with fake players have no sound card to look for
  const noSoundCard = () => o.audioCommand || showSettings().device ? null : o.soundDevice ? o.soundDevice() : o.audioPlayers ? null : soundDeviceProblem();
  // the listen page: when the next scheduled show starts (the next 2 weeks) → { at, name, count } | null.
  // Every visitor's phone asks every few seconds: worked out from the show schedules alone (sunsets take
  // some maths), kept a minute, and again when schedules, shows or the location change
  let nextShowCache = null;   // { until, value, key }
  const nextScheduledShow = () => {
    const now = Date.now();
    const c = nextShowCache;
    if (c && now < c.until && (!c.value || Date.parse(c.value.at) > now)) return c.value;
    const loc = stores.settings.get().location;
    const have = new Set(shows.list().map(x => x.id));
    let best = null;
    for (const sc of stores.schedules.get().schedules) {
      if (!sc.enabled || sc.action?.type !== "show") continue;
      const ids = sc.action.shows.filter(id => have.has(id));
      if (!ids.length) continue;
      const t = occurrencesBetween(sc, now, now + 14 * 86400000, loc).find(x => x.getTime() > now);
      if (t && (!best || t < best.t)) best = { t, ids };
    }
    const value = best ? { at: best.t.toISOString(), name: shows.get(best.ids[0]).name, count: best.ids.length } : null;
    nextShowCache = { until: now + 60000, value };
    return value;
  };
  onEmit = (ev, data) => {
    if (ev === "schedules" || ev === "shows") nextShowCache = null;
    // the click track goes once the sync check that plays it has started and then ended (or given way to a show)
    if (ev === "player" && clickFile) {
      const sync = data?.mode === "sync" && data.state !== "idle";
      if (sync) clickLive = true; else if (clickLive) dropClicks();
    }
  };
  const songCommand = (song, startMs) => {
    const cfg = showSettings();
    if (cfg.sound !== "server") return null;
    const why = noSoundCard();
    if (why) throw new Error(why);
    return audioCommand({ ...song, startMs }, cfg, soundPlayers(), o.audioCommand);
  };
  let powerOffTimer = null;
  const showPower = async on => {
    const ids = showSettings().power.filter(id => devices.get(id));
    await Promise.all(ids.map(id => devices.command(id, { on }, { source: "schedule" })
      .catch(e => events.add({ kind: "device", deviceId: id, ok: false, msg: `Show power: ${e.message}` }))));
  };
  const player = new Player({
    shows, controllers, sender: ddp, log, emit, activity: e => events.add(e), createEngine: opts => createEngine(opts),
    audio: { out: audioOut, command: songCommand, latencyMs: () => showSettings().latencyMs },
    delays: () => showSettings().delays,
    // where the show's LEDs are in the house (your layouts, as in the dashboard's view): effects that cross it
    positions: outputs => housePositions({ layouts: stores.layouts.get().layouts, items: views.list().find(v => v.id === "main")?.items || null, outputs }),
    onBusy: () => { clearTimeout(powerOffTimer); powerOffTimer = null; return showPower(true); },
    onIdle: () => {
      const cfg = showSettings();
      if (!cfg.power.length) return;
      clearTimeout(powerOffTimer);
      powerOffTimer = setTimeout(() => { powerOffTimer = null; if (player.status().state === "idle" && !player.list) showPower(false); }, cfg.powerOffSec * 1000);
      powerOffTimer.unref?.();
    },
  });

  // ---------- schedules ----------
  // Runs a schedule's action on each target. Targets the action doesn't apply
  // to (a preset on a Govee light, a color on a smart plug) are skipped.
  async function execute(s) {
    const a = s.action;
    if (a.type === "show" && !a.shows.length) return { ok: false, detail: "its shows were deleted: choose a show for it" };
    if (a.type === "show") {
      const untilAt = a.until ? nextLocalTime(a.until) : null;
      const st = await player.playList(a.shows, { loop: a.loop, untilAt, label: s.name });
      const skipped = a.shows.length - (st.list?.count ?? a.shows.length);
      return { ok: true, detail: `Playing "${st.name || "?"}"${st.list?.count > 1 ? ` (1 of ${st.list.count})` : ""}${a.loop ? " on repeat" : ""}${a.until ? ` until ${a.until}` : ""}${skipped > 0 ? `; ${skipped} skipped` : ""}` };
    }
    if (a.type === "show-stop") {
      const was = player.status();
      await player.stop(`stopped by "${s.name}"`);
      return { ok: true, detail: was.state === "idle" && !was.list ? "Nothing was playing" : `Stopped "${was.name || was.list?.next?.name || "the show"}"` };
    }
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
  const plexUrl = v => {
    try { const u = new URL(String(v || "").trim()); return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.origin + u.pathname.replace(/\/+$/, "") : null; }
    catch { return null; }
  };
  const publicSettings = () => {
    const s = stores.settings.get();
    return {
      location: s.location ?? null,
      ha: s.ha ? { url: s.ha.url, tokenSet: !!s.ha.token, ...(haOk !== undefined ? { ok: haOk } : {}) } : null,
      colorSets: s.colorSets ?? null,
      onboarded: s.onboarded === true,
      setupStep: s.setupStep ?? null,
      shows: showSettings(),
      music: { plex: s.music?.plex ? { url: s.music.plex.url, tokenSet: !!s.music.plex.token } : null },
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
        // the saved token only goes on to the same Home Assistant (a new address needs its token again)
        const saved = stores.settings.get().ha;
        const token = b.ha.token?.trim() || (saved?.url === url ? saved.token : null);
        if (!token) bad(saved?.token ? "ha.token is required for a new Home Assistant address" : "ha.token is required");
        ha = { url, token };
      }
    }
    // music: { plex: null | { url, token? } } (your Plex server; the token stays on the server)
    let plex;
    if (b.music !== undefined) {
      if (!b.music || typeof b.music !== "object" || Array.isArray(b.music)) bad("music must be an object");
      if (b.music.plex !== undefined) {
        if (b.music.plex === null) plex = null;
        else {
          const x = b.music.plex;
          if (!x || typeof x !== "object") bad("music.plex must be { url, token? } or null");
          const url = plexUrl(x.url);
          if (!url) bad("music.plex.url must be an http(s) URL like http://192.168.1.20:32400");
          if (x.token !== undefined && (typeof x.token !== "string" || x.token.length > 512)) bad("music.plex.token must be text");
          const saved = stores.settings.get().music?.plex;
          const token = x.token?.trim() || (saved?.url === url ? saved.token : null);   // the saved token: the same server only
          if (!token) bad(saved?.token ? "music.plex.token is required for a new Plex address" : "music.plex.token is required");
          plex = { url, token };
        }
      }
    }
    let colorSets, onboarded, setupStep, showsCfg;
    if (b.shows !== undefined) showsCfg = validateShowSettings(b.shows, { deviceIds: new Set(devices.list().map(d => d.id)), current: showSettings() });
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
      if (showsCfg !== undefined) d.shows = showsCfg;
      if (plex !== undefined) d.music = { ...(d.music || {}), plex };
    });
    if (plex !== undefined) music.cache.clear();
    if (ha !== undefined) { rebuildHa(); controllers.lastHaPoll = 0; }
    if (loc !== undefined) { scheduler.warnedNoLocation = false; nextShowCache = null; }
    return publicSettings();
  }
  async function haTest(b = {}) {
    const saved = stores.settings.get().ha;
    const url = b.url !== undefined ? normalizeHaUrl(b.url) : saved?.url;
    // the saved token is only sent to the saved address (not to one a request names)
    const token = (typeof b.token === "string" && b.token.trim()) || (url && url === saved?.url ? saved.token : null);
    if (!url) return { ok: false, error: "Home Assistant URL is not set" };
    if (!token) return { ok: false, error: saved?.token ? "enter the token to test another Home Assistant address" : "Home Assistant token is not set" };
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

  // ---------- the sync check's click track: one file at a time, in a folder of this process's own
  // (made fresh, readable by this user only: no one else can plant a link where it's written), removed
  // when the check ends, when the next one starts, and when the server stops
  let clickDir = null, clickFile = null, clickSeq = 0, clickLive = false;
  function dropClicks() {
    clickLive = false;
    if (!clickFile) return;
    try { fs.rmSync(clickFile, { force: true }); } catch {}   // a player still reading it keeps it until it's done
    clickFile = null;
  }
  function writeClicks(buf) {
    dropClicks();
    clickDir ||= fs.mkdtempSync(path.join(os.tmpdir(), "glowsmith-clicks-"));
    const f = path.join(clickDir, `clicks-${++clickSeq}.mp3`);
    fs.writeFileSync(f, buf, { flag: "wx", mode: 0o600 });
    clickFile = f;
    return f;
  }

  // ---------- routing ----------
  const serveStatic = createStatic(o.wwwDir);

  async function api(req, res, url) {
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const m = req.method;
    const seg = p.split("/").slice(2);   // after "/api"
    const [a, b, c] = seg;
    const body = () => readJsonBody(req, JSON_LIMIT);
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
          await shows.removeController(b);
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
          if (showSettings().power.includes(b)) await stores.settings.update(d => { d.shows = { ...showSettings(), power: showSettings().power.filter(x => x !== b) }; });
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
      const showIds = () => new Set(shows.list().map(x => x.id));
      const changed = () => emit("schedules", { schedules: all() });
      if (seg.length === 1) {
        if (m === "GET") return ok({ schedules: all() });
        if (m === "POST") {
          const v = validateSchedule(await body(), { controllerIds: ids(), deviceKinds: kinds(), showIds: showIds() });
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
          // a show schedule whose shows were all deleted (disabled then): a change that leaves its action as it
          // is (a rename, enabling or disabling) isn't refused for that action; enabling it is
          const orphan = cur.action?.type === "show" && !cur.action.shows.length && input && typeof input === "object" && input.action === undefined;
          const v = validateSchedule(input, { controllerIds: ids(), deviceKinds: kinds(), showIds: showIds(), partialOf: orphan ? { ...cur, action: { type: "show-stop" } } : cur });
          if (orphan) {
            if (v.enabled) bad("its shows were deleted: choose a show for it first");
            v.action = cur.action;
          }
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
        if (m === "POST") return sendJson(res, 201, await layouts.create(await readJsonBody(req, MAX_LAYOUT_BYTES)));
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
          const l = await layouts.put(b, await readJsonBody(req, MAX_LAYOUT_BYTES), { ifMatch: ifMatch(req) });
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
        if (m === "POST") return sendJson(res, 201, await effects.create(await readJsonBody(req, MAX_EFFECT_BYTES)));
        return notAllowed();
      }
      if (seg.length === 2) {
        if (m === "GET") return okc(effects.get(b));
        if (m === "PUT") {
          return ok(await effects.put(b, await readJsonBody(req, MAX_EFFECT_BYTES), { ifMatch: ifMatch(req) }));
        }
        if (m === "DELETE") { await effects.remove(b); return ok({ ok: true }); }
        return notAllowed();
      }
    }

    if (a === "shows") {
      const ctlIds = () => new Set(controllers.list().map(x => x.id));
      if (seg.length === 1) {
        // without timelines (see showSummary): every page lists them, the timeline editor gets its one show
        if (m === "GET") return okc({ shows: shows.summaries() });
        if (m === "POST") {
          // no outputs given: every controller whose LED count is known, back to back from channel 1
          const def = autoOutputs(controllers.list().map(x => ({ id: x.id, leds: controllers.status(x.id)?.info?.leds?.count })));
          return sendJson(res, 201, await shows.create(await body(), { controllerIds: ctlIds(), defaultOutputs: def }));
        }
        return notAllowed();
      }
      if (seg.length === 2 && b === "order") {
        if (m !== "POST") return notAllowed();
        await shows.reorder((await body())?.ids);
        return ok({ shows: shows.summaries() });
      }
      if (!isId(b)) throw new HttpError(404, "no such show");
      if (seg.length === 2) {
        if (m === "GET") {   // gzipped, and kept per version (a timeline is MBs)
          const sh = shows.get(b);
          if (url.searchParams.get("summary")) return ok(showSummary(sh));   // as the list has it (a page updating one row)
          return sendJsonFor(req, res, 200, sh, { etag: `W/"${sh.updatedAt}"`, cacheKey: `show:${b}:${sh.updatedAt}` });
        }
        if (m === "PATCH") return ok(await shows.patch(b, await body(), { controllerIds: ctlIds() }));
        if (m === "DELETE") {
          if (player.cur?.showId === b) await player.stop("deleted");
          const at = new Date().toISOString();
          await stores.schedules.update(d => {   // schedules that play it forget it; one left with no show is turned off (kept, to choose another)
            for (const x of d.schedules) {
              if (x.action?.type !== "show" || !x.action.shows.includes(b)) continue;
              x.action.shows = x.action.shows.filter(id => id !== b);
              if (!x.action.shows.length && x.enabled) { x.enabled = false; x.lastRun = { at, ok: false, detail: "Turned off: its shows were deleted. Choose a show for it to turn it on again." }; }
            }
          });
          emit("schedules", { schedules: stores.schedules.get().schedules });
          await shows.remove(b);
          return ok({ ok: true });
        }
        return notAllowed();
      }
      if (seg.length === 3 && c === "timeline") {
        if (m === "GET") return ok(shows.get(b).timeline || null);
        if (m !== "PUT") return notAllowed();
        const sh = await shows.putTimeline(b, await readJsonBody(req, 4 * 1024 * 1024), { ifMatch: ifMatch(req) });
        player.updateTimeline(sh);
        return ok(sh);
      }
      if (seg.length === 3 && c === "sequence") {
        if (m !== "PUT") return notAllowed();
        if (player.cur?.showId === b) throw new HttpError(409, "stop the show before replacing its sequence");
        return ok(await shows.putSequence(b, req));
      }
      if (seg.length === 4 && c === "audio" && seg[3] === "catalog") {
        // a free song from the music catalog: the server downloads it (lib/music.js)
        if (m !== "POST") return notAllowed();
        shows.get(b);
        const { track, stream, size } = await music.open((await body())?.trackId);
        const ext = { "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/wav": "wav", "audio/flac": "flac", "audio/mp4": "m4a" }[track.type] || "audio";
        try {
          return ok(await shows.putAudioFrom(b, stream, { name: `${track.title}${track.creator ? " - " + track.creator : ""}.${ext}`, type: track.type, size, credit: creditOf(track) }));
        } catch (e) {
          stream.destroy();
          if (e instanceof HttpError) throw e;
          throw new HttpError(502, `couldn't download the song: ${e.message}`);
        }
      }
      if (seg.length === 3 && c === "audio") {
        if (m === "PUT") return ok(await shows.putAudio(b, req));
        if (m === "DELETE") return ok(await shows.removeAudio(b));
        if (m === "GET" || m === "HEAD") {
          const sh = shows.get(b);
          if (!sh.audio) throw new HttpError(404, "this show has no song");
          // ?v=<audio.uploadedAt> (api.shows.audioUrl): a new song gets a new URL, so this one never changes
          return sendFileRange(req, res, shows.audioPath(b), sh.audio.type, {}, { immutable: url.searchParams.get("v") === sh.audio.uploadedAt });
        }
        return notAllowed();
      }
      if (seg.length === 3 && (c === "play" || c === "test")) {
        if (m !== "POST") return notAllowed();
        const q = (await body()) || {};
        if (c === "play") return ok(await player.play(b, { startMs: q.startMs === undefined ? 0 : Number(q.startMs), loop: q.loop === true }));
        return ok(await player.test(b, { seconds: q.seconds === undefined ? 10 : Number(q.seconds) }));
      }
      throw new HttpError(404, "not found");
    }
    // the instrument separator's files (lib/stems.js): fetched once, checked, then served from here
    if (a === "stems") {
      if (seg.length === 1) { if (m !== "GET") return notAllowed(); return ok({ ...stems.status(), serverUnable: stemJobs.unable() }); }
      if (b === "prepare" && seg.length === 2) { if (m !== "POST") return notAllowed(); return ok(stems.prepare()); }
      // separating on this server, for browsers that can't (lib/stems-jobs.js): the song as 16-bit PCM, planar
      if (b === "jobs" && seg.length === 2) {
        if (m !== "POST") return notAllowed();
        const why = stemJobs.unable();
        if (why) throw new HttpError(507, `Can't separate instruments here: ${why}. Use Chrome or Edge on a computer (it separates the song itself).`);
        const h = k => req.headers[k] === undefined || req.headers[k] === "" ? null : Number(req.headers[k]);
        const opts = { rate: h("x-sample-rate"), channels: h("x-channels"), bpm: h("x-bpm"), offsetMs: h("x-offset-ms") ?? 0 };
        if (mimeOf(req) !== "application/octet-stream") throw new HttpError(415, "send the song as application/octet-stream");
        // everything that can refuse it, before any of it is read: and one song coming in at a time
        try {
          stemJobs.admit({ ...opts, bytes: req.headers["content-length"] === undefined ? NaN : Number(req.headers["content-length"]) });
          if (stemUpload) throw new HttpError(503, "another song is being sent to the server for separating: try again in a minute");
        } catch (e) { req.closeAfterResponse = true; throw e; }
        stemUpload = true;
        let pcm;
        try { pcm = await readExactly(req, Number(req.headers["content-length"])); }
        finally { stemUpload = false; }
        return ok(stemJobs.start(pcm, opts, { admitted: true }));   // the memory was checked before the song came in (the song itself takes some)
      }
      if (b === "jobs" && seg.length === 3) {
        const id = decodeSeg(c);
        if (m === "GET") return ok(stemJobs.get(id));
        if (m === "DELETE") return ok(stemJobs.cancel(id));
        return notAllowed();
      }
      if (b === "assets" && seg.length === 3) {
        if (m !== "GET" && m !== "HEAD") return notAllowed();
        const name = decodeSeg(c);
        const f = await stems.ensure(name);
        return sendFileRange(req, res, f, stems.type(name), { "Cache-Control": "public, max-age=31536000, immutable", "Cross-Origin-Resource-Policy": "same-origin" });
      }
      throw new HttpError(404, "not found");
    }
    if (a === "music") {
      if (b === "sources" && seg.length === 2) {
        if (m !== "GET") return notAllowed();
        return ok({ sources: music.sources() });
      }
      if (b === "search" && seg.length === 2) {
        if (m !== "GET") return notAllowed();
        const sp = url.searchParams;
        return ok(await music.search({ source: sp.get("source") || "commons", q: sp.get("q") || "", field: sp.get("field") || "any", page: sp.get("page") || 1, artist: sp.get("artist"), album: sp.get("album") }));
      }
      // a song from your Plex server, for listening in the song finder (the token stays here)
      if (b === "preview" && seg.length === 3 && /^plex:\d{1,12}$/.test(decodeSeg(c))) {
        if (m !== "GET" && m !== "HEAD") return notAllowed();
        return music.plexPreview(decodeSeg(c).slice(5), req, res);
      }
      if (b === "plex" && c === "test" && seg.length === 3) {
        if (m !== "POST") return notAllowed();
        const q = (await body()) || {}, saved = stores.settings.get().music?.plex;
        const url = q.url === undefined || q.url === null ? saved?.url || null : plexUrl(q.url);
        // the saved token is only sent to the saved server (not to an address a request names)
        const token = (typeof q.token === "string" && q.token.trim()) || (url && url === saved?.url ? saved.token : null);
        if (!url) return ok({ ok: false, error: "the Plex server's URL is not set" });
        if (!token) return ok({ ok: false, error: saved?.token ? "enter the token to test another Plex address" : "the Plex token is not set" });
        return ok(await music.plexTest({ url, token }));
      }
      throw new HttpError(404, "not found");
    }
    if (a === "player") {
      if (seg.length === 1 && m === "GET") return ok(player.status());
      if (b === "list" && seg.length === 2) {
        if (m !== "POST") return notAllowed();
        const q = (await body()) || {};
        if (!Array.isArray(q.shows) || !q.shows.length || q.shows.length > 50 || !q.shows.every(isId)) bad("shows must list 1-50 show ids");
        if (q.until !== undefined && q.until !== null && !HHMM_RE.test(String(q.until))) bad("until must be HH:MM or null");
        return ok(await player.playList(q.shows, { loop: q.loop === true, untilAt: q.until ? nextLocalTime(q.until) : null }));
      }
      if (b === "sound" && seg.length === 2) {
        if (m !== "GET") return notAllowed();
        const found = soundPlayers(true);
        return ok({ players: Object.keys(found), custom: !!o.audioCommand, noSoundCard: noSoundCard(), playing: audioOut.playing, error: audioOut.error });
      }
      if (b === "sound-test" && seg.length === 2) {
        if (m !== "POST") return notAllowed();
        const q = (await body()) || {};
        if (q.player !== undefined && q.player !== null && q.player !== "auto" && !AUDIO_PLAYERS.includes(q.player)) bad(`player must be "auto", ${AUDIO_PLAYERS.map(x => `"${x}"`).join(" or ")}`);
        const sh = q.showId ? shows.get(String(q.showId)) : shows.list().find(x => x.audio);
        if (!sh?.audio) throw new HttpError(409, "upload a song to a show first: the test plays 5 seconds of it");
        if (player.cur) throw new HttpError(409, "stop the show first");
        let cmd;
        const why = noSoundCard();
        if (why) throw new HttpError(409, why);
        try { cmd = audioCommand({ file: shows.audioPath(sh.id), type: sh.audio.type, startMs: 0 }, { ...showSettings(), ...(q.player ? { player: q.player } : {}) }, soundPlayers(), o.audioCommand); }
        catch (e) { throw new HttpError(409, e.message); }
        const result = await new Promise(resolve => {
          let done = false, song = null;
          // after 5 s: stop this test's song only (a show started meanwhile plays its own)
          const t = setTimeout(() => { done = true; song?.stop(); resolve({ ok: true }); }, 5000);
          try {
            song = audioOut.start(cmd, { onExit: err => { if (done) return; done = true; clearTimeout(t); resolve(err ? { ok: false, error: err } : { ok: true }); } });
          } catch (e) { done = true; clearTimeout(t); resolve({ ok: false, error: e.message }); }
        });
        return ok({ ...result, player: cmd.name, song: sh.audio.name, show: sh.name });
      }
      if (b === "sync-test" && seg.length === 2) {
        if (m !== "POST") return notAllowed();
        const q = (await body()) || {};
        const seconds = q.seconds === undefined ? 30 : q.seconds, bpm = q.bpm === undefined ? 100 : q.bpm;
        if (typeof seconds !== "number" || typeof bpm !== "number") bad("seconds and bpm must be numbers");
        // from the server: a click track for the same beats (MPEG-1 Layer I: mpg123 and ffplay both play it);
        // otherwise the browser that started the check makes its own clicks
        let song = null;
        if (showSettings().sound === "server" && seconds >= 5 && seconds <= 120 && bpm >= 40 && bpm <= 240) {
          song = { file: writeClicks(clickTrack({ durationMs: Math.round(seconds * 1000), beatMs: 60000 / bpm, leadMs: SYNC_LEAD_MS })), type: "audio/mpeg" };
        }
        try { return ok(await player.syncTest({ seconds, bpm, song })); }
        catch (e) { if (song && !clickLive) dropClicks(); throw e; }
      }
      if (b === "stop" && seg.length === 2) {
        if (m !== "POST") return notAllowed();
        return ok(await player.stop());
      }
      throw new HttpError(404, "not found");
    }

    // the "listen on your phone" page (listen.html): only what it needs, so a reverse
    // proxy can open just /listen.html, /js/listen.js and /api/listen/* to visitors
    if (a === "listen") {
      if (m !== "GET" && m !== "HEAD") return notAllowed();
      const st = player.status();
      const sh = st.showId && st.mode === "show" ? (() => { try { return shows.get(st.showId); } catch { return null; } })() : null;
      if (seg.length === 1) {
        const cfg = showSettings();
        return ok({ state: st.state === "playing" && sh ? "playing" : st.state === "starting" && sh ? "starting" : "idle",
          name: sh?.name || null, showId: sh?.id || null, positionMs: sh ? st.positionMs : 0, durationMs: sh ? st.durationMs : 0,
          song: !!sh?.audio, songVersion: sh?.audio?.uploadedAt || null, credit: sh?.audio?.credit || null, next: st.list?.next?.name || null,
          until: st.list?.untilAt || null, upcoming: nextScheduledShow(), station: cfg.station || null, at: Date.now() });
      }
      if (b === "audio" && seg.length === 3 && isId(c)) {
        // only the song that is playing (or the list's next one)
        if (!(sh?.id === c || st.list?.next?.showId === c)) throw new HttpError(404, "that song isn't playing");
        const x = shows.get(c);
        if (!x.audio) throw new HttpError(404, "this show has no song");
        return sendFileRange(req, res, shows.audioPath(c), x.audio.type, {}, { immutable: url.searchParams.get("v") === x.audio.uploadedAt });
      }
      throw new HttpError(404, "not found");
    }

    if (a === "views") {
      if (seg.length === 1) {
        if (m === "GET") return okc({ views: views.list() });
        return notAllowed();
      }
      if (seg.length === 2) {
        if (m === "GET") return okc(views.get(b));
        if (m === "PUT") {
          const inm = String(req.headers["if-none-match"] || "").trim() === "*";
          return ok(await views.put(b, await readJsonBody(req, MAX_VIEW_BYTES), { ifMatch: ifMatch(req), ifNoneMatch: inm }));
        }
        if (m === "DELETE") { await views.remove(b); return ok({ ok: true }); }
        return notAllowed();
      }
    }
    throw new HttpError(404, "not found");
  }

  const PROXY_RE = /^\/c\/([A-Za-z0-9_-]{1,40})(\/.*)?$/;

  const allowedHosts = parseAllowedHosts(o.env.ALLOWED_HOSTS);
  const NOT_THIS_HOST = "This address isn't allowed. Add it to ALLOWED_HOSTS (see README).";

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, "http://x"); } catch { return sendJson(res, 400, { error: "bad URL" }); }
    const pathname = url.pathname;
    // DNS rebinding: a page on a name that isn't this network's, made to point here
    if (!hostAllowed(req.headers.host, allowedHosts)) {
      res.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Connection": "close", "Cache-Control": "no-store" });
      return res.end(NOT_THIS_HOST + "\n");
    }
    try {
      const cross = crossSiteProblem(req, pathname);
      if (cross) throw new HttpError(403, cross);
      const isApi = pathname === "/api" || pathname.startsWith("/api/");
      // a change with a body another site's page could send without asking first (text/plain, a form)
      if (isApi && !SAFE_METHODS.has(req.method) && hasBody(req) && SIMPLE_TYPES.has(mimeOf(req)))
        throw new HttpError(415, "send the body with its own Content-Type (application/json, or the file's type)");
      if (isApi) {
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

  // requestTimeout counts the whole body: a 1 GB sequence or a 200 MB song over slow Wi-Fi takes longer than minutes
  // (2 h is as good as none); headersTimeout and the sockets' idle timeout keep a slowloris out
  const server = http.createServer({ requestTimeout: 2 * 3600 * 1000, headersTimeout: 30000, keepAliveTimeout: 5000 }, (req, res) => {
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
      if (!hostAllowed(req.headers.host, allowedHosts)) return rejectUpgrade(socket, 421, NOT_THIS_HOST);
      // a WebSocket isn't held to the same-origin rule: a page elsewhere could open one (a change, like a POST)
      if (crossSiteProblem({ method: "POST", headers: req.headers })) return rejectUpgrade(socket, 403, "another website can't connect here");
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

  // ---- the listen page alone, on its own port (o.listenPort, env LISTEN_PORT): what a tunnel (Cloudflare Tunnel,
  // Tailscale Funnel) or a reverse proxy publishes to the internet. Only the page, its files and GET /api/listen,
  // /api/listen/audio/:show are there: the rest of the app (no password) isn't reachable through it at all.
  const LISTEN_FILES = new Set(["/listen.html", "/js/listen.js", "/js/show-sync.js", "/css/tokens.css", "/css/base.css", "/css/components.css", "/css/pages.css",
    "/anvil.svg", "/favicon.svg", "/favicon-32.png", "/apple-touch-icon.png", "/fonts/silkscreen-400.woff2", "/fonts/silkscreen-700.woff2"]);
  const LISTEN_API_RE = /^\/api\/listen(\/audio\/[A-Za-z0-9_-]{1,40})?$/;
  const LISTEN_MAX_STREAMS = 64;      // songs being downloaded at once (each visitor's phone fetches its song once)
  const LISTEN_PER_CLIENT = 4;        // … by one visitor (a phone asks for a few ranges at once)
  const LISTEN_IDLE_MS = o.listenIdleMs ?? 30000;   // a connection that moves nothing for this long is closed
  let listenStreams = 0;
  const listenByClient = new Map();   // visitor → songs being downloaded
  // inline scripts of listen.html (the theme, before first paint) by hash, so the page needs no 'unsafe-inline' for scripts
  const listenScriptHashes = (() => {
    try {
      const html = fs.readFileSync(path.join(o.wwwDir, "listen.html"), "utf8");
      return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`).join(" ");
    } catch { return ""; }
  })();
  const LISTEN_HEADERS = {
    "Content-Security-Policy": `default-src 'self'; script-src 'self' ${listenScriptHashes}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };
  async function handleListen(req, res) {
    for (const [k, v] of Object.entries(LISTEN_HEADERS)) res.setHeader(k, v);
    let url;
    try { url = new URL(req.url, "http://x"); } catch { return sendJson(res, 400, { error: "bad URL" }); }
    try {
      if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "method not allowed");
      const p = url.pathname === "/" ? "/listen.html" : url.pathname;
      if (LISTEN_FILES.has(p)) { if (await serveStatic(req, res, p)) return; }
      else if (LISTEN_API_RE.test(p)) {
        if (!p.includes("/audio/")) return await api(req, res, url);
        const who = clientOf(req, o.listenProxy), mine = listenByClient.get(who) || 0;
        if (listenStreams >= LISTEN_MAX_STREAMS || mine >= LISTEN_PER_CLIENT) throw new HttpError(503, "too many listeners right now: try again in a minute");
        listenStreams++; listenByClient.set(who, mine + 1);
        res.once("close", () => {
          listenStreams--;
          const n = (listenByClient.get(who) || 1) - 1;
          if (n > 0) listenByClient.set(who, n); else listenByClient.delete(who);
        });
        return await api(req, res, url);
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
    } catch (e) {
      if (!req.complete) res.setHeader?.("Connection", "close");
      sendError(res, e, log);
    }
  }
  // connectionsCheckingInterval: how often the timeouts are looked at (the default 30 s would let headersTimeout fire late)
  const listenServer = o.listenPort != null ? http.createServer({ requestTimeout: 120000, headersTimeout: 20000, keepAliveTimeout: 5000, connectionsCheckingInterval: 5000 }, (req, res) => {
    handleListen(req, res).catch(e => { log.error("listen page:", e); try { sendError(res, e, log); } catch {} });
  }) : null;
  if (listenServer) listenServer.maxConnections = o.listenMaxConnections;   // the internet is in front of this one
  listenServer?.on("clientError", (err, socket) => socket.destroy());
  // a visitor that stops reading (or sending) holds its stream: closed once nothing has moved for a while
  listenServer?.setTimeout(LISTEN_IDLE_MS, socket => socket.destroy());

  let closing = null;
  const app = {
    server, listenServer, stores, controllers, devices, live, scheduler, sse, events, layouts, views, effects, shows, player, ddp, version, seeding, options: o,
    get ha() { return haClient; },
    async listen(port = 8080, host) {
      await seeding;
      await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => { server.off("error", reject); resolve(); }); });
      if (listenServer) {
        await new Promise((resolve, reject) => { listenServer.once("error", reject); listenServer.listen(o.listenPort, host, () => { listenServer.off("error", reject); resolve(); }); });
        log.info(`the listen page alone on port ${listenServer.address().port} (publish this one: see README "The listen page from outside")`);
      }
      if (o.autostart) { controllers.start(); scheduler.start(); }
      if (o.haLive) live.start();
      return server.address().port;
    },
    // Graceful shutdown: stop timers, refuse new work, let short requests
    // finish (up to graceMs), close everything, flush storage.
    close(graceMs = 5000) {
      return closing ||= (async () => {
        scheduler.stop();
        // the controllers go back to their own effects (bounded: a hung one doesn't hold the shutdown)
        const handBack = player.close();
        stemJobs.close();
        audioOut.stop();
        dropClicks();
        if (clickDir) try { fs.rmSync(clickDir, { recursive: true, force: true }); } catch {}
        clearTimeout(powerOffTimer);
        ddp.close();
        await Promise.race([handBack, new Promise(r => setTimeout(r, Math.min(graceMs, 3000)).unref())]);   // before the links close
        controllers.stop();
        live.stop();
        sse.close();
        for (const s of upgradeSockets) s.destroy();
        if (listenServer?.listening) { listenServer.closeAllConnections?.(); listenServer.close(); }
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
