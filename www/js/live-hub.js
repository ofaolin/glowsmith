// One live-view WebSocket per controller, shared by everything on the page.
//
// WLED streams its live view to one client at a time, so a page must never
// open two sockets to the same controller (the dashboard's card strip and the
// layout view both show the same frames).
//
//   import { watchLive } from "./live-hub.js";
//   const w = watchLive(controllerId, { onFrame(rgb), onState(state, info), onMode(mode) });
//   w.want(true|false)   // this watcher needs frames now (visible, lights on…)
//   w.take()             // ask for the live view even if another device has it
//   w.close()            // done for good
//   w.mode, w.frame      // current mode ("idle"|"connecting"|"live"|"elsewhere"|"error"), last frame
//
// The socket runs while at least one watcher wants it, and a little longer (GRACE_MS) once
// none does: a card scrolled off the screen and back, or a quick tab switch, keeps its
// socket instead of reconnecting. A watcher that starts wanting frames gets the current
// one straight away (frames only arrive when the lights change: live.js).
import { LiveLink } from "./live.js";
import { wled } from "./api.js";

const GRACE_MS = 1500;
const hubs = new Map();     // id → { link, watchers:Set, frame, mode, running, stopTimer }

function hubFor(id) {
  let hub = hubs.get(id);
  if (hub) return hub;
  hub = { watchers: new Set(), frame: null, mode: "idle", running: false, stopTimer: 0 };
  hub.link = new LiveLink(wled(id).wsUrl(), {
    onFrame: f => { hub.frame = f; for (const w of hub.watchers) w.cb.onFrame?.(f); },
    onState: (s, info) => { for (const w of hub.watchers) w.cb.onState?.(s, info); },
    onMode: m => { hub.mode = m; if (m !== "live") hub.frame = null; for (const w of hub.watchers) w.cb.onMode?.(m); },
  });
  hubs.set(id, hub);
  return hub;
}
function stop(hub) { clearTimeout(hub.stopTimer); hub.stopTimer = 0; if (hub.running) { hub.running = false; hub.link.stop(); hub.frame = null; } }
function sync(id) {
  const hub = hubs.get(id); if (!hub) return;
  const want = [...hub.watchers].some(w => w.wanted);
  if (want) { clearTimeout(hub.stopTimer); hub.stopTimer = 0; if (!hub.running) { hub.running = true; hub.link.start(); } }
  else if (!hub.watchers.size) { stop(hub); hubs.delete(id); }
  else if (hub.running && !hub.stopTimer) hub.stopTimer = setTimeout(() => { hub.stopTimer = 0; if (![...hub.watchers].some(w => w.wanted)) stop(hub); }, GRACE_MS);
}

export function watchLive(id, cb = {}) {
  const hub = hubFor(id);
  const w = {
    cb, wanted: false,
    want(v) {
      v = !!v; if (v === w.wanted) return; w.wanted = v; sync(id);
      if (v && hub.frame && hub.mode === "live") w.cb.onFrame?.(hub.frame);   // the lights as they are now, without waiting for them to change
    },
    take() { hub.link.take(); },
    close() { hub.watchers.delete(w); w.wanted = false; sync(id); },
    get mode() { return hub.mode; },
    get frame() { return hub.frame; },
  };
  hub.watchers.add(w);
  return w;
}
