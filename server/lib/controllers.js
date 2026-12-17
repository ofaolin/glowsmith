// Controllers: storage, validation, status polling and power orchestration.
import crypto from "node:crypto";
import { ControllerLink, parseHost } from "./proxy.js";
import { HttpError, sleep } from "./http-util.js";
import { ENTITY_RE } from "./ha.js";

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const PALETTE = ["#6aa8ff", "#ffb86a", "#7be0a0", "#ff7a9c", "#c49bff", "#ffe36a", "#6ae0e0", "#ff9a6a"];

const bad = msg => { throw new HttpError(400, msg); };

export const isId = s => typeof s === "string" && ID_RE.test(s);

// "http://wled.local/" → "wled.local"; returns null when it isn't a host[:port].
export function normalizeHost(h) {
  if (typeof h !== "string") return null;
  let s = h.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!s || s.length > 255) return null;
  const p = parseHost(s);
  if (!p || p.port < 1 || p.port > 65535) return null;
  if (p.port === 80) s = s.replace(/:80$/, "");
  return s.toLowerCase();
}

function validateOutlet(o) {
  if (o === null || o === undefined) return null;
  if (typeof o !== "object" || Array.isArray(o)) bad("outlet must be an object or null");
  if (!ENTITY_RE.test(String(o.entity_id || ""))) bad("outlet.entity_id must be a switch.*, light.* or input_boolean.* entity");
  const offDelaySec = o.offDelaySec === undefined ? 5 : o.offDelaySec;
  const bootWaitSec = o.bootWaitSec === undefined ? 30 : o.bootWaitSec;
  if (!Number.isFinite(offDelaySec) || offDelaySec < 0 || offDelaySec > 600) bad("outlet.offDelaySec must be 0-600");
  if (!Number.isFinite(bootWaitSec) || bootWaitSec < 1 || bootWaitSec > 600) bad("outlet.bootWaitSec must be 1-600");
  return { entity_id: o.entity_id, offDelaySec, bootWaitSec };
}

export function validateController(input, existing) {
  if (!input || typeof input !== "object" || Array.isArray(input)) bad("body must be an object");
  const out = existing ? { ...existing } : {};
  if (!existing || input.name !== undefined) {
    if (typeof input.name !== "string" || !input.name.trim()) bad("name is required");
    out.name = input.name.trim().slice(0, 60);
  }
  if (!existing || input.host !== undefined) {
    const h = normalizeHost(input.host);
    if (!h) bad("host must be an address like 192.168.1.50 or wled.local:80");
    out.host = h;
  }
  if (input.color !== undefined) {
    if (!COLOR_RE.test(String(input.color))) bad("color must be #rrggbb");
    out.color = input.color.toLowerCase();
  }
  if (input.outlet !== undefined) out.outlet = validateOutlet(input.outlet);
  else if (!existing) out.outlet = null;
  // the UDP port for realtime (DDP) frames; null = WLED's 4048
  if (input.ddpPort !== undefined) {
    if (input.ddpPort !== null && !(Number.isInteger(input.ddpPort) && input.ddpPort >= 1 && input.ddpPort <= 65535)) bad("ddpPort must be 1-65535 or null");
    if (input.ddpPort === null) delete out.ddpPort; else out.ddpPort = input.ddpPort;
  }
  return out;
}

function newId(taken) {
  for (;;) {
    const id = "c_" + crypto.randomBytes(4).toString("base64url").replace(/[-_]/g, "").slice(0, 4).toLowerCase();
    if (id.length === 6 && !taken.has(id)) return id;
  }
}

function blankStatus(id) {
  return { id, online: false, lastSeen: null, latencyMs: null, error: null, info: null, state: null, live: null, outlet: null, power: "unknown" };
}

export class Controllers {
  // store: JsonFile { controllers: [] }
  // ha(): HaClient | null       emit(event, data)       log: logger
  constructor({ store, ha, emit, log, activity, linkOptions = {}, pollMs = 10000, activePollMs = 5000, haPollMs = 30000, bootPollMs = 1000, busyRetryMs = 400 }) {
    this.store = store;
    this.ha = ha;
    this.emit = emit || (() => {});
    this.log = log;
    this.activity = activity || (() => {});
    this.linkOptions = linkOptions;
    this.pollMs = pollMs;
    this.activePollMs = activePollMs;
    this.haPollMs = haPollMs;
    this.bootPollMs = bootPollMs;
    this.busyRetryMs = busyRetryMs;
    this.links = new Map();
    this.statuses = new Map();
    this.transient = new Map();     // id → "booting" | "shutting-down"
    this.powerChains = new Map();   // id → { chain, gen }
    this.polling = new Map();       // id → the poll in flight
    this.nextPoll = new Map();
    this.lastHaPoll = 0;
    this.timer = null;
    this.stopped = false;
    for (const c of this.list()) this.#ensureLink(c);
  }

  list() { return [...this.store.get().controllers].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); }
  get(id) { return this.store.get().controllers.find(c => c.id === id) || null; }
  must(id) { const c = this.get(id); if (!c) throw new HttpError(404, "no such controller"); return c; }
  link(id) { return this.links.get(id) || null; }

  #ensureLink(c) {
    let l = this.links.get(c.id);
    if (!l) { l = new ControllerLink(c, this.linkOptions); this.links.set(c.id, l); this.statuses.set(c.id, blankStatus(c.id)); }
    else l.setController(c);
    return l;
  }

  #changed() { this.emit("controllers", { controllers: this.list() }); }

  async create(input) {
    const v = validateController(input);
    const c = await this.store.update(d => {
      if (d.controllers.length >= 100) throw new HttpError(400, "too many controllers (max 100)");
      const taken = new Set(d.controllers.map(x => x.id));
      const c = { id: newId(taken), name: v.name, host: v.host,
        color: v.color || PALETTE[d.controllers.length % PALETTE.length], outlet: v.outlet, ...(v.ddpPort ? { ddpPort: v.ddpPort } : {}),
        order: d.controllers.reduce((m, x) => Math.max(m, (x.order ?? 0) + 1), 0) };
      d.controllers.push(c);
      return c;
    });
    this.#ensureLink(c);
    this.#changed();
    this.pollSoon(c.id);
    return c;
  }

  async update(id, input) {
    const c = await this.store.update(d => {
      const i = d.controllers.findIndex(x => x.id === id);
      if (i < 0) throw new HttpError(404, "no such controller");
      d.controllers[i] = validateController(input, d.controllers[i]);
      return d.controllers[i];
    });
    this.#ensureLink(c);
    const st = this.statuses.get(id);
    if (!c.outlet) st.outlet = null;
    else if (st.outlet?.entity_id !== c.outlet.entity_id) st.outlet = null;
    this.#changed();
    this.pollSoon(id, true);
    return c;
  }

  async remove(id) {
    await this.store.update(d => {
      const i = d.controllers.findIndex(x => x.id === id);
      if (i < 0) throw new HttpError(404, "no such controller");
      d.controllers.splice(i, 1);
    });
    this.links.get(id)?.close();
    this.links.delete(id);
    this.statuses.delete(id);
    this.nextPoll.delete(id);
    this.powerChains.delete(id);     // a power change in flight keeps its own reference and finishes
    this.#changed();
  }

  async reorder(ids) {
    if (!Array.isArray(ids) || !ids.every(isId)) bad("ids must be a list of controller ids");
    await this.store.update(d => {
      const byId = new Map(d.controllers.map(c => [c.id, c]));
      const listed = [...new Set(ids)].filter(id => byId.has(id));
      // controllers not listed keep their relative order, after the listed ones
      const rest = [...d.controllers].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(c => c.id).filter(id => !listed.includes(id));
      [...listed, ...rest].forEach((id, n) => { byId.get(id).order = n; });
    });
    this.#changed();
    return this.list();
  }

  // ---------- status ----------

  status(id) {
    const st = this.statuses.get(id);
    if (!st) return null;
    return { ...st, power: this.transient.get(id) || derivePower(st, this.get(id)) };
  }
  allStatus() { const o = {}; for (const c of this.list()) o[c.id] = this.status(c.id); return o; }

  #setStatus(id, patch, { quiet = false } = {}) {
    const st = this.statuses.get(id);
    if (!st) return;
    const before = JSON.stringify(significant(this.status(id)));
    Object.assign(st, patch);
    if (!quiet && JSON.stringify(significant(this.status(id))) !== before) this.emit("status", this.status(id));
  }
  #emitStatus(id) { const s = this.status(id); if (s) this.emit("status", s); }

  outletOff(id) {
    const c = this.get(id);
    return !!(c?.outlet && this.statuses.get(id)?.outlet?.state === "off");
  }

  start() {
    this.stopped = false;
    this.timer = setInterval(() => this.#loop(), 1000);
    this.timer.unref?.();
    this.#loop();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const l of this.links.values()) l.close();
  }

  pollSoon(id, haToo = false) {
    this.nextPoll.set(id, 0);
    if (haToo) this.lastHaPoll = 0;
  }

  #loop() {
    if (this.stopped) return;
    const now = Date.now();
    if (now - this.lastHaPoll >= this.haPollMs) { this.lastHaPoll = now; this.pollOutlets().catch(e => this.log?.warn("outlet poll:", e.message)); }
    for (const c of this.list()) {
      if (this.polling.has(c.id) || this.transient.has(c.id)) continue;
      if ((this.nextPoll.get(c.id) ?? 0) > now) continue;
      const link = this.links.get(c.id);
      const active = link && (link.wsSockets.size > 0 || now - link.lastActivity < 30000);
      this.nextPoll.set(c.id, now + (active ? this.activePollMs : this.pollMs));
      this.poll(c.id).catch(() => {});
    }
  }

  // Polls /json/si through the controller's queue. A poll already in flight
  // is shared (GET …/status?refresh=1 gets its result, not the old status).
  poll(id) {
    const link = this.links.get(id);
    if (!link) return Promise.resolve(this.status(id));
    const inflight = this.polling.get(id);
    if (inflight) return inflight;
    if (this.outletOff(id)) { this.#setStatus(id, { online: false, error: "powered off" }); return Promise.resolve(this.status(id)); }
    const p = this.#poll(id, link).finally(() => { if (this.polling.get(id) === p) this.polling.delete(id); });
    this.polling.set(id, p);
    return p;
  }

  async #poll(id, link) {
    const t0 = Date.now();
    try {
      let si;
      for (let attempt = 0; ; attempt++) {
        try { si = await link.json("/json/si", undefined, { timeoutMs: 8000, waitMs: 15000 }); break; }
        catch (e) {
          // A busy ESP32 answers 503 or drops the connection now and then: it is
          // there, so try again shortly instead of calling it offline.
          if (attempt < 2 && isBusy(e) && !this.stopped && this.statuses.has(id)) { await sleep(this.busyRetryMs * (attempt + 1)); continue; }
          throw e;
        }
      }
      this.#applySi(id, si, Date.now() - t0);
    } catch (e) {
      if (!this.statuses.has(id)) return this.status(id);
      const st = this.statuses.get(id);
      if (e.code === "HTTP_503" && st.online && st.lastSeen && Date.now() - Date.parse(st.lastSeen) < 60000) {
        // still answering, only busy: keep it online and look again soon
        this.nextPoll.set(id, Date.now() + 1000);
      } else this.#setStatus(id, { online: false, error: e.message, latencyMs: null });
    }
    return this.status(id);
  }

  #applySi(id, si, latencyMs) {
    const i = si?.info || {}, s = si?.state || {};
    this.#setStatus(id, {
      online: true, error: null, lastSeen: new Date().toISOString(), latencyMs,
      info: { name: i.name ?? null, ver: i.ver ?? null, leds: { count: i.leds?.count ?? null, maxseg: i.leds?.maxseg ?? null }, ip: i.ip ?? null, mac: i.mac ?? null, arch: i.arch ?? null },
      state: { on: !!s.on, bri: s.bri ?? null, ps: s.ps ?? -1, pl: s.pl ?? -1 },
      // realtime mode: showing pixels streamed to it (DDP, E1.31, Art-Net…) instead of its own effect
      live: i.live ? { mode: typeof i.lm === "string" && i.lm ? i.lm.slice(0, 40) : "realtime", source: typeof i.lip === "string" && i.lip ? i.lip.slice(0, 64) : null } : null,
    });
  }

  async pollOutlets() {
    const ha = this.ha();
    const withOutlet = this.list().filter(c => c.outlet);
    if (!withOutlet.length) return;
    await Promise.all(withOutlet.map(async c => {
      if (this.transient.has(c.id)) return;
      let state = "unavailable";
      if (ha) { try { state = await ha.getState(c.outlet.entity_id); } catch (e) { this.log?.debug(`outlet ${c.outlet.entity_id}: ${e.message}`); } }
      this.#applyOutlet(c, state);
    }));
  }

  #applyOutlet(c, state) {
    if (!this.statuses.has(c.id) || this.transient.has(c.id)) return;
    const was = this.statuses.get(c.id).outlet?.state;
    this.#setStatus(c.id, { outlet: { entity_id: c.outlet.entity_id, state: normState(state) } });
    if (was === "off" && state === "on") this.pollSoon(c.id);
    if (state === "off") this.#setStatus(c.id, { online: false, error: "powered off" });
  }

  // A live Home Assistant state change (lib/ha-live.js): same as a poll result,
  // only sooner. `stateOf(entity_id)` → "on" | "off" | ... | null (unknown).
  applyLiveOutlets(changed, stateOf) {
    for (const c of this.list()) {
      if (!c.outlet || !changed.has(c.outlet.entity_id)) continue;
      const state = stateOf(c.outlet.entity_id);
      if (state === null || state === undefined) continue;
      this.#applyOutlet(c, String(state));
    }
  }

  // ---------- power ----------

  // Orchestrated power: outlet + WLED. Serialized per controller; a newer
  // request cuts short an "off" that is still waiting to switch the outlet.
  setPower(id, on) {
    this.must(id);
    let pc = this.powerChains.get(id);
    if (!pc) { pc = { chain: Promise.resolve(), gen: 0, wake: null }; this.powerChains.set(id, pc); }
    const gen = ++pc.gen;
    pc.wake?.abort();     // stop an off-delay in progress
    const run = () => this.#power(id, !!on, gen, pc);
    const p = pc.chain.then(run, run);
    pc.chain = p.catch(() => {});
    return p;
  }

  async #power(id, on, gen, pc) {
    const c = this.must(id);
    const link = this.links.get(id);
    const ha = c.outlet ? this.ha() : null;
    if (c.outlet && !ha) throw new HttpError(409, `${c.name} has an outlet (${c.outlet.entity_id}) but Home Assistant isn't set up`);
    const outletName = c.outlet?.entity_id;
    try {
      if (on) {
        if (c.outlet) {
          let st = this.statuses.get(id)?.outlet?.state;
          this.transient.set(id, "booting"); this.#emitStatus(id);
          // "on" in the cache but the controller isn't answering: the outlet may
          // have been switched off since (HA not live, poll not due yet). Ask
          // HA, or the boot wait below runs into the timeout for nothing.
          if (st === "on" && !this.statuses.get(id)?.online) st = await ha.getState(outletName).catch(() => st);
          if (st !== "on") {
            await ha.setPower(outletName, true).catch(e => { throw new HttpError(502, `could not switch on ${outletName}: ${e.message}`); });
            this.#setStatus(id, { outlet: { entity_id: outletName, state: "on" } }, { quiet: true });
            this.activity({ kind: "power", controllerId: id, ok: true, msg: `${c.name}: outlet ${outletName} on` });
          }
          const deadline = Date.now() + c.outlet.bootWaitSec * 1000;
          for (;;) {
            try { await link.json("/json/info", undefined, { timeoutMs: 3000, waitMs: 5000 }); break; }
            catch (e) {
              if (Date.now() >= deadline) throw new HttpError(504, `${c.name} did not come up within ${c.outlet.bootWaitSec} s after switching on the outlet (${e.message})`);
              link.noteReachable();   // keep trying through the boot, don't fail fast
              await sleep(Math.min(this.bootPollMs, Math.max(0, deadline - Date.now())));
            }
          }
        }
        const s = await link.json("/json/state", { on: true, v: true }, { timeoutMs: 8000 });
        this.#applyState(id, s);
      } else {
        let wledErr = null;
        try { const s = await link.json("/json/state", { on: false, v: true }, { timeoutMs: 8000 }); this.#applyState(id, s); }
        catch (e) { wledErr = e; }
        if (c.outlet) {
          this.transient.set(id, "shutting-down"); this.#emitStatus(id);
          const ac = new AbortController(); pc.wake = ac;
          await sleep(c.outlet.offDelaySec * 1000, ac.signal);
          pc.wake = null;
          if (gen === pc.gen) {   // else: superseded by a newer request, leave the outlet on
            await ha.setPower(outletName, false).catch(e => { throw new HttpError(502, `could not switch off ${outletName}: ${e.message}`); });
            this.#setStatus(id, { outlet: { entity_id: outletName, state: "off" }, online: false, error: "powered off" }, { quiet: true });
            this.activity({ kind: "power", controllerId: id, ok: true, msg: `${c.name}: outlet ${outletName} off` });
          }
        } else if (wledErr) throw wledErr;
      }
    } finally {
      this.transient.delete(id);
      this.#emitStatus(id);
      if (on && !this.stopped) this.pollSoon(id);
    }
    return this.status(id);
  }

  #applyState(id, s) {
    if (!s || typeof s !== "object") return;
    const st = this.statuses.get(id);
    if (!st) return;
    this.#setStatus(id, { online: true, error: null, lastSeen: new Date().toISOString(),
      state: { on: !!s.on, bri: s.bri ?? st.state?.bri ?? null, ps: s.ps ?? -1, pl: s.pl ?? -1 } }, { quiet: true });
  }

  // Makes sure the controller has power (outlet on + booted) before an
  // action. Without an outlet there's nothing to do.
  async ensurePowered(id) {
    const c = this.must(id);
    if (!c.outlet) return;
    const ha = this.ha();
    if (!ha) throw new HttpError(409, `${c.name} has an outlet but Home Assistant isn't set up`);
    let st = this.statuses.get(id)?.outlet?.state;
    if (st !== "on") {
      try { st = await ha.getState(c.outlet.entity_id); } catch {}
    }
    if (st !== "on" || !this.statuses.get(id)?.online) await this.setPower(id, true);
  }

  // Sends a WLED state (with power check). Returns the new state.
  async sendState(id, body) {
    await this.ensurePowered(id);
    const s = await this.links.get(id).json("/json/state", { ...body, v: true }, { timeoutMs: 8000 });
    this.#applyState(id, s);
    this.#emitStatus(id);
    return s;
  }
}

// dropped the connection mid-way: worth another try (503s are retried by link.json)
const isBusy = e => e?.code === "ECONNRESET" || e?.code === "EPIPE" || /socket hang up/.test(e?.message || "");

function normState(s) { return s === "on" || s === "off" ? s : "unavailable"; }

function derivePower(st, c) {
  if (c?.outlet && st.outlet?.state === "off") return "off";
  if (st.online && st.state) return st.state.on ? "on" : "off";
  return "unknown";
}

// Fields whose change is worth an SSE "status" event.
function significant(s) {
  if (!s) return null;
  const { lastSeen, latencyMs, ...rest } = s;
  return rest;
}
