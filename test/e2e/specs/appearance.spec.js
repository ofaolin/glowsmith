// Appearance: the collapsible sidebar, themes (persisted per browser, applied
// before first paint), the phone tab bar, and the dashboard header's actions.
import { test, expect, waitDashboard } from "../lib/fixtures.js";

const PAGES = ["/", "/layout.html", "/schedules.html", "/settings.html"];

test("sidebar: nav with the current page, collapse persists across reloads and pages", async ({ page }) => {
  await page.goto("/");
  await waitDashboard(page);
  const side = page.getByRole("navigation", { name: "Main" });
  await expect(side).toHaveClass(/sidebar/);
  await expect(side.getByRole("link", { name: "Dashboard", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".tabbar")).toBeHidden();
  const toggle = side.locator(".sb-collapse");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const w0 = (await side.boundingBox()).width;
  expect(w0).toBeGreaterThan(200);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("html")).toHaveAttribute("data-sidebar", "collapsed");
  await expect.poll(async () => (await side.boundingBox()).width).toBeLessThan(80);
  // the rail shows a tooltip for its icons
  await side.getByRole("link", { name: "Schedules" }).hover();
  await expect(page.locator(".sb-tip")).toHaveText("Schedules");

  for (const p of PAGES) {
    await page.goto(p);
    await expect(page.locator("html")).toHaveAttribute("data-sidebar", "collapsed");
    await expect(page.locator(".sb-collapse")).toHaveAttribute("aria-expanded", "false");
    // content starts right of the rail
    expect((await page.locator("#main").boundingBox()).x).toBeGreaterThanOrEqual(60);
  }
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-sidebar", "collapsed");

  // keyboard: the toggle is a real button; Ctrl+\ flips it too
  await page.locator(".sb-collapse").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-sidebar", "expanded");
  await page.keyboard.press("Control+\\");
  await expect(page.locator("html")).toHaveAttribute("data-sidebar", "collapsed");
  await page.keyboard.press("Control+\\");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-sidebar", "expanded");
});

test("tablets start with the collapsed rail", async ({ newPage }) => {
  const p = await newPage({ viewport: { width: 820, height: 1180 } });
  await p.goto("/schedules.html");
  await expect(p.locator("html")).toHaveAttribute("data-sidebar", "collapsed");
  await expect(p.locator(".sidebar")).toBeVisible();
  await expect(p.locator(".tabbar")).toBeHidden();
  expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("theme: picked in Settings, persists, and is on <html> before first paint", async ({ page, stack }) => {
  await page.goto("/settings.html#appearance");
  const ember = page.locator('.theme-card:has(input[value="ember"])');
  await ember.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "ember");
  await expect(page.locator('input[value="ember"]')).toBeChecked();
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).toBe("rgb(17, 14, 12)");

  // every page: the inline <head> script sets the theme before the body is parsed
  await page.addInitScript(() => {
    new MutationObserver((_, obs) => {
      if (document.body && !window.__themeAtBody) { window.__themeAtBody = document.documentElement.dataset.theme || "none"; obs.disconnect(); }
    }).observe(document, { childList: true, subtree: true });
  });
  // the studio needs ?c= (without it the page redirects to the first controller, racing the evaluate)
  for (const p of [...PAGES, `/studio.html?c=${stack.ctl.roof.id}`, "/setup.html"]) {
    await page.goto(p);
    expect(await page.evaluate(() => window.__themeAtBody), p).toBe("ember");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "ember");
  }

  // quick switch in the sidebar footer
  await page.goto("/schedules.html");
  await page.locator(".sb-theme").click();
  await page.getByRole("menuitemradio", { name: "Daylight" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "daylight");
  await expect(page.locator(".sb-theme")).toHaveAttribute("aria-label", /Daylight/);
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "daylight");
  // canvas tokens stay dark in the light theme
  const cv = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--canvas-bg").trim());
  expect(cv).toBe("#10131a");
  // themechange fires for canvases
  const ev = await page.evaluate(() => new Promise(r => {
    document.addEventListener("themechange", e => r(e.detail.theme), { once: true });
    document.querySelector(".sb-theme").click();
    document.querySelector('[data-theme-id="midnight"]').click();
  }));
  expect(ev).toBe("midnight");
});

test("first visit follows the device's light/dark setting until a theme is picked", async ({ newPage }) => {
  const p = await newPage({ colorScheme: "light" });
  await p.goto("/schedules.html");
  await expect(p.locator("html")).toHaveAttribute("data-theme", "daylight");
  const d = await newPage({ colorScheme: "dark" });
  await d.goto("/schedules.html");
  await expect(d.locator("html")).toHaveAttribute("data-theme", "midnight");
});

test("dashboard header has no Add controller button", async ({ page }) => {
  await page.goto("/");
  await waitDashboard(page);
  const actions = page.locator(".page-head .page-actions");
  await expect(actions.getByRole("button", { name: "All on" })).toBeVisible();
  await expect(actions.getByRole("button", { name: /Add controller/ })).toHaveCount(0);
  // still reachable from Settings
  await page.goto("/settings.html#controllers");
  await expect(page.locator("#controllers").getByRole("button", { name: "Add controller" })).toBeVisible();
});

test("phones: bottom tab bar and a slim top bar, no sidebar, no sideways scroll", async ({ newPage }) => {
  const p = await newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  for (const path of PAGES) {
    await p.goto(path);
    const tabs = p.locator(".tabbar");
    await expect(tabs).toBeVisible();
    await expect(p.locator(".sidebar")).toBeHidden();
    await expect(p.locator(".app-header")).toBeVisible();
    await expect(p.locator(".app-header .conn")).toHaveCount(1);
    await expect(p.locator(".app-header .sb-theme")).toBeVisible();
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), path).toBe(true);
  }
  await p.goto("/settings.html");
  await expect(p.locator(".tabbar").getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await p.locator(".tabbar").getByRole("link", { name: "Schedules" }).tap();
  await expect(p).toHaveURL(/schedules\.html/);
});
