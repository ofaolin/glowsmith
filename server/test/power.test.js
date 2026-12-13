// Power orchestration against emu/ha-mock.js and fake controllers.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createHaMock } from "../../emu/ha-mock.js";
import { startApp, fakeWled, request, api, deadPort, delay } from "./helpers.js";

const TOKEN = "secret-token-do-not-leak-123";
let wled, ha, haBase, studio, id;

before(async () => {
  wled = await fakeWled({ bootMs: 300 }).listen();
  ha = createHaMock({ token: TOKEN, links: { "switch.roof_outlet": `http://${wled.host}` }, entities: ["light.porch", "sensor.temp"] });
  haBase = `http://127.0.0.1:${await ha.listen(0, "127.0.0.1")}`;
  studio = await startApp({ bootPollMs: 100, linkOptions: { breakerMs: 200, dialTimeoutMs: 500 } });
  id = (await api(studio.base, "/api/controllers", "POST", { name: "Roof", host: wled.host, outlet: { entity_id: "switch.roof_outlet", offDelaySec: 0.2, bootWaitSec: 5 } })).json().id;
});
after(async () => { await studio.close(); await ha.close(); await wled.close(); });

const setHa = (url = haBase, token = TOKEN) => api(studio.base, "/api/settings", "PUT", { ha: { url, token } });

test("Home Assistant settings: saved, tested, token never returned", async () => {
  const noHa = await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: true });
  assert.equal(noHa.status, 409);
  assert.match(noHa.json().error, /Home Assistant isn't set up/);

  const put = await setHa();
  assert.equal(put.status, 200);
  assert.deepEqual(put.json().ha, { url: haBase, tokenSet: true });
  const t = (await api(studio.base, "/api/ha/test", "POST", {})).json();
  assert.equal(t.ok, true);
  assert.equal(t.version, "2026.11.0-mock");
  assert.equal((await api(studio.base, "/api/settings")).json().ha.ok, true);
  const ents = (await api(studio.base, "/api/ha/entities?domain=switch,light")).json().entities;
  assert.deepEqual(ents.map(e => e.entity_id), ["light.porch", "switch.roof_outlet"]);
  // keep the token when only the URL is sent again
  assert.equal((await api(studio.base, "/api/settings", "PUT", { ha: { url: haBase + "/" } })).json().ha.tokenSet, true);
  assert.equal(studio.app.stores.settings.get().ha.token, TOKEN);
});

test("power off: WLED off, wait, outlet off; then proxy says powered off", async () => {
  await setHa();
  const events = [];
  studio.app.sse.send = (ev, d) => { if (ev === "status" && d.id === id) events.push(d.power); };
  const r = await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: false });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().power, "off");
  assert.equal(wled.st.state.on, false);
  assert.equal(ha.states.get("switch.roof_outlet").state, "off");
  assert.equal(wled.st.powered, false);
  assert.ok(events.includes("shutting-down"));
  const p = await request(studio.base, `/c/${id}/json/info`);
  assert.equal(p.status, 503);
  assert.deepEqual(p.json(), { error: "powered off", power: "off" });
});

test("power on: outlet on, wait for boot, WLED on", async () => {
  await setHa();
  const events = [];
  studio.app.sse.send = (ev, d) => { if (ev === "status" && d.id === id) events.push(d.power); };
  const t0 = Date.now();
  const r = await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: true });
  assert.equal(r.status, 200, r.text());
  assert.ok(Date.now() - t0 >= 250, "waited for the boot");
  assert.equal(r.json().power, "on");
  assert.equal(r.json().online, true);
  assert.equal(ha.states.get("switch.roof_outlet").state, "on");
  assert.equal(wled.st.state.on, true);
  assert.equal(events[0], "booting");
  assert.equal(events.at(-1), "on");
  assert.equal((await request(studio.base, `/c/${id}/json/info`)).status, 200);
});

test("an 'on' during the off-delay cancels the outlet switch-off", async () => {
  await setHa();
  await api(studio.base, `/api/controllers/${id}`, "PATCH", { outlet: { entity_id: "switch.roof_outlet", offDelaySec: 2, bootWaitSec: 5 } });
  const before = ha.calls.length;
  const off = api(studio.base, `/api/controllers/${id}/power`, "POST", { on: false });
  await delay(300);
  const on = await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: true });
  assert.equal((await off).status, 200, "superseded off still answers");
  assert.equal(on.json().power, "on");
  assert.ok(!ha.calls.slice(before).some(c => c.service === "switch.turn_off"), JSON.stringify(ha.calls.slice(before)));
  assert.equal(ha.states.get("switch.roof_outlet").state, "on");
  await api(studio.base, `/api/controllers/${id}`, "PATCH", { outlet: { entity_id: "switch.roof_outlet", offDelaySec: 0.2, bootWaitSec: 5 } });
});

test("a controller that doesn't boot in time → clear error", async () => {
  await setHa();
  await api(studio.base, `/api/controllers/${id}`, "PATCH", { outlet: { entity_id: "switch.roof_outlet", offDelaySec: 0, bootWaitSec: 1 } });
  await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: false });
  wled.st.bootMs = 5000;
  const r = await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: true });
  assert.equal(r.status, 504);
  assert.match(r.json().error, /did not come up within 1 s/);
  wled.st.bootMs = 300;
  await ha.close(); await new Promise(r => setTimeout(r, 10));
  // reset the emulator for later tests
  await fetch(`http://${wled.host}/__emu/power`, { method: "POST", body: JSON.stringify({ on: true }) });
  await ha.listen(new URL(haBase).port, "127.0.0.1");
  await delay(400);
  await api(studio.base, `/api/controllers/${id}`, "PATCH", { outlet: { entity_id: "switch.roof_outlet", offDelaySec: 0.2, bootWaitSec: 5 } });
  const log = (await api(studio.base, "/api/log?limit=20")).json().entries;
  assert.ok(log.some(e => e.kind === "power" && !e.ok && /did not come up/.test(e.msg)));
});

test("Home Assistant errors are surfaced clearly", async () => {
  const badToken = (await api(studio.base, "/api/ha/test", "POST", { url: haBase, token: "wrong" })).json();
  assert.equal(badToken.ok, false);
  assert.match(badToken.error, /rejected the access token/);
  const port = await deadPort();
  const down = (await api(studio.base, "/api/ha/test", "POST", { url: `http://127.0.0.1:${port}`, token: "x" })).json();
  assert.equal(down.ok, false);
  assert.match(down.error, /cannot reach Home Assistant/);
  // saved settings with a wrong token: power fails with the HA message
  await setHa(haBase, "wrong");
  studio.app.controllers.statuses.get(id).outlet = { entity_id: "switch.roof_outlet", state: "off" };
  const r = await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: true });
  assert.equal(r.status, 502);
  assert.match(r.json().error, /could not switch on switch\.roof_outlet: Home Assistant rejected the access token/);
  const ents = await api(studio.base, "/api/ha/entities");
  assert.equal(ents.status, 502);
  await setHa();
  studio.app.controllers.statuses.get(id).outlet = { entity_id: "switch.roof_outlet", state: "on" };
});

test("outlet poll picks up a switch turned off in Home Assistant", async () => {
  await setHa();
  ha.states.get("switch.roof_outlet").state = "off";
  await studio.app.controllers.pollOutlets();
  assert.equal(studio.app.controllers.status(id).outlet.state, "off");
  assert.equal(studio.app.controllers.status(id).power, "off");
  ha.states.get("switch.roof_outlet").state = "on";
  await studio.app.controllers.pollOutlets();
  assert.equal(studio.app.controllers.status(id).outlet.state, "on");
});

test("power on when the cached outlet state is stale ('on', but switched off elsewhere): asks HA, switches it on", async () => {
  await setHa();
  await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: true });
  // switched off in Home Assistant; the studio hasn't heard yet (no live connection, poll not due)
  const r0 = await fetch(`${haBase}/api/services/switch/turn_off`, { method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" }, body: JSON.stringify({ entity_id: "switch.roof_outlet" }) });
  assert.equal(r0.status, 200);
  await delay(50);
  // (the live HA connection would tell the studio right away: make the cache stale by hand)
  const st = studio.app.controllers.statuses.get(id);
  st.outlet = { entity_id: "switch.roof_outlet", state: "on" };
  st.online = false;
  const t0 = Date.now();
  const r = await api(studio.base, `/api/controllers/${id}/power`, "POST", { on: true });
  assert.equal(r.status, 200, r.text());
  assert.equal(r.json().power, "on");
  assert.equal(ha.states.get("switch.roof_outlet").state, "on");
  assert.ok(Date.now() - t0 < 4000, "didn't sit out the boot wait");
});

test("schedules: power action and preset action (powers on first)", async () => {
  await setHa();
  const s1 = (await api(studio.base, "/api/schedules", "POST", { name: "Off", controllers: [id], trigger: { type: "time", time: "23:00" }, action: { type: "power", on: false } })).json();
  const off = (await api(studio.base, `/api/schedules/${s1.id}/run`, "POST")).json();
  assert.equal(off.ok, true, off.detail);
  assert.equal(ha.states.get("switch.roof_outlet").state, "off");
  const s2 = (await api(studio.base, "/api/schedules", "POST", { name: "Preset", controllers: [id], trigger: { type: "time", time: "17:00" }, action: { type: "preset", ps: 4 } })).json();
  const pre = (await api(studio.base, `/api/schedules/${s2.id}/run`, "POST")).json();
  assert.equal(pre.ok, true, pre.detail);
  assert.equal(ha.states.get("switch.roof_outlet").state, "on");
  assert.equal(wled.st.state.ps, 4);
  assert.equal(pre.schedule.lastRun.ok, true);
});

test("the HA token is not in any API response", async () => {
  await setHa();
  const paths = ["/api/settings", "/api/controllers", "/api/status", "/api/schedules", "/api/log?limit=500", "/api/layouts", "/api/health", `/api/controllers/${id}/status`, "/api/schedules/upcoming"];
  for (const p of paths) {
    const r = await request(studio.base, p);
    assert.ok(!r.text().includes(TOKEN), p);
  }
  const put = await api(studio.base, "/api/settings", "PUT", { location: { lat: 1, lon: 2 } });
  assert.ok(!put.text().includes(TOKEN));
  const t = await api(studio.base, "/api/ha/test", "POST", {});
  assert.ok(!t.text().includes(TOKEN));
});
