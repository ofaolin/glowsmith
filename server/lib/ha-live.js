// Live Home Assistant state: one WebSocket to HA's /api/websocket
// (auth_required → auth → auth_ok; subscribe_events state_changed; get_states;
// ping/pong keepalive), with REST polling (/api/states every `pollMs`) while
// the socket is down, and reconnects with backoff.
//
// Keeps a cache of every entity's state object. Nothing here is awaited by
// request handlers except `registry()` / `request()` (with short timeouts):
// readers use `get(entityId)` / `reachable`.
//
// Uses the global WebSocket (Node ≥ 22; Node 21 with it enabled). Without one
// it only polls.
import { HaClient, normalizeHaUrl } from "./ha.js";

const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000, 60000];

export class HaLive {
  // config(): { url, token } | null      onChange(Set<entity_id>)      onReachable(bool)
  constructor({ config, log, onChange, onReachable, timeoutMs = 8000, pollMs = 15000, pingMs = 30000, pongTimeoutMs = 10000,
    backoffMs = BACKOFF_MS, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.config = config || (() => null);
    this.log = log;
    this.onChange = onChange || (() => {});
    this.onReachable = onReachable || (() => {});
    this.timeoutMs = timeoutMs;
    this.pollMs = pollMs;
    this.pingMs = pingMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.backoffMs = backoffMs;
    this.WebSocket = WebSocketImpl;
    this.states = new Map();          // entity_id → HA state object (+ _optimistic)
    this.ws = null;
    this.live = false;                // socket authenticated and subscribed, states loaded
    this.pollOk = false;              // last REST poll worked
    this.pollError = null;
    this.wsError = null;
    this.attempt = 0;
    this.gen = 0;                     // bumps on every reconfigure / stop
    this.pollTimer = null;
    this.polling = null;              // generation of the poll in flight
    this.timers = new Set();
    this.pending = new Map();
    this.nextId = 1;
    this.running = false;
    this.wasReachable = false;
    this.reg = null;                  // { at, entities: Map, devices: Map }
  }

  get configured() { const c = this.config(); return !!(c && c.url && c.token); }
  get reachable() { return this.configured && (this.live || this.pollOk); }
  get mode() { return !this.configured ? "off" : this.live ? "live" : this.pollOk ? "polling" : "down"; }
  get lastError() { return this.pollError || this.wsError || null; }
  status() { return { configured: this.configured, mode: this.mode, connected: this.live, error: this.reachable ? null : this.lastError, wsError: this.live ? null : this.wsError || null }; }

  get(entityId) { return this.reachable ? this.states.get(entityId) || null : null; }
  allStates() { return [...this.states.values()]; }

  start() { if (this.running) return; this.running = true; this.#begin(); }

  stop() {
    this.running = false;
    this.#teardown();
    this.#reachability();
  }

  // HA settings changed: drop everything and start over.
  reconfigure() {
    this.#teardown();
    this.states.clear();
    this.reg = null;
    this.pollError = this.wsError = null;
    this.attempt = 0;
    this.#reachability(true);
    if (this.running) this.#begin();
  }

  #teardown() {
    this.gen++;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    clearTimeout(this.pollTimer); this.pollTimer = null;
    for (const p of this.pending.values()) p.reject(new Error("Home Assistant connection closed"));
    this.pending.clear();
    const ws = this.ws; this.ws = null;
    if (ws) { try { ws.close(); } catch {} }
    this.live = false;
    this.pollOk = false;
  }

  #timer(fn, ms) {
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    t.unref?.();
    this.timers.add(t);
    return t;
  }

  #client() {
    const c = this.config();
    return c && c.url && c.token ? new HaClient({ url: c.url, token: c.token, timeoutMs: this.timeoutMs }) : null;
  }

  #begin() {
    if (!this.configured) return;
    this.#schedulePoll(0);             // fast first picture, whatever the socket does
    this.#connect();
  }

  // ---------- REST polling (fallback) ----------

  #schedulePoll(ms) {
    clearTimeout(this.pollTimer); this.pollTimer = null;
    if (!this.running || this.live || !this.configured) return;
    this.pollTimer = setTimeout(() => { this.pollTimer = null; this.#poll(); }, ms);
    this.pollTimer.unref?.();
  }

  async #poll() {
    const gen = this.gen;
    const client = this.#client();
    if (!client || this.live || this.polling === gen) return;
    this.polling = gen;           // per generation: a poll of the old settings doesn't hold up the new ones
    try {
      const list = await client.states();
      if (gen !== this.gen || this.live) return;
      this.pollOk = true;
      this.pollError = null;
      this.#applyMany(list, { replace: true });
    } catch (e) {
      if (gen !== this.gen) return;
      this.pollOk = false;
      this.pollError = e.message;
      this.log?.debug?.(`HA poll: ${e.message}`);
    } finally {
      if (this.polling === gen) this.polling = null;
      if (gen === this.gen) { this.#reachability(); this.#schedulePoll(this.pollMs); }
    }
  }

  // ---------- WebSocket ----------

  #connect() {
    if (!this.running || !this.configured) return;
    const WS = this.WebSocket;
    if (typeof WS !== "function") return;     // polling only
    const gen = this.gen;
    const c = this.config();
    const base = normalizeHaUrl(c.url);
    if (!base) return;
    const wsUrl = base.replace(/^http/, "ws") + "/api/websocket";
    let ws;
    try { ws = new WS(wsUrl); } catch (e) { this.wsError = `cannot open the Home Assistant WebSocket (${e.message})`; return this.#retry(gen); }
    this.ws = ws;
    this.nextId = 1;
    let authed = false, closed = false;
    const connectTimer = this.#timer(() => {
      if (!authed && gen === this.gen) { this.wsError = `Home Assistant WebSocket did not connect within ${this.timeoutMs / 1000} s`; try { ws.close(); } catch {} onClose(); }
    }, this.timeoutMs);
    const send = o => { try { ws.send(JSON.stringify(o)); } catch {} };
    const onClose = () => {
      if (closed) return;
      closed = true;
      clearTimeout(connectTimer); this.timers.delete(connectTimer);
      if (gen !== this.gen) return;
      this.ws = null;
      for (const p of this.pending.values()) p.reject(new Error("Home Assistant connection closed"));
      this.pending.clear();
      const wasLive = this.live;
      this.live = false;
      if (wasLive) this.log?.warn?.(`Home Assistant WebSocket closed; polling every ${this.pollMs / 1000} s until it is back`);
      // poll right away: is Home Assistant gone, or only the socket?
      if (wasLive) this.#schedulePoll(0);
      this.#reachability();
      this.#retry(gen);
    };
    ws.addEventListener("message", ev => {
      if (gen !== this.gen || closed) return;   // closed: a dropped socket that still delivers
      let m;
      try { m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString()); } catch { return; }
      const msgs = Array.isArray(m) ? m : [m];     // HA may coalesce messages
      for (const msg of msgs) {
        if (!msg || typeof msg !== "object") continue;
        if (msg.type === "auth_required") send({ type: "auth", access_token: c.token });
        else if (msg.type === "auth_invalid") {
          this.wsError = "Home Assistant rejected the access token";
          this.attempt = Math.max(this.attempt, this.backoffMs.length - 1);   // don't hammer
          try { ws.close(); } catch {}
          onClose();
        } else if (msg.type === "auth_ok") {
          authed = true;
          clearTimeout(connectTimer); this.timers.delete(connectTimer);
          this.#onAuthed(gen, ws, onClose);
        } else if (msg.type === "event" && msg.event?.event_type === "state_changed") {
          const d = msg.event.data || {};
          if (typeof d.entity_id === "string") this.#applyOne(d.entity_id, d.new_state || null);
        } else if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id); this.pending.delete(msg.id);
          if (msg.type === "pong") p.resolve(true);
          else if (msg.type === "result") msg.success ? p.resolve(msg.result) : p.reject(new Error(msg.error?.message || "Home Assistant: request failed"));
        }
      }
    });
    ws.addEventListener("close", onClose);
    // some undici versions (Node 22) fire only "error" when the handshake fails: treat it as closed
    // (and close() while connecting fires "error" again, synchronously: only once)
    ws.addEventListener("error", () => {
      if (closed) return;
      if (!authed && !this.wsError) this.wsError = `cannot reach the Home Assistant WebSocket at ${base}`;
      onClose();
      try { ws.close(); } catch {}
    });
  }

  // id'd request over the live socket
  request(msg, timeoutMs = this.timeoutMs) {
    const ws = this.ws;
    if (!ws || !this.live && msg.type !== "subscribe_events" && msg.type !== "get_states") return Promise.reject(new Error("Home Assistant WebSocket is not connected"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`Home Assistant did not answer ${msg.type} within ${timeoutMs / 1000} s`)); }, timeoutMs);
      t.unref?.();
      this.pending.set(id, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
      try { ws.send(JSON.stringify({ id, ...msg })); } catch (e) { this.pending.delete(id); clearTimeout(t); reject(e); }
    });
  }

  // `drop`: the connection's close handler. ws.close() on a socket whose peer
  // vanished (HA host gone, Wi-Fi dropped) only starts the closing handshake;
  // its "close" event can take minutes, and until then the cache would claim
  // to be live. So a dead socket is also dropped right away.
  async #onAuthed(gen, ws, drop) {
    try {
      await this.request({ type: "subscribe_events", event_type: "state_changed" });
      const list = await this.request({ type: "get_states" }, Math.max(this.timeoutMs, 15000));
      if (gen !== this.gen) return;
      this.live = true;
      this.pollOk = true;
      this.attempt = 0;
      this.wsError = this.pollError = null;
      clearTimeout(this.pollTimer); this.pollTimer = null;
      this.log?.info?.(`Home Assistant: live (WebSocket), ${Array.isArray(list) ? list.length : 0} entities`);
      if (Array.isArray(list)) this.#applyMany(list, { replace: true });
      this.#reachability();
      this.#keepalive(gen, ws, drop);
    } catch (e) {
      if (gen !== this.gen) return;
      this.wsError = `Home Assistant WebSocket: ${e.message}`;
      try { ws.close(); } catch {}
      drop();
    }
  }

  #keepalive(gen, ws, drop) {
    this.#timer(async () => {
      if (gen !== this.gen || this.ws !== ws) return;
      try { await this.request({ type: "ping" }, this.pongTimeoutMs); }
      catch {
        if (gen !== this.gen || this.ws !== ws) return;
        this.wsError = "Home Assistant stopped answering pings";
        try { ws.close(); } catch {}
        drop();
        return;
      }
      this.#keepalive(gen, ws, drop);
    }, this.pingMs);
  }

  #retry(gen) {
    if (gen !== this.gen || !this.running) return;
    const ms = this.backoffMs[Math.min(this.attempt, this.backoffMs.length - 1)];
    this.attempt++;
    this.#timer(() => { if (gen === this.gen && !this.ws) this.#connect(); }, ms);
  }

  // ---------- cache ----------

  #accept(cur, next) {
    if (!cur) return true;
    const a = Date.parse(cur.last_updated) || 0, b = Date.parse(next.last_updated) || 0;
    if (b > a) return true;
    if (b < a) return false;
    // same timestamp: an optimistic guess is kept until something newer comes,
    // but not forever
    if (cur._optimistic) return Date.now() - cur._optimistic > 30000;
    return JSON.stringify(cur) !== JSON.stringify(next);
  }

  #applyOne(id, st) {
    const changed = new Set();
    if (!st) { if (this.states.delete(id)) changed.add(id); }
    else if (this.#accept(this.states.get(id), st)) { this.states.set(id, st); changed.add(id); }
    if (changed.size) this.#emit(changed);
  }

  #applyMany(list, { replace = false } = {}) {
    const changed = new Set(), seen = new Set();
    for (const st of list) {
      if (!st || typeof st.entity_id !== "string") continue;
      seen.add(st.entity_id);
      if (this.#accept(this.states.get(st.entity_id), st)) { this.states.set(st.entity_id, st); changed.add(st.entity_id); }
    }
    if (replace) for (const id of [...this.states.keys()]) if (!seen.has(id)) { this.states.delete(id); changed.add(id); }
    if (changed.size) this.#emit(changed);
  }

  // Optimistic update after a command; the real state (event/poll) replaces it.
  // `ifUpdated`: only when the entity hasn't changed since (an event may
  // already have brought the real state).
  optimistic(id, fn, ifUpdated) {
    const cur = this.states.get(id);
    if (!cur) return;
    if (ifUpdated !== undefined && cur.last_updated !== ifUpdated) return;
    const next = { ...cur, attributes: { ...(cur.attributes || {}) } };
    fn(next);
    next._optimistic = Date.now();
    this.states.set(id, next);
    this.#emit(new Set([id]));
  }

  #emit(changed) { try { this.onChange(changed); } catch (e) { this.log?.error?.("HA change handler:", e); } }

  #reachability(force = false) {
    const r = this.reachable;
    if (r !== this.wasReachable || force) {
      this.wasReachable = r;
      try { this.onReachable(r); } catch (e) { this.log?.error?.("HA reachability handler:", e); }
    }
  }

  // Entity + device registry (for grouping, e.g. a Govee strip's segments).
  // Best effort: null when the socket isn't live or HA doesn't answer.
  async registry(maxAgeMs = 60000) {
    if (this.reg && Date.now() - this.reg.at < maxAgeMs) return this.reg;
    if (!this.live) return this.reg;
    try {
      const [ents, devs] = await Promise.all([
        this.request({ type: "config/entity_registry/list" }, 5000),
        this.request({ type: "config/device_registry/list" }, 5000).catch(() => []),
      ]);
      const entities = new Map(), devices = new Map();
      for (const e of Array.isArray(ents) ? ents : []) if (e && typeof e.entity_id === "string") entities.set(e.entity_id, { device_id: e.device_id || null, platform: e.platform || null });
      for (const d of Array.isArray(devs) ? devs : []) if (d && d.id) devices.set(d.id, { name: d.name || null, name_by_user: d.name_by_user || null, manufacturer: d.manufacturer || null, model: d.model || null });
      this.reg = { at: Date.now(), entities, devices };
    } catch (e) { this.log?.debug?.(`HA registry: ${e.message}`); }
    return this.reg;
  }
}
