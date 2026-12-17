import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { startApp, fakeWled, request, api, deadPort, delay, tmpDir } from "./helpers.js";

let wled, studio;
const WWW = tmpDir();
fs.writeFileSync(path.join(WWW, "index.html"), "<!doctype html><title>t</title>" + "<p>hello</p>".repeat(200));
fs.writeFileSync(path.join(WWW, "manifest.webmanifest"), "{}");
fs.writeFileSync(path.join(WWW, "a.wasm"), Buffer.alloc(1000, 1));
fs.writeFileSync(path.join(WWW, "f.woff2"), Buffer.alloc(10, 1));
fs.mkdirSync(path.join(WWW, "js"));
fs.writeFileSync(path.join(WWW, "js", "x.js"), "export const x = 1;");
fs.writeFileSync(path.join(path.dirname(WWW), "secret-outside.txt"), "secret");

before(async () => {
  wled = await fakeWled().listen();
  studio = await startApp({ wwwDir: WWW });
});
after(async () => { await studio.close(); await wled.close(); });

test("health", async () => {
  const h = (await api(studio.base, "/api/health")).json();
  assert.equal(h.ok, true);
  assert.equal(typeof h.version, "string");
  assert.equal(typeof h.uptime, "number");
  assert.match(h.engine?.wled || "", /^\d+\.\d+/, "the WLED release the previews are built from (www/engine/version.json)");
  assert.equal(h.oldImage, undefined, "the glowsmith image doesn't ask to switch");
});

test("health: the copy published under the old image name says where to switch", async () => {
  const s = await startApp({ oldImage: "ghcr.io/ofaolin/wled-studio" });
  try {
    const h = (await api(s.base, "/api/health")).json();
    assert.equal(h.oldImage, "ghcr.io/ofaolin/wled-studio");
    assert.equal(h.image, "ghcr.io/ofaolin/glowsmith:latest");
  } finally { await s.close(); }
});

test("static: MIME types, ETag/304, cache headers, gzip", async () => {
  const r = await request(studio.base, "/");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /text\/html/);
  assert.equal(r.headers["cache-control"], "no-cache");
  const again = await request(studio.base, "/", { headers: { "if-none-match": r.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  const gz = await request(studio.base, "/index.html", { headers: { "accept-encoding": "gzip" } });
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.equal(zlib.gunzipSync(gz.body).toString(), r.text());
  const types = { "/manifest.webmanifest": /application\/manifest\+json/, "/a.wasm": /^application\/wasm$/, "/f.woff2": /^font\/woff2$/, "/js/x.js": /text\/javascript/ };
  for (const [p, re] of Object.entries(types)) assert.match((await request(studio.base, p)).headers["content-type"], re, p);
  assert.equal((await request(studio.base, "/js")).status, 301);
  assert.equal((await request(studio.base, "/nope.html")).status, 404);
});

test("static: no directory traversal", async () => {
  for (const p of ["/../secret-outside.txt", "/%2e%2e/secret-outside.txt", "/js/..%2f..%2fsecret-outside.txt", "/%2e%2e%5csecret-outside.txt", "/.hidden", "/index.html%00"]) {
    // raw request so the path isn't normalized by URL()
    const r = await new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port: studio.port, path: p, agent: false }, res => { let b = ""; res.on("data", c => b += c); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
      req.on("error", reject); req.end();
    });
    assert.notEqual(r.status, 200, p);
    assert.ok(!r.body.includes("secret"), p);
  }
});

test("/studio/ redirects to /", async () => {
  const r = await request(studio.base, "/studio/?x=1");
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, "/?x=1");
  assert.equal((await request(studio.base, "/studio")).headers.location, "/");
});

test("controllers: create, validate, update, reorder, delete", async () => {
  const bad = [{}, { name: "x" }, { name: "x", host: "http://a/b/c" }, { name: "x", host: "a b" }, { name: "", host: "1.2.3.4" },
    { name: "x", host: "1.2.3.4", color: "red" }, { name: "x", host: "1.2.3.4", outlet: { entity_id: "sensor.x" } },
    { name: "x", host: "1.2.3.4", outlet: { entity_id: "switch.x", offDelaySec: -1 } }, { name: "x", host: "1.2.3.4:99999" }];
  for (const b of bad) {
    const r = await api(studio.base, "/api/controllers", "POST", b);
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.equal(typeof r.json().error, "string");
  }
  const a = (await api(studio.base, "/api/controllers", "POST", { name: " A ", host: "http://WLED-A.local/" })).json();
  assert.equal(a.name, "A");
  assert.equal(a.host, "wled-a.local");
  assert.match(a.id, /^c_[a-z0-9]{4}$/);
  assert.match(a.color, /^#[0-9a-f]{6}$/);
  assert.equal(a.outlet, null);
  const b = (await api(studio.base, "/api/controllers", "POST", { name: "B", host: "10.0.0.2:8080", outlet: { entity_id: "switch.b" } })).json();
  assert.deepEqual(b.outlet, { entity_id: "switch.b", offDelaySec: 5, bootWaitSec: 30 });
  const p = await api(studio.base, `/api/controllers/${a.id}`, "PATCH", { name: "A2", color: "#AABBCC" });
  assert.equal(p.json().name, "A2");
  assert.equal(p.json().color, "#aabbcc");
  assert.equal(p.json().host, "wled-a.local");
  assert.equal((await api(studio.base, `/api/controllers/${a.id}`, "PATCH", { host: "" })).status, 400);
  assert.equal((await api(studio.base, `/api/controllers/c_none`, "PATCH", { name: "x" })).status, 404);
  const ro = (await api(studio.base, "/api/controllers/reorder", "POST", { ids: [b.id, a.id] })).json();
  assert.deepEqual(ro.controllers.map(c => c.id).slice(0, 2), [b.id, a.id]);
  assert.equal((await api(studio.base, "/api/controllers/reorder", "POST", { ids: "x" })).status, 400);
  // a schedule referencing b loses it when b is deleted
  const s = (await api(studio.base, "/api/schedules", "POST", { name: "S", controllers: [a.id, b.id], trigger: { type: "time", time: "10:00" }, action: { type: "brightness", bri: 10 } })).json();
  assert.equal((await api(studio.base, `/api/controllers/${b.id}`, "DELETE")).status, 200);
  assert.deepEqual((await api(studio.base, `/api/schedules/${s.id}`)).json().controllers, [a.id]);
  assert.equal((await api(studio.base, `/api/controllers/${b.id}`, "DELETE")).status, 404);
  assert.ok(!(await api(studio.base, "/api/controllers")).json().controllers.some(c => c.id === b.id));
  await api(studio.base, `/api/schedules/${s.id}`, "DELETE");
  await api(studio.base, `/api/controllers/${a.id}`, "DELETE");
});

test("bad requests never crash the server", async () => {
  const r1 = await request(studio.base, "/api/controllers", { method: "POST", body: "{nope", headers: { "content-type": "application/json" } });
  assert.equal(r1.status, 400);
  assert.match(r1.json().error, /not valid JSON/);
  const r2 = await request(studio.base, "/api/controllers", { method: "POST", body: Buffer.alloc(300 * 1024, 32), headers: { "content-type": "application/json" } });
  assert.equal(r2.status, 413);
  // same without a content-length (chunked)
  const r3 = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: studio.port, path: "/api/controllers", method: "POST", agent: false, headers: { "content-type": "application/json" } }, res => {
      let b = ""; res.on("data", c => b += c); res.on("end", () => resolve({ status: res.statusCode, body: b }));
    });
    req.on("error", reject);
    for (let i = 0; i < 10; i++) req.write(Buffer.alloc(64 * 1024, 32));
    req.end();
  });
  assert.equal(r3.status, 413, r3.body);
  assert.equal((await api(studio.base, "/api/nope")).status, 404);
  assert.equal((await api(studio.base, "/api/health", "DELETE")).status, 405);
  assert.equal((await api(studio.base, "/api/settings", "DELETE")).status, 405);
  assert.equal((await api(studio.base, "/api/controllers", "POST", [1, 2])).status, 400);
  assert.equal((await api(studio.base, "/api/controllers", "POST", "str")).status, 400);
  assert.equal((await api(studio.base, "/api/settings", "PUT", { location: { lat: 100, lon: 0 } })).status, 400);
  assert.equal((await api(studio.base, "/api/settings", "PUT", { ha: { url: "ftp://x" } })).status, 400);
  assert.equal((await api(studio.base, "/api/settings", "PUT", { ha: { url: "http://ha.local:8123" } })).status, 400, "token required first time");
  assert.equal((await api(studio.base, "/api/log?limit=abc")).status, 200);
  assert.equal((await api(studio.base, "/api/schedules/upcoming?days=-5")).status, 200);
  assert.equal((await api(studio.base, "/api/controllers/..%2f..%2f/status")).status, 404);
  // malformed HTTP
  const raw = await new Promise(resolve => {
    const net = http.request({ hostname: "127.0.0.1", port: studio.port, path: "/", agent: false });
    net.on("error", () => resolve("err"));
    net.on("socket", s => { s.write("GARBAGE \x00\x01 HTTP/9\r\n\r\n"); s.on("data", d => resolve(d.toString())); s.on("close", () => resolve("closed")); });
  });
  assert.ok(/400|closed|err/.test(raw));
  assert.equal((await api(studio.base, "/api/health")).status, 200);
});

test("settings: location set/clear", async () => {
  assert.deepEqual((await api(studio.base, "/api/settings", "PUT", { location: { lat: 40.7, lon: -74 } })).json().location, { lat: 40.7, lon: -74 });
  assert.equal((await api(studio.base, "/api/settings")).json().ha, null);
  assert.equal((await api(studio.base, "/api/settings", "PUT", { location: null })).json().location, null);
  const ents = await api(studio.base, "/api/ha/entities");
  assert.equal(ents.status, 409);
});

test("probe and discover", async () => {
  const ok = (await api(studio.base, "/api/probe", "POST", { host: wled.host })).json();
  assert.equal(ok.ok, true);
  assert.equal(ok.info.name, "Fake");
  assert.equal(ok.info.leds.count, 30);
  const port = await deadPort();
  const no = (await api(studio.base, "/api/probe", "POST", { host: "127.0.0.1:" + port })).json();
  assert.equal(no.ok, false);
  assert.match(no.error, /unreachable/);
  assert.equal((await api(studio.base, "/api/probe", "POST", { host: "" })).status, 400);
  assert.deepEqual((await api(studio.base, "/api/discover")).json(), { found: [] });
});

test("schedules: CRUD, run now, upcoming, log", async () => {
  const c = (await api(studio.base, "/api/controllers", "POST", { name: "W", host: wled.host })).json();
  const bad = await api(studio.base, "/api/schedules", "POST", { name: "x", controllers: ["c_zzzz"], trigger: { type: "time", time: "10:00" }, action: { type: "preset", ps: 1 } });
  assert.equal(bad.status, 400);
  const s = await api(studio.base, "/api/schedules", "POST", { name: "Dusk", controllers: [c.id], trigger: { type: "time", time: "18:00", days: [1, 2] }, season: { from: "11-01", to: "01-31" }, action: { type: "state", state: { on: true, bri: 77 } } });
  assert.equal(s.status, 201);
  const sid = s.json().id;
  const patched = (await api(studio.base, `/api/schedules/${sid}`, "PATCH", { enabled: false })).json();
  assert.equal(patched.enabled, false);
  assert.equal(patched.name, "Dusk");
  assert.equal((await api(studio.base, `/api/schedules/${sid}`, "PATCH", { trigger: { type: "time", time: "99:99" } })).status, 400);
  const run = (await api(studio.base, `/api/schedules/${sid}/run`, "POST")).json();
  assert.equal(run.ok, true, run.detail);
  assert.equal(wled.st.state.bri, 77);
  assert.equal(run.schedule.lastRun.ok, true);
  await api(studio.base, `/api/schedules/${sid}`, "PATCH", { enabled: true, trigger: { type: "time", time: "18:00" }, season: null });
  const up = (await api(studio.base, "/api/schedules/upcoming?days=3")).json().next;
  assert.equal(up.filter(n => n.scheduleId === sid).length, 3);
  const log = (await api(studio.base, "/api/log?limit=5")).json().entries;
  assert.ok(log.some(e => e.kind === "schedule" && e.scheduleId === sid && e.ok));
  assert.equal((await api(studio.base, `/api/schedules/${sid}`, "DELETE")).status, 200);
  assert.equal((await api(studio.base, `/api/schedules/${sid}/run`, "POST")).status, 404);
  await api(studio.base, `/api/controllers/${c.id}`, "DELETE");
});

test("layouts: CRUD, summary list, validation, 15 MB limit", async () => {
  const layout = { name: "House", canvas: { w: 1600, h: 900 }, background: { src: "data:image/jpeg;base64," + "A".repeat(2 * 1024 * 1024), x: 0, y: 0, w: 1600, h: 900, opacity: 0.5 },
    runs: [{ id: "r1", name: "Roof", controllerId: "c_aaaa", start: 0, count: 150, shape: "path", points: [[0, 0], [100, 0]], bulbs: null, skip: [], bulbSize: 10, extra: "kept" }],
    sections: [{ id: "s1", name: "Left", color: "#ff0000", controllerId: "c_bbbb", ranges: [[0, 50]] }] };
  const created = await api(studio.base, "/api/layouts", "POST", layout);
  assert.equal(created.status, 201);
  const lid = created.json().id;
  assert.ok(created.json().updatedAt);
  const list = (await api(studio.base, "/api/layouts")).json().layouts;
  assert.deepEqual(list.find(l => l.id === lid).controllers.sort(), ["c_aaaa", "c_bbbb"]);
  assert.ok(!JSON.stringify(list).includes("base64"), "list is a summary");
  const got = (await api(studio.base, `/api/layouts/${lid}`)).json();
  assert.equal(got.runs[0].extra, "kept");
  assert.equal(got.background.src.length, layout.background.src.length);
  const put = (await api(studio.base, `/api/layouts/${lid}`, "PUT", { ...layout, name: "House 2", background: null })).json();
  assert.equal(put.name, "House 2");
  assert.equal(put.id, lid);
  for (const b of [{ name: "" }, { name: "x", canvas: { w: -1, h: 1 } }, { name: "x", runs: [{ points: [[0, "a"]] }] }, { name: "x", runs: [{ count: -1 }] },
    { name: "x", sections: [{ ranges: [[5, 1]] }] }, { name: "x", background: { src: "javascript:alert(1)" } }, { name: "x", runs: {} }]) {
    assert.equal((await api(studio.base, "/api/layouts", "POST", b)).status, 400, JSON.stringify(b));
  }
  const huge = await request(studio.base, "/api/layouts", { method: "POST", body: Buffer.alloc(16 * 1024 * 1024, 32), headers: { "content-type": "application/json" } });
  assert.equal(huge.status, 413);
  assert.equal((await api(studio.base, `/api/layouts/${lid}`, "DELETE")).status, 200);
  assert.equal((await api(studio.base, `/api/layouts/${lid}`)).status, 404);
});

test("SSE: hello, events on changes, ping, cleanup on disconnect", async () => {
  const s = await startApp({ pingMs: 200 });
  try {
    const got = [];
    let buf = "";
    const req = http.request({ hostname: "127.0.0.1", port: s.port, path: "/api/events", agent: false }, res => {
      assert.match(res.headers["content-type"], /text\/event-stream/);
      res.setEncoding("utf8");
      res.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n\n")) >= 0) { const block = buf.slice(0, i); buf = buf.slice(i + 2); const ev = /^event: (.*)$/m.exec(block)?.[1]; const data = /^data: (.*)$/m.exec(block)?.[1]; if (ev) got.push({ ev, data: JSON.parse(data) }); } });
    });
    req.on("error", () => {});
    req.end();
    const until = async f => { for (let i = 0; i < 200 && !f(); i++) await delay(10); return f(); };
    assert.ok(await until(() => got.some(g => g.ev === "hello")));
    assert.equal(s.app.sse.size, 1);
    await api(s.base, "/api/controllers", "POST", { name: "X", host: "1.2.3.4" });
    assert.ok(await until(() => got.some(g => g.ev === "controllers" && g.data.controllers.length === 1)));
    await api(s.base, "/api/layouts", "POST", { name: "L" });
    assert.ok(await until(() => got.some(g => g.ev === "layouts")));
    assert.ok(await until(() => got.some(g => g.ev === "log")));
    assert.ok(await until(() => got.some(g => g.ev === "ping")));
    req.destroy();
    assert.ok(await until(() => s.app.sse.size === 0), "client removed");
  } finally { await s.close(); }
});

test("environment seeding: WLED_HOST and HA_URL/HA_TOKEN (first start only)", async () => {
  const dataDir = tmpDir();
  const env = { WLED_HOST: "192.168.1.50", HA_URL: "http://ha.local:8123/", HA_TOKEN: "tok" };
  const a = await startApp({ dataDir, env });
  const list = (await api(a.base, "/api/controllers")).json().controllers;
  assert.deepEqual(list.map(c => [c.name, c.host]), [["WLED", "192.168.1.50"]]);
  assert.deepEqual((await api(a.base, "/api/settings")).json().ha, { url: "http://ha.local:8123", tokenSet: true });
  await api(a.base, `/api/controllers/${list[0].id}`, "DELETE");
  await a.close();
  const b = await startApp({ dataDir, env });
  assert.equal((await api(b.base, "/api/controllers")).json().controllers.length, 0, "not re-seeded after the user deleted it");
  await b.close();
});

test("a corrupt data file is reported and never overwritten", async () => {
  const dataDir = tmpDir();
  fs.writeFileSync(path.join(dataDir, "controllers.json"), "{broken");
  const s = await startApp({ dataDir });
  try {
    const h = (await api(s.base, "/api/health")).json();
    assert.ok(h.warnings?.some(w => /controllers\.json/.test(w)));
    const r = await api(s.base, "/api/controllers", "POST", { name: "x", host: "1.2.3.4" });
    assert.equal(r.status, 500);
    assert.match(r.json().error, /refusing to overwrite/);
    assert.equal(fs.readFileSync(path.join(dataDir, "controllers.json"), "utf8"), "{broken");
  } finally { await s.close(); }
});
