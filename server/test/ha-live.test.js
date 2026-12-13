// HaLive against a fake WebSocket: a socket whose peer vanished (close() never
// completes) must stop counting as live as soon as a ping goes unanswered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HaLive } from "../lib/ha-live.js";
import { delay } from "./helpers.js";

// Answers auth/subscribe/get_states; pings only while `pong` is true; close()
// does nothing (a dead TCP peer: the closing handshake never finishes).
function fakeWs() {
  const sockets = [];
  class FakeWs {
    constructor(url) {
      this.url = url; this.l = {}; this.pong = true; this.closeCalls = 0;
      sockets.push(this);
      setTimeout(() => this.#emit("message", { data: JSON.stringify({ type: "auth_required" }) }), 1);
    }
    addEventListener(t, fn) { (this.l[t] ||= []).push(fn); }
    #emit(t, ev) { for (const fn of this.l[t] || []) fn(ev); }
    send(text) {
      const m = JSON.parse(text);
      const reply = o => setTimeout(() => this.#emit("message", { data: JSON.stringify(o) }), 1);
      if (m.type === "auth") reply({ type: "auth_ok" });
      else if (m.type === "subscribe_events") reply({ id: m.id, type: "result", success: true, result: null });
      else if (m.type === "get_states") reply({ id: m.id, type: "result", success: true, result: [{ entity_id: "switch.a", state: "on", attributes: {}, last_updated: "2025-01-01T00:00:00Z" }] });
      else if (m.type === "ping" && this.pong) reply({ id: m.id, type: "pong" });
    }
    close() { this.closeCalls++; }
  }
  return { FakeWs, sockets };
}

const until = async (fn, ms, what) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timed out: " + what); await delay(10); } };

test("a WebSocket that stops answering pings is dropped at once, even if close() hangs", async () => {
  const { FakeWs, sockets } = fakeWs();
  const live = new HaLive({
    config: () => ({ url: "http://127.0.0.1:1", token: "t" }), WebSocketImpl: FakeWs,
    pingMs: 50, pongTimeoutMs: 50, backoffMs: [5000], pollMs: 60000, timeoutMs: 1000,
  });
  // keep the REST poll out of it (nothing listens on port 1; it would only flip pollOk)
  live.start();
  try {
    await until(() => live.live, 2000, "live");
    sockets[0].pong = false;
    await until(() => !live.live, 500, "not live after an unanswered ping");
    assert.equal(sockets[0].closeCalls >= 1, true);
    assert.equal(live.ws, null);
  } finally { live.stop(); }
});
