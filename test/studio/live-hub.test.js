// The live view's frame path (www/js/live.js, live-hub.js, ui.js rafThrottle): a controller that keeps
// sending the same frame (a solid color) must not make the page redraw; a watcher that starts wanting
// frames gets the current one at once; a socket nobody wants closes after a grace period, not on every
// scroll; the card strips' painter runs at most ~15 times a second.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

globalThis.location ??= { href: "http://glowsmith.test/", protocol: "http:", host: "glowsmith.test" };
globalThis.document ??= { hidden: false, addEventListener() {}, removeEventListener() {}, querySelector() { return null; }, documentElement: {} };
const sockets = [];
globalThis.WebSocket = class FakeWebSocket {
  constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
  send(s) { this.sent.push(s); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  text(o) { this.onmessage?.({ data: JSON.stringify(o) }); }
  frame(bytes) { const b = new Uint8Array(2 + bytes.length); b[0] = 76; b[1] = 1; b.set(bytes, 2); this.onmessage?.({ data: b.buffer }); }
};
const { LiveLink, sameFrame } = await import("../../www/js/live.js");
const { watchLive } = await import("../../www/js/live-hub.js");
const { rafThrottle } = await import("../../www/js/ui.js");

const last = () => sockets[sockets.length - 1];
// a link whose socket is open and streaming (the controller said we're its only client)
function liveLink(cb) {
  const link = new LiveLink("ws://x/ws", cb);
  link.start(); const ws = last(); ws.open(); ws.text({ info: { ws: 1 } });
  return { link, ws };
}

test("sameFrame compares the bytes", () => {
  assert.equal(sameFrame(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), true);
  assert.equal(sameFrame(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), false);
  assert.equal(sameFrame(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2])), false);
  assert.equal(sameFrame(null, new Uint8Array([1])), false);
});

test("a frame identical to the last one is not handed out; a changed one is", () => {
  const got = [];
  const { link, ws } = liveLink({ onFrame: f => got.push([...f]) });
  assert.equal(link.mode, "live");
  ws.frame([255, 0, 0, 255, 0, 0]);
  for (let i = 0; i < 25; i++) ws.frame([255, 0, 0, 255, 0, 0]);   // a second of a solid red strip at 25 fps
  assert.equal(got.length, 1);
  ws.frame([0, 0, 255, 255, 0, 0]);
  assert.equal(got.length, 2);
  assert.deepEqual(got[1], [0, 0, 255, 255, 0, 0]);
  ws.frame([0, 0, 255, 255, 0, 0, 9, 9, 9]);                        // a longer frame counts as a change
  assert.equal(got.length, 3);
  link.stop();
});

test("after a reconnect the first frame is handed out even if it matches the old one", () => {
  const got = [];
  const { link, ws } = liveLink({ onFrame: f => got.push([...f]) });
  ws.frame([1, 2, 3]);
  assert.equal(got.length, 1);
  ws.onclose();                                   // the server closes the live view every few minutes
  link.connect();                                 // (the retry timer would do this)
  const ws2 = last(); assert.notEqual(ws2, ws); ws2.open(); ws2.text({ info: { ws: 1 } });
  ws2.frame([1, 2, 3]);
  assert.equal(got.length, 2);
  link.stop();
});

test("hub: a watcher that starts wanting frames gets the current frame straight away", () => {
  const a = [], b = [];
  const wa = watchLive("c_a", { onFrame: f => a.push([...f]) });
  wa.want(true);
  const ws = last(); ws.open(); ws.text({ info: { ws: 1 } });
  ws.frame([7, 7, 7]);
  assert.deepEqual(a, [[7, 7, 7]]);
  const wb = watchLive("c_a", { onFrame: f => b.push([...f]) });
  assert.deepEqual(b, []);
  wb.want(true);                                  // scrolled into view: the lights as they are now, not after they next change
  assert.deepEqual(b, [[7, 7, 7]]);
  wb.want(false); wb.want(true);
  assert.deepEqual(b, [[7, 7, 7], [7, 7, 7]]);
  assert.equal(sockets.filter(s => s.url.includes("c_a") && s.readyState === 1).length, 1);   // still one socket
  wa.close(); wb.close();
});

test("hub: the socket closes only after a grace period; wanting it again in time keeps it", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const w = watchLive("c_b", {});
  w.want(true);
  const ws = last(); ws.open(); ws.text({ info: { ws: 1 } });
  assert.equal(ws.readyState, 1);
  w.want(false);                                  // scrolled off the screen
  t.mock.timers.tick(500);
  assert.equal(ws.readyState, 1, "still open shortly after");
  w.want(true);                                   // back again
  t.mock.timers.tick(3000);
  assert.equal(ws.readyState, 1, "the socket was kept");
  assert.equal(last(), ws, "no reconnect");
  w.want(false);
  t.mock.timers.tick(3000);
  assert.equal(ws.readyState, 3, "closed once nobody wanted it for a while");
  assert.ok(ws.sent.includes('{"lv":false}'), "the controller was told to stop streaming");
  w.close();
  t.mock.timers.reset();
});

test("hub: closing the last watcher stops the socket at once", () => {
  const w = watchLive("c_c", {});
  w.want(true);
  const ws = last(); ws.open();
  w.close();
  assert.equal(ws.readyState, 3);
});

test("rafThrottle with a minimum spacing runs with the latest arguments, at most every minMs", async () => {
  globalThis.requestAnimationFrame = fn => setTimeout(() => fn(performance.now()), 4);
  const runs = [];
  const paint = rafThrottle(x => runs.push(x), 66);
  const t0 = performance.now();
  for (let i = 0; performance.now() - t0 < 300; i++) { paint(i); await new Promise(r => setTimeout(r, 3)); }
  await new Promise(r => setTimeout(r, 90));
  assert.ok(runs.length >= 3 && runs.length <= 6, `ran ${runs.length} times in ~300 ms (expected 4-5)`);
  const lastCall = runs[runs.length - 1];
  assert.ok(lastCall >= 60, `the last run used a late argument (${lastCall})`);
  delete globalThis.requestAnimationFrame;
});
