#!/usr/bin/env node
// Glowsmith server: static web app, /api, /c/:id controller proxy,
// scheduler, Server-Sent Events. Node ≥ 20, no dependencies.
import { createApp } from "./lib/app.js";
import { createLogger } from "./lib/logger.js";

const log = createLogger();
process.on("unhandledRejection", e => log.error("unhandled rejection:", e));
process.on("uncaughtException", e => log.error("uncaught exception (kept running):", e));

const port = Number(process.env.PORT) || 8080;
const app = createApp({ log });

try {
  await app.listen(port);
} catch (e) {
  log.error(`cannot listen on port ${port}: ${e.message}`);
  process.exit(1);
}
log.info(`Glowsmith for WLED ${app.version} on http://0.0.0.0:${port}/ (data: ${app.options.dataDir}, TZ: ${Intl.DateTimeFormat().resolvedOptions().timeZone})`);

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);   // second signal: stop now
    stopping = true;
    log.info(`${sig}: shutting down`);
    const hard = setTimeout(() => { log.warn("shutdown took too long, exiting"); process.exit(1); }, 10000);
    hard.unref();
    try { await app.close(); } catch (e) { log.error("shutdown:", e); }
    process.exit(0);
  });
}
