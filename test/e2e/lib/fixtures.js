// Playwright fixtures shared by every spec.
//
//   import { test, expect } from "../lib/fixtures.js";
//   test("…", async ({ stack, page, open, guard }) => { … });
//
// - stack: the shared stack started in global-setup (or a private one: useStack())
// - every page opened through `page`, `open()` or `newPage()` is watched: an
//   uncaught page error fails the test; so does console.error, except the
//   404s for /glowsmith.json and /glowsmith.lock on a fresh controller (and the one-time look for
//   the pre-rename /wled-studio.json).
//   guard.allowNetwork() also allows the browser's own network-failure lines
//   (Failed to load resource: 5xx, WebSocket/EventSource connection failures),
//   for tests that unplug things on purpose.
import { test as base, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { Stack, OUT } from "./stack.js";

export { expect };
export const sleep = ms => new Promise(r => setTimeout(r, ms));

const KNOWN_404 = /\/(glowsmith\.json|glowsmith\.lock|wled-studio\.json)(\?|$)/;
const NETWORK_TEXT = /^Failed to load resource|WebSocket connection to .* failed|net::ERR_|EventSource's response|ERR_CONNECTION_REFUSED|ERR_EMPTY_RESPONSE/;

class Guard {
  constructor() { this.errors = []; this.network = false; this.allowed = []; this.notes = []; }
  allowNetwork() { this.network = true; }
  allow(re) { this.allowed.push(re); }
  watch(page, label = "") {
    const where = () => label || page.url().replace(/^https?:\/\/[^/]+/, "");
    page.on("pageerror", e => this.errors.push(`[${where()}] pageerror: ${e.stack || e.message}`));
    page.on("console", m => {
      if (m.type() !== "error") return;
      const text = m.text(), url = m.location()?.url || "";
      if (/status of 404/.test(text) && KNOWN_404.test(url)) return;
      // the flaky Porch answers 503 on purpose; the server retries reads twice, so a rare one still gets through
      if (/status of 503/.test(text) && /\/c\/c_prch\//.test(url)) return;
      if (this.network && NETWORK_TEXT.test(text)) return;
      if (this.allowed.some(re => re.test(text))) return;
      this.errors.push(`[${where()}] console.error: ${text}${url ? " @ " + url : ""}`);
    });
  }
}

let shared = null, privateStack = null;
const current = () => {
  if (privateStack) return privateStack;
  const desc = process.env.E2E_STACK;
  if (!desc) throw new Error("E2E_STACK not set: run through playwright (global-setup starts the stack)");
  return (shared ||= Stack.attach(desc));
};
// `stack` is the private stack of the running spec file (useStack) or the shared one
const stackProxy = new Proxy({}, {
  get(_, k) { const s = current(); const v = s[k]; return typeof v === "function" ? v.bind(s) : v; },
});
export const test = base.extend({
  stack: [async ({}, use) => { await use(stackProxy); }, { scope: "worker" }],

  guard: [async ({}, use) => {
    const g = new Guard();
    await use(g);
    expect(g.errors, "uncaught page errors / console errors").toEqual([]);
  }, { auto: true }],

  baseURL: async ({}, use) => use(current().url),

  context: async ({ context, guard }, use) => {
    context.on("page", p => { if (!p.__watched) { p.__watched = true; guard.watch(p); } });
    await use(context);
  },
  page: async ({ page, guard }, use) => {
    // `page` is created before context.on("page") above runs for it
    if (!page.__watched) { page.__watched = true; guard.watch(page); }
    await use(page);
  },

  // newPage({ viewport, ... }) → a page in its own context (another device)
  newPage: async ({ browser, guard }, use) => {
    const ctxs = [];
    await use(async (opts = {}) => {
      const ctx = await browser.newContext({ baseURL: current().url, viewport: { width: 1280, height: 900 }, ...opts });
      ctxs.push(ctx);
      const p = await ctx.newPage();
      p.__watched = true; guard.watch(p);
      return p;
    });
    for (const c of ctxs) await c.close().catch(() => {});
  },
});

// A private stack for one spec file (tests that kill or restart things).
//   const S = useStack("reliability");  … test(async ({}) => { S.stack … })
export function useStack(name, opts = {}) {
  const holder = { stack: null };
  test.beforeAll(async () => { holder.stack = privateStack = await Stack.start({ name, ...opts }); });
  test.afterAll(async () => { privateStack = null; await holder.stack?.stop(); });
  return holder;
}

// ---------- page helpers ----------
export async function waitDashboard(page) {
  await expect(page.locator("#cards .ctl-card:not(.is-skeleton)").first()).toBeVisible();
}
export const card = (page, id) => page.locator(`.ctl-card[data-id="${id}"]`);
export async function cardState(page, id) { return (await card(page, id).locator(".ctl-state b").textContent())?.trim(); }

export async function until(fn, { timeout = 15000, interval = 100, message = "condition" } = {}) {
  const t0 = Date.now(); let last;
  for (;;) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    if (Date.now() - t0 > timeout) throw new Error(`timed out after ${timeout} ms waiting for ${message} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
    await sleep(interval);
  }
}

// Reads the controller's presets.json from the emulator's flash: must be valid
// JSON (a damaged file is the worst thing the studio can do to a controller).
export async function presetsOk(stack, key) {
  const text = await stack.presetsFile(key);
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error(`presets.json on ${key} is not valid JSON: ${e.message}\n${text.slice(0, 500)}`); }
  expect(typeof j).toBe("object");
  for (const [k, v] of Object.entries(j)) {
    expect(Number.isInteger(+k) && +k >= 0 && +k <= 250, `preset id ${k}`).toBe(true);
    expect(v && typeof v === "object", `preset ${k} is an object`).toBe(true);
  }
  return j;
}

// results written by perf / soak specs (printed by the reporter at the end)
export function record(file, data) {
  fs.mkdirSync(OUT, { recursive: true });
  const f = path.join(OUT, file);
  let all = {};
  try { all = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
  Object.assign(all, data);
  // tmp + rename: a reader (or another run's record()) never sees a half-written
  // file, whose failed parse used to make the next record() drop every earlier entry
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 1));
  fs.renameSync(tmp, f);
}
