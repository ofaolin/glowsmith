// Glowsmith — the server's event stream (/api/events), shared by every tab of this browser.
//
// A SharedWorker started by js/sse.js. It owns ONE EventSource for all tabs:
// HTTP/1.1 browsers allow only 6 connections per host, so an EventSource per
// tab would stop the 7th tab from loading at all.
//
// Tab → worker: { t: "hi", names, visible } (also re-sent to re-join), { t: "names", names },
//               { t: "vis", visible }, { t: "ping" }, { t: "reconnect" }, { t: "bye" }
// Worker → tab: { t: "state", s: "connecting"|"open"|"closed" }, { t: "ev", n: name, d: rawData }, { t: "nosse" }
"use strict";
const URL_ = "/api/events";
const HIDDEN_CLOSE_MS = 60000, PORT_TIMEOUT_MS = 150000;
const ports = new Map();                 // port → { visible, seen, hiddenAt }
const names = new Set(["hello", "ping"]);
let es = null, state = "closed", retry = 0, retryTimer = 0, idleTimer = 0, lastHello = null;

const send = (p, m) => { try { p.postMessage(m); } catch { ports.delete(p); } };
const bcast = m => { for (const p of [...ports.keys()]) send(p, m); };
function setState(s) { if (s === state) return; state = s; bcast({ t: "state", s }); }

function attach(name) {
  if (!es || es._names.has(name)) return;
  es._names.add(name);
  es.addEventListener(name, ev => { if (name === "hello") lastHello = ev.data; bcast({ t: "ev", n: name, d: ev.data }); });
}
function open() {
  if (es) return;
  clearTimeout(retryTimer);
  setState("connecting");
  const src = new EventSource(URL_);
  src._names = new Set();
  es = src;
  for (const n of names) attach(n);
  src.onopen = () => { if (es !== src) return; retry = 0; setState("open"); };
  src.onerror = () => {
    if (es !== src) return;
    if (src.readyState === 2) { es = null; lastHello = null; schedule(); } else setState("connecting");
  };
}
function schedule() {
  setState("closed");
  clearTimeout(retryTimer);
  const ms = Math.min(30000, 1000 * 2 ** Math.min(retry++, 5)) * (0.75 + Math.random() * 0.5);
  retryTimer = setTimeout(() => { if (anyVisible()) open(); }, ms);
}
function close() { clearTimeout(retryTimer); if (es) { es.close(); es = null; } lastHello = null; setState("closed"); }
const anyVisible = () => [...ports.values()].some(x => x.visible);

// every tab hidden for a minute (or gone): let the connection go; reopen when one is visible again
function syncIdle() {
  if (anyVisible()) { clearTimeout(idleTimer); idleTimer = 0; if (!es) { retry = 0; open(); } }
  else if (!idleTimer && (es || state !== "closed")) idleTimer = setTimeout(() => { idleTimer = 0; if (!anyVisible()) close(); }, HIDDEN_CLOSE_MS);
}

function join(p, visible) {
  const known = ports.get(p), now = Date.now();
  const wasAway = !known || (!known.visible && known.hiddenAt && now - known.hiddenAt > HIDDEN_CLOSE_MS);
  ports.set(p, { visible, seen: now, hiddenAt: visible ? 0 : known?.hiddenAt || now });
  send(p, { t: "state", s: state });
  // a tab that (re)joins an open stream gets a hello, like a fresh connection: pages refetch on it
  if (wasAway && state === "open" && lastHello != null) send(p, { t: "ev", n: "hello", d: lastHello });
  syncIdle();
}

self.onconnect = e => {
  const p = e.ports[0];
  if (typeof EventSource === "undefined") { send(p, { t: "nosse" }); return; }
  p.onmessage = ev => {
    const m = ev.data || {};
    const cur = ports.get(p);
    if (cur) cur.seen = Date.now();
    switch (m.t) {
      case "hi": for (const n of m.names || []) { names.add(n); attach(n); } join(p, !!m.visible); break;
      case "names": for (const n of m.names || []) { names.add(n); attach(n); } if (!cur) join(p, true); break;
      case "vis": join(p, !!m.visible); break;
      case "ping": if (!cur) join(p, !!m.visible); break;
      case "reconnect": close(); retry = 0; if (!cur) join(p, true); else { open(); } break;
      case "bye": ports.delete(p); syncIdle(); break;
    }
  };
  p.start();
};

// tabs that went away without saying bye (crashed, killed): forget them
setInterval(() => {
  const now = Date.now();
  for (const [p, x] of ports) if (now - x.seen > PORT_TIMEOUT_MS) ports.delete(p);
  syncIdle();
}, 30000);
