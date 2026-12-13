// First-run setup wizard on a fresh install (no controllers, no settings), the
// color-set catalog end to end (wizard → settings.colorSets → studio pattern
// builder), the upgrade banner, and Settings → Color sets.
// Screenshots of every step at 1440×900 and 390×844: out/screens/onboarding-*.png
import fs from "node:fs";
import path from "node:path";
import { test, expect, useStack, until } from "../lib/fixtures.js";
import { HA_TOKEN, OUT } from "../lib/stack.js";
import { studioGroups, usDefaultHolidays, ledColors, team } from "../../../www/js/colorsets/index.js";

test.describe.configure({ mode: "serial" });
const S = useStack("onboarding", { seed: false });
const SHOTS = path.join(OUT, "screens");
fs.mkdirSync(SHOTS, { recursive: true });

async function shots(page, name) {
  const vp = page.viewportSize();
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `onboarding-${name}-${w}.png`), fullPage: true });
  }
  await page.setViewportSize(vp);
}
const next = page => page.locator("[data-next]");
const stepIs = (page, id) => expect(page).toHaveURL(new RegExp(`setup\\.html\\?step=${id}`));
const settings = () => S.stack.api("GET", "/api/settings");

async function patternGroups(page, ctlId) {
  if (!page.__acceptsDialogs) { page.__acceptsDialogs = true; page.on("dialog", d => d.accept()); }
  await page.goto(`/studio.html?c=${ctlId}`);
  await page.waitForFunction(() => typeof started !== "undefined" && started === true, null, { timeout: 30000 });
  // the color sets of the layer editor's Pattern look
  await page.evaluate(() => { L = [newLayer()]; renderAll(); });
  await page.locator('#editor [data-kind="pattern"]').click();
  await page.locator('#editor [data-act="sets"]').click();
  await expect(page.locator("#psetdlg")).toBeVisible();
  await expect(page.locator("#setgroups .gi").first()).toBeVisible();
  await page.waitForFunction(() => typeof setsLoaded !== "undefined" && setsLoaded === true);
  return (await page.locator("#setgroups .gi").evaluateAll(els => els.map(e => e.firstChild.textContent.trim())));
}

test("fresh install: / opens the setup wizard; welcome → controllers", async ({ page }) => {
  const st = await settings();
  expect(st).toMatchObject({ onboarded: false, colorSets: null, setupStep: null });
  await page.goto("/");
  await expect(page).toHaveURL(/setup\.html/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Let's set up your lights");
  await expect(page.locator("[data-back]")).toBeHidden();
  await shots(page, "1-welcome");
  await next(page).click();
  await stepIs(page, "controllers");
  await until(async () => (await settings()).setupStep === "controllers", { message: "step saved" });
  // no controllers yet: Continue is off, Skip for now is offered
  await expect(next(page)).toBeDisabled();
  await expect(page.locator("[data-skip]")).toHaveText("Skip for now");
  await expect(page.locator("[data-found]")).toContainText("None found");
  await shots(page, "2-controllers-empty");
});

test("controllers: add a virtual controller by address (checked first)", async ({ page }) => {
  const roof = S.stack.ctl.roof;
  await page.goto("/setup.html");
  await stepIs(page, "controllers");                                    // resumed from the server
  await page.getByRole("button", { name: "Add by address" }).click();
  const d = page.locator("dialog.dialog[open]");
  await d.locator("#cd-host").fill(roof.host);
  await d.getByRole("button", { name: "Check" }).click();
  await expect(d.locator(".callout-good")).toContainText("answered");
  await d.locator("#cd-name").fill("Roofline");
  await d.locator("[data-save]").click();
  await expect(d).toBeHidden();
  await expect(page.locator("[data-mine] .setup-ctl")).toHaveCount(1);
  await expect(page.locator("[data-mine]")).toContainText("Roofline");
  await expect(page.locator("[data-mine]")).toContainText("Online", { timeout: 15000 });
  await expect(next(page)).toBeEnabled();
  await expect(page.locator("[data-skip]")).toBeHidden();
  await shots(page, "3-controllers-added");
  await next(page).click();
  await stepIs(page, "outlets");
});

test("smart outlets: connect Home Assistant, pick the controller's outlet", async ({ page }) => {
  await page.goto("/setup.html");
  await stepIs(page, "outlets");
  await expect(page.locator("[data-outlets]")).toContainText("Connect Home Assistant above");
  await shots(page, "4-outlets-empty");
  await page.locator("#su-ha-url").fill(S.stack.ha.url);
  await page.locator("#su-ha-token").fill(HA_TOKEN);
  await page.getByRole("button", { name: /Connect & test/ }).click();
  await expect(page.locator("[data-ha-result] .callout-good")).toContainText("Connected", { timeout: 15000 });
  const sel = page.locator("[data-outlet]").first();
  await expect(sel).toBeVisible();
  await sel.selectOption("switch.roofline_outlet");
  await until(async () => (await S.stack.api("GET", "/api/controllers")).controllers[0].outlet?.entity_id === "switch.roofline_outlet", { message: "outlet saved" });
  const st = await settings();
  expect(st.ha).toMatchObject({ url: S.stack.ha.url, tokenSet: true });
  expect(JSON.stringify(st)).not.toContain(HA_TOKEN);
  await shots(page, "5-outlets");
  await next(page).click();
  await stepIs(page, "devices");
});

test("other lights & devices: optional, skipped", async ({ page }) => {
  await page.goto("/setup.html");
  await stepIs(page, "devices");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Other lights & devices");
  await expect(page.locator("[data-ha-list]")).toContainText("Porch Fan");
  await page.locator("[data-skip]").click();
  await stepIs(page, "location");
});

test("location: validation, sunrise/sunset preview, saved on Continue", async ({ page }) => {
  await page.goto("/setup.html");
  await stepIs(page, "location");
  await expect(page.locator("[data-sun]")).toContainText("Without a location");
  await page.locator("#su-lat").fill("123");
  await page.locator("#su-lon").fill("0");
  await next(page).click();
  await expect(page.locator("[data-loc-err]")).toBeVisible();
  await stepIs(page, "location");
  await page.locator("#su-lat").fill("40.7608");
  await page.locator("#su-lon").fill("-111.891");
  await expect(page.locator("[data-sun]")).toContainText("Sunset today");
  await shots(page, "6-location");
  await next(page).click();
  await stepIs(page, "holidays");
  expect((await settings()).location).toEqual({ lat: 40.7608, lon: -111.891 });
});

test("holidays: US defaults preselected, change some, a reload keeps them", async ({ page }) => {
  await page.goto("/setup.html");
  await stepIs(page, "holidays");
  const pressed = page.locator('.csp-chip[aria-pressed="true"]');
  await expect(pressed).toHaveCount(9);
  expect((await pressed.evaluateAll(els => els.map(e => e.dataset.id))).sort()).toEqual(usDefaultHolidays().sort());
  await expect(page.locator(".csp-count")).toContainText("9 of");
  await shots(page, "7-holidays");
  // off: Halloween; on: Diwali (search) and Hanukkah (by tradition view, group "All")
  await page.locator('.csp-chip[data-id="halloween"]').click();
  await page.locator("[data-q]").fill("diwali");
  await expect(page.locator(".csp-chip")).toHaveCount(1);
  await page.locator(".csp-chip").click();
  await page.locator("[data-q]").fill("");
  await page.getByRole("button", { name: "By tradition" }).click();
  await expect(page.locator(".csp-group h3", { hasText: "Jewish" })).toBeVisible();
  const jewish = page.locator('.csp-group[data-group="Jewish"]');
  await jewish.locator('.csp-chip[data-id="hanukkah"]').click();
  await expect(jewish.locator(".csp-gcount")).toHaveText(/^1\//);
  await shots(page, "7b-holidays-tradition");
  await page.getByRole("button", { name: "By month" }).click();
  const want = [...usDefaultHolidays().filter(id => id !== "halloween"), "diwali", "hanukkah"].sort();
  await until(async () => JSON.stringify((await settings()).colorSets?.holidays?.slice().sort()) === JSON.stringify(want), { message: "holidays saved" });
  // reload mid-wizard: same step, same picks
  await page.reload();
  await stepIs(page, "holidays");
  await expect(page.locator('.csp-chip[aria-pressed="true"]')).toHaveCount(10);
  await expect(page.locator('.csp-chip[data-id="halloween"]')).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator('.csp-chip[data-id="diwali"]')).toHaveAttribute("aria-pressed", "true");
  await next(page).click();
  await stepIs(page, "teams");
});

test("teams: search, league filter, add two, remove one", async ({ page }) => {
  await page.goto("/setup.html");
  await stepIs(page, "teams");
  await expect(page.locator(".csp-league")).toHaveCount(10);
  await expect(page.locator(".csp-team-pill")).toHaveCount(0);
  await shots(page, "8-teams-empty");
  await page.locator("[data-q]").fill("broncos");
  await page.locator('.csp-team:has-text("Denver Broncos")').click();
  await expect(page.locator(".csp-team-pill")).toHaveText(["Denver Broncos"]);
  await page.locator("[data-q]").fill("");
  await page.locator('.csp-league:has-text("NHL")').click();
  await expect(page.locator('.chip[data-league="nhl"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".csp-team")).toHaveCount(32);
  await page.locator('.csp-team:has-text("Utah Mammoth")').click();
  await page.locator('.csp-team:has-text("Seattle Kraken")').click();
  await expect(page.locator(".csp-team-pill")).toHaveCount(3);
  await page.getByRole("button", { name: "Remove Seattle Kraken" }).click();
  await expect(page.locator(".csp-team-pill")).toHaveText(["Denver Broncos", "Utah Mammoth"]);
  // search by city across leagues
  await page.locator('.chip[data-league=""]').click();
  await page.locator("[data-q]").fill("salt lake");
  await expect(page.locator(".csp-team", { hasText: "Utah Utes" })).toBeVisible();
  await expect(page.locator(".csp-team", { hasText: "Real Salt Lake" })).toBeVisible();
  await page.locator("[data-q]").fill("");
  await page.locator('.chip[data-league="nfl"]').click();
  await shots(page, "9-teams");
  await until(async () => JSON.stringify((await settings()).colorSets?.teams) === JSON.stringify(["nfl-den", "nhl-uta"]), { message: "teams saved" });
  await next(page).click();
  await stepIs(page, "done");
});

test("done: summary, onboarded, links", async ({ page }) => {
  await page.goto("/setup.html?step=done");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Your studio is ready");
  const sum = page.locator("[data-summary]");
  await expect(sum).toContainText("Roofline");
  await expect(sum).toContainText("Denver Broncos");
  await until(async () => (await settings()).onboarded === true, { message: "onboarded" });
  const st = await settings();
  expect(st.setupStep).toBe(null);
  expect(st.colorSets.teams).toEqual(["nfl-den", "nhl-uta"]);
  expect(st.colorSets.holidays).toContain("diwali");
  await expect(page.locator('[data-link="studio"]')).toHaveAttribute("href", /studio\.html\?c=c_/);
  await expect(page.locator('[data-link="layouts"]')).toHaveAttribute("href", "layout.html");
  await shots(page, "10-done");
  await next(page).click();
  await expect(page).toHaveURL(/\/index\.html$/);
  await expect(page.locator("#setup-banner")).toHaveCount(0);
  await expect(page.locator(".ctl-card:not(.is-skeleton)")).toHaveCount(1);
  // the dashboard doesn't send an onboarded user back to the wizard
  await page.goto("/");
  await expect(page).not.toHaveURL(/setup/);
});

test("studio: the pattern builder lists exactly the chosen groups, no Utah by default", async ({ page }) => {
  const st = await settings();
  const id = (await S.stack.api("GET", "/api/controllers")).controllers[0].id;
  const groups = await patternGroups(page, id);
  const expected = ["Everyday", ...studioGroups(st.colorSets, new Date()).map(g => g[0]), "★ My sets"];
  expect(groups).toEqual(expected);
  expect(groups).toContain("Diwali");
  expect(groups).not.toContain("Halloween");
  expect(groups.at(-2)).toBe("Teams");
  await page.locator('#setgroups .gi[data-g="Teams"]').click();
  const sets = await page.locator("#setlist .si .nm").allTextContents();
  expect(sets).toEqual(["Denver Broncos", "Utah Mammoth · Mountain blue & white", "Utah Mammoth · Mountain blue", "Utah Mammoth · Ice night"]);
  await page.locator('#setlist .si:has-text("Denver Broncos")').click();
  expect(await page.evaluate(() => focusLayer().pattern.colors)).toEqual(ledColors(team("nfl-den")));
  await page.screenshot({ path: path.join(SHOTS, "onboarding-11-studio-sets-1440.png") });

  // nothing chosen (an install that never ran setup): US defaults, no teams, no Utah
  await S.stack.api("PUT", "/api/settings", { colorSets: null });
  const def = await patternGroups(page, id);
  expect(def).toEqual(["Everyday", ...studioGroups(null, new Date()).map(g => g[0]), "★ My sets"]);
  expect(def.length).toBe(2 + usDefaultHolidays().length);
  expect(def.join("|")).not.toMatch(/Utah|Utes|Mammoth|Teams/);
  await S.stack.api("PUT", "/api/settings", { colorSets: st.colorSets });
});

test("upgrade: controllers but not onboarded → a one-time dashboard banner, not the wizard", async ({ page }) => {
  await S.stack.api("PUT", "/api/settings", { onboarded: false, setupStep: null });
  await page.goto("/");
  await expect(page).not.toHaveURL(/setup/);
  const banner = page.locator("#setup-banner");
  await expect(banner).toContainText("Choose your holidays and teams");
  await shots(page, "12-dashboard-banner");
  await banner.getByRole("link", { name: "Choose" }).click();
  await stepIs(page, "holidays");
  await expect(page.locator(".csp-chip").first()).toBeVisible();
  await page.goto("/");
  await page.locator("#setup-banner [data-dismiss]").click();
  await expect(page.locator("#setup-banner")).toHaveCount(0);
  await until(async () => (await settings()).onboarded === true, { message: "dismiss saved" });
  await page.reload();
  await expect(page.locator(".ctl-card:not(.is-skeleton)").first()).toBeVisible();
  await expect(page.locator("#setup-banner")).toHaveCount(0);
});

test("upgrade: a wizard left half way says “Finish setting up” and resumes", async ({ page }) => {
  await S.stack.api("PUT", "/api/settings", { onboarded: false, setupStep: "location" });
  await page.goto("/");
  await expect(page.locator("#setup-banner")).toContainText("Finish setting up");
  await page.locator("#setup-banner").getByRole("link", { name: "Continue setup" }).click();
  await stepIs(page, "location");
  await S.stack.api("PUT", "/api/settings", { onboarded: true, setupStep: null });
});

test("settings: color sets section edits holidays and teams; Run setup again", async ({ page }) => {
  await page.goto("/settings.html#colorsets");
  const sec = page.locator("#colorsets");
  await expect(sec.locator("#cs-nh")).toHaveText("10");
  await expect(sec.locator("#cs-nt")).toHaveText("2");
  await sec.locator('#cs-holidays .csp-chip[data-id="earth-day"]').click();
  await expect(sec.locator("#cs-nh")).toHaveText("11");
  await sec.locator('[data-cstab="teams"]').click();
  await expect(sec.locator("#cs-teams")).toBeVisible();
  await sec.getByRole("button", { name: "Remove Denver Broncos" }).click();
  await sec.locator("#cs-teams [data-q]").fill("real madrid");
  await sec.locator('#cs-teams .csp-team:has-text("Real Madrid")').click();
  await expect(sec.locator("#cs-state")).toContainText("Saved");
  await until(async () => { const c = (await settings()).colorSets; return c.holidays.includes("earth-day") && JSON.stringify(c.teams) === JSON.stringify(["nhl-uta", "intl-rma"]); }, { message: "settings saved" });
  await sec.locator("#cs-teams [data-q]").fill("");
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await sec.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SHOTS, `onboarding-13-settings-colorsets-${w}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.reload();
  await expect(page.locator("#cs-nt")).toHaveText("2");
  await page.locator("[data-setup-again]").click();
  await stepIs(page, "welcome");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Let's set up your lights");
});
