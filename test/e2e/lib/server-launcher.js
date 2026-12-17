#!/usr/bin/env node
// Starts the real studio server (server/lib/app.js, exactly what server/index.js
// runs) with a few timings shortened for tests, plus a small debug endpoint the
// tests read (memory, sockets, queues). Test-only.
//
//   PORT, DATA_DIR            as for server/index.js
//   E2E_DEBUG_PORT            debug HTTP port (GET /  → JSON)
//   E2E_TICK_MS               scheduler tick (default 1000)
//   E2E_HA_POLL_MS            Home Assistant outlet poll (default 3000)
//   E2E_POLL_MS / E2E_ACTIVE_POLL_MS   controller polls (default: production 10000 / 5000)
import http from "node:http";
import { createApp } from "../../../server/lib/app.js";
import { createLogger } from "../../../server/lib/logger.js";

const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== "" ? Number(env[k]) : d);
const log = createLogger();
process.on("unhandledRejection", e => log.error("unhandled rejection:", e));
process.on("uncaughtException", e => log.error("uncaught exception (kept running):", e));

// a fake music world (Wikimedia Commons, the Internet Archive, Openverse, a Plex server: server/test/music-fakes.js):
// tests never reach the internet. The Plex server is http://plex.test:32400, token "plex-token".
import { FAKE, fakeMusicFetch } from "../../../server/test/music-fakes.js";

// separating instruments on the server: the model isn't downloaded in tests (~300 MB) nor run; a fake answers
// for the timeline tests' 48 s song (a voice, a kick on every beat at 120 bpm, bass on the off-beats)
const stemsRunner = async ({ pcm, channels }, onProgress, signal) => {
  const sec = pcm.byteLength / 2 / channels / 44100, chunks = Math.max(1, Math.ceil(sec / 5.85)), steps = Math.ceil(sec * 20);
  onProgress({ phase: "loading" });
  for (let k = 1; k <= chunks; k++) {
    await new Promise(r => setTimeout(r, 150));
    if (signal.aborted) throw Object.assign(new Error("Cancelled"), { name: "AbortError" });
    onProgress({ phase: "separate", done: k, total: chunks, etaMs: (chunks - k) * 150 });
  }
  onProgress({ phase: "listen" });
  const lvl = f => Buffer.from(Uint8Array.from({ length: steps }, (_, i) => f(i))).toString("base64");
  const every = (ms, from = 0) => Array.from({ length: Math.floor((sec * 1000 - from) / ms) }, (_, i) => from + i * ms);
  return { present: ["vocals", "drums"], stems: { stepMs: 50, level: { vocals: lvl(i => (i % 40 < 32 ? 200 : 0)), drums: lvl(i => (i % 10 < 2 ? 255 : 40)) },
    pitch: lvl(i => 55 + (Math.floor(i / 40) % 8)), pitchRange: [55, 62] }, hits: { kick: every(500), snare: every(1000, 500), hat: [], vocal: every(2000) } };
};

const app = createApp({
  stemsRunner, stemsAssets: [],      // nothing to fetch: the fake runs instead
  stemsTotalMem: 16 * 1024 ** 3,
  log,
  musicApi: FAKE.openverse, musicCommonsApi: FAKE.commons, musicArchive: FAKE.archive,
  musicFetch: fakeMusicFetch(),
  tickMs: num("E2E_TICK_MS", 1000),
  haPollMs: num("E2E_HA_POLL_MS", 3000),
  pollMs: num("E2E_POLL_MS", 10000),
  activePollMs: num("E2E_ACTIVE_POLL_MS", 5000),
  discover: async () => [],          // no mDNS on the test machine's network
});
const port = await app.listen(Number(env.PORT) || 0);
log.info(`e2e studio server on http://127.0.0.1:${port}/ (data ${app.options.dataDir})`);

const debugPort = Number(env.E2E_DEBUG_PORT) || 0;
const dbg = http.createServer((req, res) => {
  if (req.url === "/gc" && global.gc) global.gc();
  app.server.getConnections((err, connections) => {
    const m = process.memoryUsage();
    const links = {};
    for (const [id, l] of app.controllers.links) links[id] = { queued: l.queue.length, busy: l.queue.busy, inflight: l.inflight, ws: l.wsSockets.size };
    const body = JSON.stringify({
      pid: process.pid, uptime: process.uptime(),
      rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external,
      connections: err ? null : connections, sse: app.sse.size,
      handles: process._getActiveHandles?.().length ?? null,
      links,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
});
dbg.listen(debugPort, "127.0.0.1");

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    setTimeout(() => process.exit(1), 8000).unref();
    dbg.close();
    try { await app.close(1500); } catch (e) { log.error("shutdown:", e); }
    process.exit(0);
  });
}
