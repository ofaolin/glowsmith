// The listen page alone on its own port (LISTEN_PORT): what a tunnel publishes to the internet.
// Only the page, its files and the two listen calls are there; the rest of the app isn't.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startApp, request } from "./helpers.js";

test("the listen port serves the listen page and nothing else", async t => {
  const s = await startApp({ listenPort: 0 });
  t.after(() => s.close());
  const port = s.app.listenServer.address().port, base = `http://127.0.0.1:${port}`;
  // the page (at / too), its files, the listen API
  let r = await request(base, "/");
  assert.equal(r.status, 200);
  assert.match(r.text(), /Listen to the show/);
  const csp = r.headers["content-security-policy"];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/, "the inline theme script by hash, not unsafe-inline");
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  for (const p of ["/listen.html", "/js/listen.js", "/js/show-sync.js", "/css/pages.css", "/anvil.svg", "/fonts/silkscreen-400.woff2", "/favicon.svg?v=3"]) assert.equal((await request(base, p)).status, 200, p);
  r = await request(base, "/api/listen");
  assert.equal(r.status, 200);
  assert.equal(r.json().state, "idle");
  assert.equal((await request(base, "/api/listen/audio/sh_nope")).status, 404);
  // nothing else: the app, its API, the controllers, other files, tricks with the path
  for (const p of ["/index.html", "/shows.html", "/settings.html", "/js/api.js", "/js/shows.js", "/api/shows", "/api/settings", "/api/controllers", "/api/events", "/api/player",
    "/c/c_x/json", "/js/../index.html", "/%2e%2e/index.html", "/api/listen/../shows", "/api/listen/audio/../../settings", "/api//listen", "/API/listen", "/listen.html/../index.html", "/sw.js"]) {
    assert.equal((await request(base, p)).status, 404, p);
  }
  // reading only
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal((await request(base, "/api/listen", { method, body: method === "DELETE" ? undefined : "{}" })).status, 405, method);
  // the main port is unchanged
  assert.equal((await request(s.base, "/api/shows")).status, 200);
});

test("no listen port unless asked for", async t => {
  const s = await startApp({});
  t.after(() => s.close());
  assert.equal(s.app.listenServer, null);
});

test("the listen port: LISTEN_PROXY and LISTEN_MAX_CONNECTIONS from the environment, with their defaults", async t => {
  const s = await startApp({ listenPort: 0, env: { LISTEN_PROXY: "Cloudflare", LISTEN_MAX_CONNECTIONS: "40" } });
  t.after(() => s.close());
  assert.equal(s.app.options.listenProxy, "cloudflare");
  assert.equal(s.app.listenServer.maxConnections, 40);
  const d = await startApp({ listenPort: 0 });
  t.after(() => d.close());
  assert.equal(d.app.options.listenProxy, null);
  assert.equal(d.app.listenServer.maxConnections, 256);
});
