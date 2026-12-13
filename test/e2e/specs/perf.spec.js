// @perf Responsiveness on a phone-sized viewport (390×844) with 4× CPU
// throttling: time to first meaningful content per page, interaction latency
// (Event Timing, INP-like), long tasks, preview frame rates (studio build strip,
// layout view with 1000+ bulbs). Numbers go to out/perf.json and the summary
// table printed after the run. Targets are reported; only gross misses fail.
import { test, expect, record, sleep } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ stack }) => { await stack.heal(); });

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const T = { ttfmc: 1500, inp: 200, fps: 30 };

// event timing + long tasks, installed before any page script runs
const OBSERVE = () => {
  window.__perf = { events: [], long: [] };
  try {
    new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.interactionId) window.__perf.events.push({ name: e.name, d: e.duration, id: e.interactionId, target: e.target?.id || e.target?.className || e.target?.tagName }); })
      .observe({ type: "event", durationThreshold: 16, buffered: true });
  } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__perf.long.push({ at: e.startTime, d: e.duration }); }).observe({ type: "longtask", buffered: true }); } catch {}
};

async function phonePage(newPage, rate) {
  const p = await newPage(PHONE);
  await p.addInitScript(OBSERVE);
  p.on("dialog", d => d.accept());
  const cdp = await p.context().newCDPSession(p);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  p.__cdp = cdp;
  return p;
}
const perf = p => p.evaluate(() => window.__perf);
const inpOf = evs => { const by = new Map(); for (const e of evs) by.set(e.id, Math.max(by.get(e.id) || 0, e.d)); return [...by.values()]; };
const maxOr0 = a => a.length ? Math.max(...a) : 0;

const PAGES = [
  ["dashboard", "/", () => !![...document.querySelectorAll(".ctl-card:not(.is-skeleton) .ctl-state b")].find(b => /^(On|Off)$/.test(b.textContent))],
  ["studio", "/studio.html?c=c_roof", () => /LEDs/.test(document.querySelector("#status")?.textContent || "") && document.querySelectorAll("#layers .lrow").length > 0],
  ["layouts", "/layout.html", () => !!window.__layoutEditor && (window.__layoutEditor.S.layout ? window.__layoutEditor.view.geom?.n > 0 : !document.querySelector("#empty")?.hidden)],
  ["schedules", "/schedules.html", () => document.querySelector("#list")?.getAttribute("aria-busy") === "false"],
  ["settings", "/settings.html", () => document.querySelector("#ctl-list")?.getAttribute("aria-busy") === "false" && !!document.querySelector(".ctl-row[data-id]")],
];

test("time to first meaningful content, 390×844, 4× CPU", async ({ newPage, stack }) => {
  test.setTimeout(180000);
  await stack.api("POST", "/api/layouts", { name: "Perf house", runs: [{ controllerId: stack.ctl.roof.id, start: 0, count: 300, points: [[100, 400], [800, 150], [1500, 400]] }] });
  for (const [name, url, ready] of PAGES) {
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const p = await phonePage(newPage, 4);
      if (i === 0) { await p.goto(url); await p.waitForFunction(ready, null, { timeout: 30000 }); await p.goto("about:blank"); }  // warm the HTTP cache like a returning user
      await p.goto(url, { waitUntil: "commit" });
      const at = await (await p.waitForFunction(`(${ready})() && performance.now()`, null, { timeout: 30000, polling: 16 })).jsonValue();
      const long = (await perf(p)).long;
      runs.push({ at, longN: long.length, longMax: maxOr0(long.map(l => l.d)) });
      await p.context().close();
    }
    const med = runs.map(r => r.at).sort((a, b) => a - b)[1];
    const lmax = Math.max(...runs.map(r => r.longMax));
    record("perf.json", {
      [`TTFMC ${name} (4× CPU, phone)`]: { value: med, unit: "ms", target: `< ${T.ttfmc}`, ok: med < T.ttfmc, note: `runs ${runs.map(r => Math.round(r.at)).join("/")}; long tasks during load: ${runs.map(r => r.longN).join("/")}, longest ${Math.round(lmax)} ms` },
    });
    expect(med, `${name} first meaningful content`).toBeLessThan(6000);
  }
});

test("interaction latency (Event Timing) for common actions, 4× CPU", async ({ newPage, stack }) => {
  test.setTimeout(240000);
  const results = {};
  const measure = async (p, label, act) => {
    await p.evaluate(() => { window.__perf.events = []; });
    await act();
    await sleep(600);
    const ev = (await perf(p)).events;
    const vals = inpOf(ev);
    results[label] = { value: maxOr0(vals), events: ev };
  };
  // dashboard
  const d = await phonePage(newPage, 4);
  await d.goto("/");
  await d.waitForFunction(PAGES[0][2], null, { timeout: 30000 });
  await sleep(1500);
  const roof = d.locator(`.ctl-card[data-id="${stack.ctl.mtrx.id}"]`);
  await measure(d, "dashboard: brightness slider tap", () => roof.getByRole("slider", { name: "Brightness" }).click({ position: { x: 30, y: 5 } }));
  await measure(d, "dashboard: power switch tap", () => d.locator(`.ctl-card[data-id="${stack.ctl.prch.id}"]`).getByRole("switch").click());
  await sleep(3000);
  await d.locator(`.ctl-card[data-id="${stack.ctl.prch.id}"]`).getByRole("switch").click().catch(() => {});
  await measure(d, "dashboard: open a controller's settings", () => d.locator(`.ctl-card[data-id="${stack.ctl.roof.id}"] [data-edit]`).click());
  await d.keyboard.press("Escape");
  // studio
  const s = await phonePage(newPage, 4);
  await s.goto(`/studio.html?c=${stack.ctl.roof.id}`);
  await s.waitForFunction(PAGES[1][2], null, { timeout: 30000 });
  await s.waitForFunction(() => started === true, null, { timeout: 45000 });
  await sleep(1500);
  await measure(s, "studio: + Layer", async () => { await s.locator("#addlayer").click(); await s.locator('#addmenu [data-add="empty"]').click(); });
  await s.locator('.st-ptabs [data-ptab="edit"]').click();
  await measure(s, "studio: open effect picker", () => s.locator('#editor [data-act="pickfx"]').click());
  await measure(s, "studio: pick an effect", () => s.locator("#fxlist .fxi").nth(5).click());
  await s.locator("#fxdone").click();
  await measure(s, "studio: open the library", () => s.locator("#library").click());
  await s.locator("#libclose").click();
  await s.locator('.st-ptabs [data-ptab="layers"]').click();
  await measure(s, "studio: select a layer", () => s.locator("#layers .lrow").last().locator(".lsw").click());
  // schedules
  const sc = await phonePage(newPage, 4);
  await sc.goto("/schedules.html");
  await sc.waitForFunction(PAGES[3][2], null, { timeout: 30000 });
  await sleep(1000);
  await measure(sc, "schedules: open New schedule", () => sc.getByRole("button", { name: "New schedule" }).first().click());
  await measure(sc, "schedules: pick Sunset", () => sc.locator('[data-trig] [data-v="sunset"]').click());
  // layouts
  const l = await phonePage(newPage, 4);
  await l.goto("/layout.html");
  await l.waitForFunction(PAGES[2][2], null, { timeout: 30000 });
  await sleep(1000);
  await measure(l, "layouts: switch to Preview", () => l.locator('#modeSeg [data-mode="preview"]').click());
  await measure(l, "layouts: Sections tab", () => l.locator("#sheetHandle").click().then(() => l.locator("#tab-sections").click()));
  for (const [k, v] of Object.entries(results)) {
    const worst = v.events.sort((a, b) => b.d - a.d)[0];
    record("perf.json", { [`INP ${k}`]: { value: v.value, unit: "ms", target: `< ${T.inp}`, ok: v.value < T.inp, note: worst ? `slowest: ${worst.name} on ${worst.target}` : "no event ≥16 ms" } });
  }
  for (const [k, v] of Object.entries(results)) expect(v.value, k).toBeLessThan(1000);
});

async function fpsStudio(newPage, stack, rate) {
  const p = await phonePage(newPage, rate);
  await p.goto(`/studio.html?c=${stack.ctl.roof.id}`);
  await p.waitForFunction(PAGES[1][2], null, { timeout: 30000 });
  await p.waitForFunction(() => started === true, null, { timeout: 45000 });
  // a busy build: 8 animated layers
  await p.evaluate(() => {
    const fx = ["Rainbow", "Colorloop", "Twinkle", "Fireworks", "Running", "Scanner", "Theater", "Ripple"].map(n => FX.indexOf(n)).filter(i => i > 0);
    L = fx.map((f, i) => newLayer({ start: i * 37, stop: Math.min(COUNT, i * 37 + 80), fx: f })); focus = 0; renderAll();
  });
  await p.evaluate(() => setAnimate(true));
  await sleep(1500);
  const r = await p.evaluate(() => new Promise(res => {
    let draws = 0, raf = 0, worst = 0, last = performance.now();
    const orig = window.drawBuildNow; window.drawBuildNow = (...a) => { draws++; return orig(...a); };
    const tick = t => { raf++; worst = Math.max(worst, t - last); last = t; if (t - t0 < 4000) requestAnimationFrame(tick); else { window.drawBuildNow = orig; res({ fps: draws / 4, rafFps: raf / 4, worstFrame: worst }); } };
    const t0 = performance.now(); requestAnimationFrame(tick);
  }));
  const long = (await perf(p)).long.filter(x => x.at > 0);
  await p.context().close();
  return { ...r, long: long.length };
}

async function fpsLayout(newPage, stack, rate) {
  const runs = [0, 1, 2, 3].map(i => ({ controllerId: stack.ctl.roof.id, start: 0, count: 300, points: [[100, 100 + i * 200], [1500, 100 + i * 200]] }));
  runs.push({ controllerId: stack.ctl.mtrx.id, start: 0, count: 256, shape: "matrix", matrix: { x: 600, y: 300, w: 400, h: 400, cols: 16, rows: 16, serpentine: true, origin: "tl", vertical: false } });
  const l = await stack.api("POST", "/api/layouts", { name: "Perf 1456 bulbs", runs });
  const p = await phonePage(newPage, rate);
  await p.goto(`/layout.html?id=${l.id}`);
  await p.waitForFunction(() => window.__layoutEditor?.view.geom?.n >= 1000, null, { timeout: 30000 });
  await p.locator('#modeSeg [data-mode="preview"]').click();
  await p.waitForFunction(() => window.__layoutEditor.view.frames.size >= 2, null, { timeout: 30000 });
  await sleep(1500);
  const r = await p.evaluate(() => new Promise(res => {
    const v = window.__layoutEditor.view; let draws = 0, ms = 0; const orig = v.draw.bind(v);
    v.draw = () => { const t = performance.now(); orig(); ms += performance.now() - t; draws++; };
    setTimeout(() => { v.draw = orig; res({ fps: draws / 4, drawMs: ms / Math.max(1, draws), n: v.geom.n }); }, 4000);
  }));
  const long = (await perf(p)).long;
  await p.context().close();
  await stack.api("DELETE", `/api/layouts/${l.id}`);
  return { ...r, long: long.length };
}

test("preview frame rates: studio build strip and a 1456-bulb layout", async ({ newPage, stack }) => {
  test.setTimeout(240000);
  for (const rate of [1, 4]) {
    const s = await fpsStudio(newPage, stack, rate);
    record("perf.json", { [`FPS studio build strip, 8 animated layers (${rate}× CPU)`]: { value: s.fps, unit: "fps", target: rate === 1 ? "≥ 30 (capped at 60)" : "report", ok: rate === 1 ? s.fps >= 28 : undefined, note: `page rAF ${s.rafFps} fps, worst frame ${Math.round(s.worstFrame)} ms, long tasks ${s.long}` } });
    const l = await fpsLayout(newPage, stack, rate);
    record("perf.json", { [`FPS layout preview, ${l.n} bulbs (${rate}× CPU)`]: { value: l.fps, unit: "fps", target: rate === 1 ? "≥ 30 (capped at 60)" : "report", ok: rate === 1 ? l.fps >= 28 : undefined, note: `draw ${l.drawMs.toFixed(1)} ms/frame, long tasks ${l.long}` } });
    if (rate === 1) { expect(s.fps).toBeGreaterThan(15); expect(l.fps).toBeGreaterThan(15); }
  }
});
