// WLED Studio — server events (/api/events), ONE connection per browser, shared by all tabs.
//
//   import { subscribe, onConnection, connectionState } from "./sse.js";
//   const off = subscribe("status", status => …);   // returns an unsubscribe function
//   onConnection(state => …)  // "connecting" | "open" | "closed"; called now and on change
//   reconnect()               // force a reconnect now (e.g. a "Retry" button)
//
// Events (docs/ARCHITECTURE.md): status, controllers, schedules, layouts, log, hello, ping.
// Data is JSON-parsed before it reaches listeners.
//
// Why shared: HTTP/1.1 browsers allow 6 connections per host, and an
// EventSource holds one for as long as the page is open, so with one per tab
// the 7th tab wouldn't load at all. Transports, best first:
//   1. a SharedWorker (js/sse-worker.js) owns the EventSource and fans events out;
//   2. no SharedWorker (e.g. Chrome on Android): the tabs elect a leader with
//      the Web Locks API; the leader holds the EventSource and relays events
//      over a BroadcastChannel;
//   3. neither: this tab's own EventSource.
// Reconnects with backoff; the connection is let go after a minute with every
// tab hidden, and reopened when one is visible again (each reopen fires
// "hello" again, so pages refetch).

const URL_ = "/api/events";
const listeners = new Map();        // event name → Set<fn>
const connListeners = new Set();
let state = "closed", transport = null;

function setState(s) { if (s === state) return; state = s; for (const fn of connListeners) safe(fn, s); }
function safe(fn, arg) { try { fn(arg); } catch (e) { console.warn("sse listener failed", e); } }
function deliver(name, raw) {
  const fns = listeners.get(name); if (!fns?.size) return;
  let data = raw; try { data = JSON.parse(raw); } catch {}
  for (const fn of fns) safe(fn, data);
}
const visibleNow = () => typeof document === "undefined" || !document.hidden;

/* ------------------------------------------------------------------ 3. own EventSource */
// Also what the leader tab runs in transport 2 (with `relay` posting every event to the others).
function directHub({ onEvent = deliver, onState = setState } = {}) {
  let es = null, retry = 0, retryTimer = 0, hideTimer = 0;
  const names = new Set(["hello", "ping"]);
  const attach = name => {
    if (!es || es._names.has(name)) return;
    es._names.add(name);
    es.addEventListener(name, ev => onEvent(name, ev.data));
  };
  function open() {
    if (es || typeof EventSource === "undefined") return;
    clearTimeout(retryTimer);
    onState("connecting");
    const src = new EventSource(URL_);
    src._names = new Set();
    es = src;
    for (const n of names) attach(n);
    src.onopen = () => { if (es !== src) return; retry = 0; onState("open"); };
    src.onerror = () => {
      if (es !== src) return;
      // the browser retries on its own while CONNECTING; if it gave up, start over with backoff
      if (src.readyState === EventSource.CLOSED) { es = null; schedule(); } else onState("connecting");
    };
  }
  function schedule() {
    onState("closed");
    clearTimeout(retryTimer);
    const ms = Math.min(30000, 1000 * 2 ** Math.min(retry++, 5)) * (0.75 + Math.random() * 0.5);
    retryTimer = setTimeout(() => { if (hub.wantOpen()) open(); }, ms);
  }
  function close() { clearTimeout(retryTimer); if (es) { es.close(); es = null; } onState("closed"); }
  const hub = {
    wantOpen: visibleNow,
    names(list) { for (const n of list) { names.add(n); attach(n); } },
    /** some tab is visible (true) or none is (false): close after a minute of nobody looking */
    visible(v) {
      clearTimeout(hideTimer);
      if (v) { if (!es) { retry = 0; open(); } }
      else hideTimer = setTimeout(close, 60000);
    },
    reconnect() { close(); retry = 0; open(); },
    close,
    get open() { return !!es; },
  };
  return hub;
}

/* ------------------------------------------------------------------ 1. SharedWorker */
function sharedTransport() {
  if (typeof SharedWorker === "undefined") return null;
  let w;
  try { w = new SharedWorker(new URL("./sse-worker.js", import.meta.url), { name: "wled-studio-events" }); }
  catch { return null; }
  const port = w.port;
  let fellBack = false, pinger = 0;
  const t = {
    names: list => port.postMessage({ t: "names", names: list }),
    visible: v => port.postMessage({ t: "vis", visible: v }),
    reconnect: () => port.postMessage({ t: "reconnect" }),
    // leaving (maybe into the back/forward cache): the worker may be gone by the time this
    // page comes back, so a restored page starts over with a fresh connection (see pageshow)
    bye: () => { t.stale = true; clearInterval(pinger); try { port.postMessage({ t: "bye" }); port.close(); } catch {} },
    rejoin: () => port.postMessage({ t: "hi", names: [...listeners.keys()], visible: visibleNow() }),
    stale: false,
  };
  port.onmessage = ev => {
    const m = ev.data || {};
    if (m.t === "ev") deliver(m.n, m.d);
    else if (m.t === "state") setState(m.s);
    else if (m.t === "nosse" && !fellBack) { fellBack = true; transport = lockTransport() || directTransport(); transport.rejoin(); }
  };
  w.onerror = () => { if (!fellBack) { fellBack = true; transport = lockTransport() || directTransport(); transport.rejoin(); } };
  port.start();
  pinger = setInterval(() => port.postMessage({ t: "ping", visible: visibleNow() }), 20000);
  return t;
}

/* ------------------------------------------------------------------ 2. leader tab + BroadcastChannel */
function lockTransport() {
  if (typeof BroadcastChannel === "undefined" || !navigator.locks?.request) return null;
  const ch = new BroadcastChannel("wled-studio-events");
  const me = Math.random().toString(36).slice(2);
  const seen = new Map();          // follower id → last time it said it's visible (leader only)
  let hub = null, release = null, leaderState = "closed", lastHello = null, pending = false;
  const lead = () => hub !== null;
  const othersVisible = () => { const now = Date.now(); for (const at of seen.values()) if (now - at < 45000) return true; return false; };
  const anyVisible = () => visibleNow() || othersVisible();

  ch.onmessage = ev => {
    const m = ev.data || {};
    if (lead()) {
      if (m.t === "names") hub.names(m.names || []);
      if (m.t === "vis" || m.t === "hi") { if (m.visible) seen.set(m.id, Date.now()); else seen.delete(m.id); hub.visible(anyVisible()); }
      if (m.t === "hi") {
        ch.postMessage({ t: "state", s: leaderState, to: m.id });
        if (leaderState === "open" && lastHello != null) ch.postMessage({ t: "ev", n: "hello", d: lastHello, to: m.id });   // like a fresh connection
      }
      if (m.t === "bye") { seen.delete(m.id); hub.visible(anyVisible()); }
      if (m.t === "reconnect") hub.reconnect();
    } else {
      if (m.t === "ev" && (!m.to || m.to === me)) deliver(m.n, m.d);
      else if (m.t === "state" && (!m.to || m.to === me)) setState(m.s);
    }
  };
  // wait to become the leader; then hold the connection until this page goes away
  const requestLead = () => { if (pending || lead()) return; pending = true; navigator.locks.request("wled-studio-events", () => new Promise(res => {
    release = res;
    hub = directHub({
      onEvent: (n, d) => { if (n === "hello") lastHello = d; deliver(n, d); ch.postMessage({ t: "ev", n, d }); },
      onState: s => { leaderState = s; if (s !== "open") lastHello = null; setState(s); ch.postMessage({ t: "state", s }); },
    });
    hub.wantOpen = anyVisible;
    hub.names([...listeners.keys()]);
    ch.postMessage({ t: "leader" });
    hub.visible(anyVisible());
  })).catch(() => {}).finally(() => { pending = false; }); };
  requestLead();
  setInterval(() => { if (!lead() && visibleNow()) ch.postMessage({ t: "vis", id: me, visible: true }); }, 20000);
  const post = m => { try { ch.postMessage({ ...m, id: me }); } catch {} };
  return {
    names: list => lead() ? hub.names(list) : post({ t: "names", names: list }),
    visible: v => lead() ? hub.visible(anyVisible()) : post({ t: "vis", visible: v }),
    reconnect: () => lead() ? hub.reconnect() : post({ t: "reconnect" }),
    bye: () => { if (lead()) { hub.close(); release?.(); hub = null; } else post({ t: "bye" }); },
    rejoin: () => { requestLead(); if (lead()) hub.visible(anyVisible()); else { setState("connecting"); post({ t: "hi", visible: visibleNow() }); post({ t: "names", names: [...listeners.keys()] }); } },
  };
}

/* ------------------------------------------------------------------ 3. this tab only */
function directTransport() {
  const hub = directHub();
  return { names: l => hub.names(l), visible: v => hub.visible(v), reconnect: () => hub.reconnect(), bye: () => hub.close(), rejoin: () => { hub.names([...listeners.keys()]); hub.visible(visibleNow()); } };
}

function start() {
  if (transport || typeof window === "undefined") return;
  transport = sharedTransport() || lockTransport() || directTransport();
  transport.rejoin();
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => transport?.visible(visibleNow()));
  addEventListener("pagehide", () => { transport?.bye(); });
  addEventListener("pageshow", e => {
    if (!e.persisted || !transport) return;
    if (transport.stale) { transport = null; start(); } else transport.rejoin();
  });
}

export function subscribe(name, fn) {
  if (!listeners.has(name)) listeners.set(name, new Set());
  const isNew = !listeners.get(name).size;
  listeners.get(name).add(fn);
  start();
  if (isNew) transport.names([name]);
  return () => listeners.get(name)?.delete(fn);
}
export function onConnection(fn) { connListeners.add(fn); start(); safe(fn, state); return () => connListeners.delete(fn); }
export function connectionState() { return state; }
/** force a reconnect now (e.g. a "Retry" button) */
export function reconnect() { start(); transport.reconnect(); }
