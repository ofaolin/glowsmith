import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { startApp, fakeWled, request, api, deadPort, delay } from "./helpers.js";

let wled, studio, id;
const LINK = { headerTimeoutMs: 800, slowHeaderTimeoutMs: 1500, idleTimeoutMs: 500, queueWaitMs: 4000, maxQueue: 60, dialTimeoutMs: 400 };

before(async () => {
  wled = await fakeWled().listen();
  studio = await startApp({ linkOptions: LINK });
  id = (await api(studio.base, "/api/controllers", "POST", { name: "Fake", host: wled.host })).json().id;
});
after(async () => { await studio.close(); await wled.close(); });

const reset = () => { wled.st.requests.length = 0; wled.st.maxActive = 0; wled.st.hang = false; };

test("passes path, query, method and status through; rewrites Host; no keep-alive", async () => {
  reset();
  const r = await request(studio.base, `/c/${id}/some/path?x=1&y=%20`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json(), { path: "/some/path", query: "?x=1&y=%20" });
  assert.equal(wled.st.requests[0].headers.host, wled.host);
  assert.equal(wled.st.requests[0].headers.connection, "close");
  assert.equal((await request(studio.base, `/c/${id}/status/404`)).status, 404);
  const redirect = await request(studio.base, `/c/${id}`);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, `/c/${id}/`);
  const unknown = await request(studio.base, `/c/c_nope/json`);
  assert.equal(unknown.status, 404);
  assert.match(unknown.json().error, /no such controller/);
});

test("20 concurrent requests reach the controller one at a time, all succeed", async () => {
  reset();
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    i % 2 ? request(studio.base, `/c/${id}/json/state`, { method: "POST", body: JSON.stringify({ bri: i }), headers: { "content-type": "application/json" } })
      : request(studio.base, `/c/${id}/json/si`)));
  assert.ok(rs.every(r => r.status === 200), rs.map(r => r.status).join());
  assert.equal(wled.st.requests.length, 20);
  assert.equal(wled.st.maxActive, 1);
});

test("1 MB multipart upload arrives byte-exact (with and without content-length)", async () => {
  reset();
  const payload = crypto.randomBytes(1024 * 1024);
  const boundary = "----glowsmith" + crypto.randomBytes(8).toString("hex");
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="data"; filename="/presets.json"\r\nContent-Type: application/json\r\n\r\n`),
    payload,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const sha = crypto.createHash("sha256").update(body).digest("hex");
  const r = await request(studio.base, `/c/${id}/upload`, { method: "POST", body, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": body.length } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json(), { len: body.length, sha });
  assert.equal(wled.st.uploads.at(-1).type, `multipart/form-data; boundary=${boundary}`);
  // chunked (no content-length)
  const chunked = await new Promise((resolve, reject) => {
    const u = new URL(`/c/${id}/upload`, studio.base);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", agent: false, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } }, res => {
      const c = []; res.on("data", d => c.push(d)); res.on("end", () => resolve(JSON.parse(Buffer.concat(c))));
    });
    req.on("error", reject);
    for (let i = 0; i < body.length; i += 65536) req.write(body.subarray(i, i + 65536));
    req.end();
  });
  assert.deepEqual(chunked, { len: body.length, sha });
});

test("gzips compressible responses when the browser accepts it", async () => {
  const plain = await request(studio.base, `/c/${id}/presets.json`);
  assert.equal(plain.headers["content-encoding"], undefined);
  const gz = await request(studio.base, `/c/${id}/presets.json`, { headers: { "accept-encoding": "gzip, deflate, br" } });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers["content-encoding"], "gzip");
  assert.match(gz.headers.vary, /Accept-Encoding/);
  const unzipped = zlib.gunzipSync(gz.body);
  assert.deepEqual(unzipped, plain.body);
  assert.ok(gz.body.length * 5 < plain.body.length, `compressed ${gz.body.length} vs ${plain.body.length}`);
});

test("response-header timeout → 504, and the queue moves on", async () => {
  reset();
  const t0 = Date.now();
  const [hang, next] = await Promise.all([request(studio.base, `/c/${id}/hang`), request(studio.base, `/c/${id}/json/info`)]);
  assert.equal(hang.status, 504);
  assert.match(hang.json().error, /did not answer/);
  assert.equal(next.status, 200);
  assert.ok(Date.now() - t0 < 3000);
});

test("a controller that stops sending mid-body is cut off (idle timeout)", async () => {
  const t0 = Date.now();
  await assert.rejects(request(studio.base, `/c/${id}/slowbody`));
  assert.ok(Date.now() - t0 < 3000);
  assert.equal((await request(studio.base, `/c/${id}/json/info`)).status, 200);
});

test("queue overflow and queue wait limit → 503 {error}", async () => {
  const s = await startApp({ linkOptions: { ...LINK, maxQueue: 3, queueWaitMs: 600, headerTimeoutMs: 1500 } });
  try {
    const cid = (await api(s.base, "/api/controllers", "POST", { name: "Q", host: wled.host })).json().id;
    reset();
    wled.st.hang = true;
    const rs = await Promise.all(Array.from({ length: 8 }, () => request(s.base, `/c/${cid}/json/info`)));
    const codes = rs.map(r => r.status).sort();
    // 1 in flight (→ 504 after 1.5 s), 3 queued (→ 503 after 0.6 s wait), 4 rejected at once (503)
    assert.deepEqual(codes, [503, 503, 503, 503, 503, 503, 503, 504]);
    const errors = rs.filter(r => r.status === 503).map(r => r.json().error);
    assert.equal(errors.filter(e => /already waiting/.test(e)).length, 4);
    assert.equal(errors.filter(e => /waited/.test(e)).length, 3);
  } finally { wled.st.hang = false; await s.close(); }
});

test("outlet off → immediate 503 powered off (HTTP and websocket)", async () => {
  await api(studio.base, `/api/controllers/${id}`, "PATCH", { outlet: { entity_id: "switch.fake_outlet" } });
  studio.app.controllers.statuses.get(id).outlet = { entity_id: "switch.fake_outlet", state: "off" };
  try {
    reset();
    const r = await request(studio.base, `/c/${id}/json/info`);
    assert.equal(r.status, 503);
    assert.deepEqual(r.json(), { error: "powered off", power: "off" });
    assert.equal(wled.st.requests.length, 0);
    const st = (await api(studio.base, `/api/controllers/${id}/status`)).json();
    assert.equal(st.power, "off");
  } finally {
    await api(studio.base, `/api/controllers/${id}`, "PATCH", { outlet: null });
  }
  assert.equal((await request(studio.base, `/c/${id}/json/info`)).status, 200);
});

test("controller down → fast 502, not a hang (refused and unroutable)", async () => {
  const port = await deadPort();
  const down = (await api(studio.base, "/api/controllers", "POST", { name: "Down", host: "127.0.0.1:" + port })).json().id;
  let t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: 10 }, () => request(studio.base, `/c/${down}/json/info`)));
  assert.ok(rs.every(r => r.status === 502), rs.map(r => r.status).join());
  assert.match(rs[0].json().error, /unreachable/);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  // a host that never answers (dial timeout 400 ms): the first waits for the
  // dial timeout, the queued ones fail fast behind it
  const hole = (await api(studio.base, "/api/controllers", "POST", { name: "Hole", host: "10.255.255.1" })).json().id;
  t0 = Date.now();
  const hs = await Promise.all(Array.from({ length: 10 }, () => request(studio.base, `/c/${hole}/json/info`)));
  assert.ok(hs.every(r => r.status === 502), hs.map(r => r.status).join());
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  await api(studio.base, `/api/controllers/${down}`, "DELETE");
  await api(studio.base, `/api/controllers/${hole}`, "DELETE");
});

test("a browser that gives up while queued is dropped from the queue", async () => {
  reset();
  wled.st.hang = true;
  const first = request(studio.base, `/c/${id}/json/first`).catch(() => {});
  await delay(50);
  const ac = new AbortController();
  const u = new URL(`/c/${id}/json/abandoned`, studio.base);
  const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, agent: false, signal: ac.signal });
  req.on("error", () => {});
  req.end();
  await delay(50);
  ac.abort();
  await delay(50);
  assert.equal(studio.app.controllers.link(id).queue.length, 0);
  wled.st.hang = false;
  await first;
  await delay(50);
  assert.ok(!wled.st.requests.some(r => r.url === "/json/abandoned"));
});

test("the status poller goes through the same queue", async () => {
  reset();
  const proxied = Array.from({ length: 10 }, () => request(studio.base, `/c/${id}/json/info`));
  const polls = Array.from({ length: 3 }, () => studio.app.controllers.poll(id));
  await Promise.all([...proxied, ...polls]);
  assert.equal(wled.st.maxActive, 1);
  const st = studio.app.controllers.status(id);
  assert.equal(st.online, true);
  assert.equal(st.info.name, "Fake");
  assert.equal(st.state.bri !== undefined, true);
});
