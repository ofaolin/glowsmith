// Glowsmith — client for the server API (docs/ARCHITECTURE.md, "Server HTTP API").
//
// Every call returns a Promise. Failures throw ApiError (an Error) whose
// message is human readable (the server's { error } text when there is one),
// with .status (HTTP status, 0 = network/timeout) and .data (parsed body).
//
//   import { api, ApiError, request, wled } from "./api.js";
//   const { controllers } = await api.controllers.list();
//   await api.controllers.power(id, true);
//   const presets = await wled(id).presets();
//   await api.devices.command(deviceId, { on: true, brightness: 128 });

export class ApiError extends Error {
  constructor(message, { status = 0, data = null, path = "" } = {}) {
    super(message); this.name = "ApiError"; this.status = status; this.data = data; this.path = path;
  }
  /** the controller proxy refused because the outlet is off */
  get poweredOff() { return this.status === 503 && this.data?.power === "off"; }
  get offline() { return this.status === 0 || this.status === 502 || this.status === 504; }
}

// Optional base for a server on another origin (tests): <meta name="studio-api" content="http://host:port">
const ORIGIN = (typeof document !== "undefined" && document.querySelector('meta[name="studio-api"]')?.content) || "";

// the page is going away (navigation): requests the browser cancels then aren't worth a retry
let leaving = false;
if (typeof addEventListener === "function") {
  addEventListener("pagehide", () => { leaving = true; });
  addEventListener("pageshow", () => { leaving = false; });
}
const inflight = new Map();         // "GET path" → Promise<{ ok, status, text }> (identical GETs share one fetch)

async function send(method, path, body, { timeout, signal, raw, headers }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException("timeout", "TimeoutError")), timeout);
  const onAbort = () => ac.abort(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const opt = { method, signal: ac.signal, headers: { Accept: "application/json", ...headers } };
  if (body !== undefined) {
    if (body instanceof FormData || body instanceof Blob) opt.body = body;
    else { opt.headers["Content-Type"] = "application/json"; opt.body = JSON.stringify(body); }
  }
  try {
    const r = await fetch(ORIGIN + path, opt);
    if (raw) return r;
    // the body too: a timeout while it streams is still a timeout
    return { ok: r.ok, status: r.status, text: await r.text().catch(() => "") };
  } catch (e) {
    if (signal?.aborted) throw e;
    const timedOut = ac.signal.aborted;
    throw new ApiError(timedOut ? "The request timed out. Check that the Glowsmith server is running" : "Can't reach the Glowsmith server", { status: 0, path });
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
}

/**
 * request(method, path, body?, { timeout = 10000, signal, raw }) → parsed JSON (or Response if raw)
 * Identical GETs in flight at the same time share one fetch (each caller gets its own parsed
 * copy); a GET that couldn't reach the server (not a timeout) is retried once.
 */
export async function request(method, path, body, { timeout = 10000, signal, raw = false, headers = {} } = {}) {
  const o = { timeout, signal, raw, headers };
  let res;
  if (method === "GET" && !raw && !signal && !Object.keys(headers).length) {
    const key = method + " " + path;
    let p = inflight.get(key);
    if (!p) {
      p = send(method, path, body, o).catch(async e => {
        if (!(e instanceof ApiError) || e.status !== 0 || /timed out/.test(e.message) || leaving) throw e;
        await new Promise(r => setTimeout(r, 400));
        return send(method, path, body, o);
      }).finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    res = await p;
  } else res = await send(method, path, body, o);
  if (raw) return res;
  const { text } = res, r = res;
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!r.ok) {
    const msg = data?.error || (r.status === 404 ? "Not found" : r.status === 503 ? "The controller is busy or unavailable" : `Request failed (HTTP ${r.status})`);
    throw new ApiError(msg, { status: r.status, data, path });
  }
  return data ?? {};
}
const get = (p, o) => request("GET", p, undefined, o);
const post = (p, b, o) => request("POST", p, b ?? {}, o);
const patch = (p, b, o) => request("PATCH", p, b, o);
const put = (p, b, o) => request("PUT", p, b, o);
const del = (p, o) => request("DELETE", p, undefined, o);
const enc = encodeURIComponent;
const arr = (d, k) => Array.isArray(d) ? d : (d?.[k] || []);

export const api = {
  health: () => get("/api/health", { timeout: 5000 }),

  controllers: {
    /** → { controllers: Controller[] } */
    list: async () => ({ controllers: arr(await get("/api/controllers"), "controllers") }),
    create: body => post("/api/controllers", body),
    update: (id, body) => patch(`/api/controllers/${enc(id)}`, body),
    remove: id => del(`/api/controllers/${enc(id)}`),
    reorder: ids => post("/api/controllers/reorder", { ids }),
    /** refresh: poll the controller first instead of returning the last known status */
    status: (id, { refresh = false } = {}) => get(`/api/controllers/${enc(id)}/status${refresh ? "?refresh=1" : ""}`, { timeout: refresh ? 20000 : 10000 }),
    /** orchestrated power (outlet + WLED); can take a while when booting */
    power: (id, on) => post(`/api/controllers/${enc(id)}/power`, { on: !!on }, { timeout: 120000 }),
  },
  /** → { [id]: Status } */
  status: () => get("/api/status"),
  /** → { ok, info?, error? } */
  probe: host => post("/api/probe", { host }, { timeout: 12000 }),
  /** → { found: [{ host, name, mac }] } */
  discover: async () => ({ found: arr(await get("/api/discover", { timeout: 15000 }), "found") }),

  /** music shows: an xLights sequence (.fseq) + its song, streamed to controllers over DDP */
  shows: {
    /** → { shows: [summary] }: each show without its timeline, plus durationMs, cueCount, cueControllers, bpm (lib/shows.js showSummary) */
    list: async () => ({ shows: arr(await get("/api/shows"), "shows") }),
    /** the whole show (a timeline show: with its timeline) */
    get: id => get(`/api/shows/${enc(id)}`),
    /** one show as the list has it (no timeline) */
    summary: id => get(`/api/shows/${enc(id)}?summary=1`),
    create: body => post("/api/shows", body),
    update: (id, body) => patch(`/api/shows/${enc(id)}`, body),
    remove: id => del(`/api/shows/${enc(id)}`),
    /** file: a File/Blob; big files take a while on Wi-Fi */
    uploadSequence: (id, file) => request("PUT", `/api/shows/${enc(id)}/sequence`, file, { timeout: 600000, headers: { "Content-Type": "application/octet-stream", "X-Filename": enc(file.name || "") } }),
    uploadAudio: (id, file) => request("PUT", `/api/shows/${enc(id)}/audio`, file, { timeout: 600000, headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": enc(file.name || "") } }),
    removeAudio: id => del(`/api/shows/${enc(id)}/audio`),
    /** a free song from the music catalog (api.music.search): the server downloads it; can take a while */
    audioFromCatalog: (id, trackId) => post(`/api/shows/${enc(id)}/audio/catalog`, { trackId }, { timeout: 180000 }),
    /** ids: every show, in the new order */
    reorder: async ids => ({ shows: arr(await post("/api/shows/order", { ids }), "shows") }),
    /** v: the song's audio.uploadedAt; with it the URL is the song's own (the browser keeps it, a new song gets a new URL) */
    audioUrl: (id, v) => `/api/shows/${enc(id)}/audio${v ? `?v=${enc(v)}` : ""}`,
    /** can take a while: controllers with an outlet are switched on first */
    play: (id, { startMs = 0, loop = false } = {}) => post(`/api/shows/${enc(id)}/play`, { startMs, loop }, { timeout: 120000 }),
    test: (id, seconds = 10) => post(`/api/shows/${enc(id)}/test`, { seconds }, { timeout: 120000 }),
    /** timeline shows: replace the timeline; updatedAt = the version it was based on (409 if it changed since) */
    saveTimeline: (id, timeline, updatedAt) => request("PUT", `/api/shows/${enc(id)}/timeline`, timeline, { timeout: 30000, headers: updatedAt ? { "If-Match": `"${updatedAt}"` } : {} }),
  },
  /** the instrument separator's files on this server (lib/stems.js): { ready, total, done, downloading, error, assets } */
  stems: {
    status: () => get("/api/stems"),
    /** starts fetching what's missing (the first time: ~300 MB) */
    prepare: () => post("/api/stems/prepare", {}),
    /** separate on the server: pcm = Int16Array, planar (all of the left channel, then the right) → { id } */
    start: (pcm, { rate, channels, bpm, offsetMs }) => request("POST", "/api/stems/jobs", new Blob([pcm.buffer]), { timeout: 600000, headers: {
      "Content-Type": "application/octet-stream", "X-Sample-Rate": String(rate), "X-Channels": String(channels), "X-Bpm": String(bpm || ""), "X-Offset-Ms": String(Math.round(offsetMs || 0)) } }),
    /** → { state: waiting | loading | separating | listening | done | error | cancelled, done, total, etaMs, result?, error? } */
    job: id => get(`/api/stems/jobs/${enc(id)}`),
    cancel: id => del(`/api/stems/jobs/${enc(id)}`),
  },
  /** free music (Openverse: CC0, public domain, CC BY, CC BY-SA) → { tracks, page, pages, count } */
  music: {
    /** → { sources: [{ id, name, hint, configured? }] } */
    sources: () => get("/api/music/sources"),
    /** { source: plex | commons | archive | openverse, q, field: any | title | artist | album, page, artist?, album? (Plex keys) }
     *  → { tracks, page, pages, artists?, albums? } */
    search: ({ source, q = "", field = "any", page = 1, artist = null, album = null }) => get(`/api/music/search?${new URLSearchParams({ source, q, field, page: String(page), ...(artist ? { artist } : {}), ...(album ? { album } : {}) })}`, { timeout: 30000 }),
    /** your Plex server: { url?, token? } (default: the saved ones) → { ok, name?, version?, libraries?, error? } */
    plexTest: body => post("/api/music/plex/test", body || {}, { timeout: 20000 }),
  },
  player: {
    status: () => get("/api/player"),
    stop: () => post("/api/player/stop", {}),
    /** play shows one after another: { shows: [ids], loop, until: "HH:MM" | null } */
    list: body => post("/api/player/list", body, { timeout: 120000 }),
    /** sound players found on the server: { players: ["ffplay", ...], custom, playing, error } */
    sound: () => get("/api/player/sound"),
    /** plays 5 s of a song through the server's sound output */
    soundTest: body => post("/api/player/sound-test", body || {}, { timeout: 20000 }),
    /** the sync check: every controller flashes on a metronome's beats, with clicks: { seconds, bpm } */
    syncTest: body => post("/api/player/sync-test", body || {}, { timeout: 60000 }),
  },

  schedules: {
    list: async () => ({ schedules: arr(await get("/api/schedules"), "schedules") }),
    create: body => post("/api/schedules", body),
    update: (id, body) => patch(`/api/schedules/${enc(id)}`, body),
    remove: id => del(`/api/schedules/${enc(id)}`),
    run: id => post(`/api/schedules/${enc(id)}/run`, {}, { timeout: 120000 }),
    /** → { next: [{ scheduleId, at }] } */
    upcoming: async (days = 7) => ({ next: arr(await get(`/api/schedules/upcoming?days=${days}`), "next") }),
  },
  /** → { entries: [{ at, kind, controllerId?, scheduleId?, ok, msg }] } */
  log: async (limit = 100) => ({ entries: arr(await get(`/api/log?limit=${limit}`), "entries") }),

  settings: {
    get: () => get("/api/settings"),
    put: body => put("/api/settings", body),
  },
  ha: {
    test: () => post("/api/ha/test", {}, { timeout: 15000 }),
    /** → { entities: [{ entity_id, name, state, domain, supports?, effect_list?, device_class?, group? }] } */
    entities: async (domain = "switch,light,input_boolean") => ({ entities: arr(await get(`/api/ha/entities?domain=${enc(domain)}`, { timeout: 15000 }), "entities") }),
  },

  /** Home Assistant devices (lights, switches, outlets, fans) on the dashboard and in schedules */
  devices: {
    /** → { devices: Device[] } */
    list: async () => ({ devices: arr(await get("/api/devices"), "devices") }),
    create: body => post("/api/devices", body, { timeout: 15000 }),
    update: (id, body) => patch(`/api/devices/${enc(id)}`, body, { timeout: 15000 }),
    remove: id => del(`/api/devices/${enc(id)}`),
    reorder: ids => post("/api/devices/reorder", { ids }),
    /** → { [id]: DeviceStatus } */
    status: () => get("/api/devices/status"),
    /** body { on?, brightness?, rgb?, kelvin?, effect?, entity_id?, transition? } → DeviceStatus */
    command: (id, body) => post(`/api/devices/${enc(id)}/command`, body, { timeout: 20000 }),
  },

  layouts: {
    list: async () => ({ layouts: arr(await get("/api/layouts"), "layouts") }),
    get: id => get(`/api/layouts/${enc(id)}`),
    put: (id, layout) => put(`/api/layouts/${enc(id)}`, layout),
    create: layout => post("/api/layouts", layout),
    remove: id => del(`/api/layouts/${enc(id)}`),
  },

  /** Views: layouts placed together (the dashboard's Layout view) */
  views: {
    list: async () => ({ views: arr(await get("/api/views"), "views") }),
    get: id => get(`/api/views/${enc(id)}`),
    /** base: the updatedAt this edit started from (409 if it moved on); null: create only; "*": overwrite */
    put: (id, view, base) => put(`/api/views/${enc(id)}`, view, {
      headers: base === "*" ? {} : base ? { "If-Match": `"${base}"` } : { "If-None-Match": "*" },
    }),
  },
};

/** WLED's own API through the server's controller proxy: /c/:id/... */
export function wled(id, { timeout = 10000 } = {}) {
  const base = `/c/${enc(id)}`;
  return {
    base,
    get: (path, o) => get(base + path, { timeout, ...o }),
    post: (path, body, o) => post(base + path, body, { timeout, ...o }),
    info: () => get(base + "/json/info", { timeout }),
    state: () => get(base + "/json/state", { timeout }),
    setState: body => post(base + "/json/state", body, { timeout }),
    presets: () => get(base + "/presets.json", { timeout: 30000 }),
    wsUrl: () => (location.protocol === "https:" ? "wss://" : "ws://") + location.host + base + "/ws",
  };
}
