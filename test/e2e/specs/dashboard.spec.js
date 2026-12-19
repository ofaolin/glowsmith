// Dashboard: cards, power with outlet orchestration, brightness, quick presets.
import { test, expect, waitDashboard, card, until, sleep } from "../lib/fixtures.js";
import { OUTLET } from "../lib/stack.js";

test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ stack }) => { await stack.heal(); });

test("every controller gets a card that comes online", async ({ page, stack }) => {
  await page.goto("/");
  await waitDashboard(page);
  for (const c of Object.values(stack.ctl)) {
    const el = card(page, c.id);
    await expect(el.locator(".ctl-name")).toHaveText(c.name);
    await expect(el.locator(".ctl-state b")).toHaveText(/^(On|Off)$/, { timeout: 20000 });
    await expect(el.locator(".ctl-state")).toContainText(`${c.leds} LEDs`);
  }
  // live strip streams frames for a visible, lit controller
  await until(async () => (await stack.emuState("roof")).liveClient, { message: "roof live view requested" });
  await expect(page.locator(".conn .conn-text")).toHaveText("Live");
});

test("power off then on through the outlet: UI states and HA call order", async ({ page, stack }) => {
  const c = stack.ctl.roof;
  await page.goto("/");
  await waitDashboard(page);
  const el = card(page, c.id), sw = el.getByRole("switch", { name: `Power ${c.name}` });
  await expect(el.locator(".ctl-state b")).toHaveText("On", { timeout: 20000 });
  const calls0 = (await stack.haCalls()).length;
  const ev0 = (await stack.emuState("roof")).events.length;

  // OFF: WLED off → offDelaySec → outlet off
  await sw.click();
  await expect(el.locator(".ctl-state b")).toHaveText(/Turning off…/);
  await expect(el.locator(".ctl-state b")).toHaveText("Powered off", { timeout: 20000 });
  await expect(el.locator(".ctl-chips")).toContainText("Outlet off");
  await expect(sw).not.toBeChecked();
  await expect(sw).toBeEnabled();   // offline with an outlet: can still be switched on
  let st = await stack.emuState("roof");
  const evOff = st.events.slice(ev0);
  expect(evOff.map(e => e.ev)).toEqual(["off", "power-off"]);
  expect(evOff[1].at - evOff[0].at).toBeGreaterThanOrEqual(OUTLET.offDelaySec * 1000 - 100);
  let calls = (await stack.haCalls()).slice(calls0);
  expect(calls.map(x => `${x.service} ${x.entity_id}`)).toEqual([`switch.turn_off ${c.outlet}`]);

  // ON: outlet on → wait for boot → WLED on
  const ev1 = st.events.length;
  await sw.click();
  await expect(el.locator(".ctl-state b")).toHaveText(/Turning on…|Booting…/);
  await expect(el.locator(".ctl-state b")).toHaveText("On", { timeout: 30000 });
  await expect(el.locator(".ctl-chips")).toContainText("Outlet on");
  st = await stack.emuState("roof");
  const evOn = st.events.slice(ev1).map(e => e.ev);
  // the emulator boots with WLED's default state (on), then the studio's {on:true} changes nothing
  expect(evOn.slice(0, 2)).toEqual(["power-on", "booted"]);
  expect(st.state.on).toBe(true);
  calls = (await stack.haCalls()).slice(calls0);
  expect(calls.map(x => x.service)).toEqual(["switch.turn_off", "switch.turn_on"]);
  // live view comes back without a reload
  await until(async () => (await stack.emuState("roof")).liveClient, { timeout: 20000, message: "live view after power on" });
});

test("power without outlet only toggles WLED", async ({ page, stack }) => {
  const p = stack.ctl.prch;   // the porch has no outlet (and is flaky)
  await page.goto("/");
  await waitDashboard(page);
  const el = card(page, p.id), sw = el.getByRole("switch", { name: `Power ${p.name}` });
  await expect(el.locator(".ctl-state b")).toHaveText(/^(On|Off)$/, { timeout: 20000 });
  if (!(await sw.isChecked())) { await sw.click(); await expect(el.locator(".ctl-state b")).toHaveText("On", { timeout: 20000 }); }
  const calls0 = (await stack.haCalls()).length;
  await sw.click();
  await expect(el.locator(".ctl-state b")).toHaveText("Off", { timeout: 20000 });
  expect((await stack.emuState("prch")).state.on).toBe(false);
  await sw.click();
  await expect(el.locator(".ctl-state b")).toHaveText("On", { timeout: 20000 });
  expect((await stack.emuState("prch")).state.on).toBe(true);
  expect((await stack.haCalls()).length).toBe(calls0);
});

test("brightness slider reaches the controller", async ({ page, stack }) => {
  const c = stack.ctl.mtrx;
  await page.goto("/");
  await waitDashboard(page);
  const el = card(page, c.id);
  await expect(el.locator(".ctl-state b")).toHaveText("On", { timeout: 20000 });
  const slider = el.getByRole("slider", { name: "Brightness" });
  await slider.fill("40");
  await until(async () => (await stack.emuState("mtrx")).state.bri === 40, { message: "bri 40 on the emulator" });
  await expect(el.locator(".ctl-bri output")).toHaveText("16%");
  await slider.fill("200");
  await until(async () => (await stack.emuState("mtrx")).state.bri === 200, { message: "bri 200 on the emulator" });
});

test("quick presets play on the controller", async ({ page, stack }) => {
  // two presets saved straight on the controller (as WLED's own UI would)
  await stack.emu("mtrx", "/json/state", { psave: 1, n: "Warm", o: true, seg: [{ id: 0, fx: 0, col: [[255, 120, 20]] }] }).catch(() => {});
  await stack.emu("mtrx", "/json/state", { psave: 2, n: "Cool", o: true, seg: [{ id: 0, fx: 0, col: [[20, 120, 255]] }] }).catch(() => {});
  await page.goto("/");
  await waitDashboard(page);
  const el = card(page, stack.ctl.mtrx.id);
  const chip = el.locator(".ctl-presets [data-ps]", { hasText: "Cool" });
  await expect(chip).toBeVisible({ timeout: 20000 });
  await chip.click();
  await until(async () => (await stack.emuState("mtrx")).state.ps === 2, { message: "preset 2 playing" });
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect(el.locator(".ctl-chips")).toContainText("Cool", { timeout: 15000 });
  await el.locator(".ctl-presets [data-ps]", { hasText: "Warm" }).click();
  await until(async () => (await stack.emuState("mtrx")).state.ps === 1, { message: "preset 1 playing" });
});

test("all off / all on", async ({ page, stack }) => {
  await page.goto("/");
  await waitDashboard(page);
  for (const c of Object.values(stack.ctl)) await expect(card(page, c.id).locator(".ctl-state b")).toHaveText(/^(On|Off)$/, { timeout: 20000 });
  await page.getByRole("button", { name: "All off" }).click();
  await expect(page.locator(".toast", { hasText: /All controllers off|Everything off/ })).toBeVisible({ timeout: 40000 });   // "Everything": with Home Assistant devices
  await expect(card(page, stack.ctl.roof.id).locator(".ctl-state b")).toHaveText("Powered off");
  await expect(card(page, stack.ctl.mtrx.id).locator(".ctl-state b")).toHaveText("Powered off");
  await expect(card(page, stack.ctl.prch.id).locator(".ctl-state b")).toHaveText("Off");
  await page.getByRole("button", { name: "All on" }).click();
  await expect(page.locator(".toast", { hasText: /All controllers on|Everything on/ })).toBeVisible({ timeout: 60000 });
  for (const c of Object.values(stack.ctl)) await expect(card(page, c.id).locator(".ctl-state b")).toHaveText("On", { timeout: 20000 });
});

test("live strip: a solid color is drawn once, a change shows at once, a quick tab switch keeps the socket", async ({ page, stack }) => {
  const c = stack.ctl.roof;
  await stack.emu("roof", "/json/state", { transition: 0, seg: [{ id: 0, fx: 0, col: [[255, 0, 0]] }] });   // no fade: the frames settle at once
  await page.goto("/");
  await waitDashboard(page);
  const el = card(page, c.id);
  await expect(el.locator(".ctl-state b")).toHaveText("On", { timeout: 20000 });
  await until(async () => (await stack.emuState("roof")).liveClient, { message: "roof live view requested" });
  const sel = `.ctl-card[data-id="${c.id}"] canvas.led-strip`;
  // does the strip show a color? (r, g, b: the dominant channel high, the others low)
  const shows = (page, ch) => page.evaluate(([sel, ch]) => {
    const cv = document.querySelector(sel), d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
    for (let i = 0; i < d.length; i += 4) if (d[i + ch] > 200 && d[i + (ch + 1) % 3] < 60 && d[i + (ch + 2) % 3] < 60) return true;
    return false;
  }, [sel, ch]);
  await until(() => shows(page, 0), { message: "red on the strip" });
  await sleep(500);
  // the controller keeps sending the same frame 25 times a second; the strip is not repainted for it
  await page.evaluate(sel => {
    window.__stripPaints = 0;
    const P = CanvasRenderingContext2D.prototype, fr = P.fillRect;
    P.fillRect = function (x, y, w, h) { if (this.canvas === document.querySelector(sel) && x === 0 && y === 0 && w === this.canvas.width) window.__stripPaints++; return fr.call(this, x, y, w, h); };
  }, sel);
  await sleep(2000);
  expect(await page.evaluate(() => window.__stripPaints)).toBe(0);
  // a changed color is on the strip within a frame or two
  const t0 = Date.now();
  await stack.emu("roof", "/json/state", { transition: 0, seg: [{ id: 0, fx: 0, col: [[0, 0, 255]] }] });
  await until(() => shows(page, 2), { interval: 10, message: "blue on the strip" });
  expect(Date.now() - t0, "ms from the change to the strip showing it").toBeLessThan(400);
  // the tab hidden for a moment: the live socket stays (no reconnect when it comes back)
  const wsCount = () => page.evaluate(id => performance.getEntriesByType("resource").filter(e => e.name.includes(`/c/${id}/ws`)).length, c.id);
  const hide = v => page.evaluate(v => { if (v) Object.defineProperty(document, "hidden", { value: true, configurable: true }); else delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); }, v);
  const n0 = await wsCount();
  await hide(true); await sleep(500); await hide(false); await sleep(500);
  expect(await wsCount()).toBe(n0);
  expect((await stack.debug()).links[c.id].ws).toBe(1);
  // hidden for longer: the socket is released; back again, the strip shows the lights without waiting for them to change
  await hide(true);
  await until(async () => (await stack.debug()).links[c.id].ws === 0, { message: "live socket released while hidden" });
  await page.evaluate(sel => { const cv = document.querySelector(sel); cv.getContext("2d").clearRect(0, 0, cv.width, cv.height); }, sel);
  await hide(false);
  await until(() => shows(page, 2), { message: "blue again after the tab is shown" });
});
