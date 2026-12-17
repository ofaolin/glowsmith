// Settings: Home Assistant test (ok / wrong token / failure), location.
import { test, expect, until } from "../lib/fixtures.js";
import { HA_TOKEN } from "../lib/stack.js";

test.describe.configure({ mode: "serial" });
test.afterAll(async ({ stack }) => {
  // leave HA working for the other specs
  await stack.api("PUT", "/api/settings", { ha: { url: stack.ha.url, token: HA_TOKEN }, location: { lat: 40.7128, lon: -74.006 } });
});

test("Home Assistant: test connection succeeds, token never reaches the browser", async ({ page, stack }) => {
  const seen = [];
  page.on("response", async r => { if (r.url().includes("/api/settings")) seen.push(await r.text()); });
  await page.goto("/settings.html");
  await expect(page.locator("#ha-url")).toHaveValue(stack.ha.url);
  await expect(page.locator("#ha-token")).toHaveAttribute("placeholder", /saved/);
  await page.locator("#ha-form").getByRole("button", { name: "Test connection" }).click();
  await expect(page.locator("#ha-result .callout-good")).toContainText("Connected");
  await expect(page.locator("#ha-result")).toContainText("2026.11.0-mock");
  await expect(page.locator("#ha-state")).toHaveText("Connected");
  expect(seen.length).toBeGreaterThan(0);
  for (const t of seen) expect(t).not.toContain(HA_TOKEN);
});

test("Home Assistant: wrong token → clear error; fixing it works again", async ({ page, stack }) => {
  await page.goto("/settings.html");
  await page.locator("#ha-token").fill("wrong-token");
  await page.locator("[data-ha-save]").click();
  await expect(page.locator(".toast", { hasText: "Home Assistant settings saved" })).toBeVisible();
  await expect(page.locator("#ha-result .callout-bad")).toContainText(/401|token|Unauthorized/i, { timeout: 15000 });
  await expect(page.locator("#ha-state")).toHaveText("Last check failed");
  // a controller with an outlet now can't be powered: the dashboard says why
  await page.goto("/");
  await expect(page.locator(`.ctl-card[data-id="${stack.ctl.roof.id}"] .ctl-chips`)).toContainText(/Outlet (unavailable|on)/, { timeout: 15000 });
  await page.goto("/settings.html");
  await page.locator("#ha-token").fill(HA_TOKEN);
  await page.locator("[data-ha-save]").click();
  await expect(page.locator("#ha-result .callout-good")).toContainText("Connected", { timeout: 15000 });
});

test("Home Assistant: a server error and an unreachable URL are reported, not hung", async ({ page, stack }) => {
  await page.goto("/settings.html");
  await stack.haFail(500, 1000);
  await page.locator("#ha-form").getByRole("button", { name: "Test connection" }).click();
  await expect(page.locator("#ha-result .callout-bad")).toBeVisible({ timeout: 15000 });
  await stack.haFail(0);
  await page.locator("#ha-url").fill("http://127.0.0.1:1");
  // the saved token only goes to the saved address: another address asks for it again
  await expect(page.locator("#ha-token")).toHaveAttribute("placeholder", "Paste the token again for this address");
  await page.locator("[data-ha-save]").click();
  await expect(page.locator("#ha-result .callout-bad")).toContainText("Paste the token for this address.");
  await page.locator("#ha-token").fill(HA_TOKEN);
  const t0 = Date.now();
  await page.locator("[data-ha-save]").click();
  await expect(page.locator("#ha-result .callout-bad")).toContainText("127.0.0.1:1", { timeout: 15000 });
  expect(Date.now() - t0).toBeLessThan(12000);
  await page.locator("#ha-url").fill(stack.ha.url);
  await page.locator("#ha-token").fill(HA_TOKEN);
  await page.locator("[data-ha-save]").click();
  await expect(page.locator("#ha-result .callout-good")).toBeVisible({ timeout: 15000 });
});

test("Home Assistant: entity picker lists switches, lights and input booleans", async ({ stack }) => {
  const { entities } = await stack.api("GET", "/api/ha/entities");
  const ids = entities.map(e => e.entity_id);
  expect(ids).toEqual(expect.arrayContaining(["switch.roofline_outlet", "switch.matrix_outlet", "light.porch_light", "input_boolean.holiday_mode"]));
});

test("location: validation, sunrise/sunset preview, saved on the server", async ({ page, stack }) => {
  await page.goto("/settings.html");
  await expect(page.locator("#lat")).toHaveValue("40.7128");
  await expect(page.locator("#sun-today")).toContainText("Sunset today");
  await page.locator("#lat").fill("123");
  await page.locator("#loc-form").getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#loc-err")).toBeVisible();
  await page.locator("#lat").fill("51.5072");
  await page.locator("#lon").fill("-0.1276");
  await page.locator("#loc-form").getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".toast", { hasText: "Location saved" })).toBeVisible();
  await until(async () => (await stack.api("GET", "/api/settings")).location?.lat === 51.5072, { message: "location saved" });
  await page.reload();
  await expect(page.locator("#lon")).toHaveValue("-0.1276");
  await expect(page.locator("#ver")).toHaveText(/^v\d/);
});
