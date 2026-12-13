// @soak 10 minutes (SOAK_MIN) with the dashboard, a studio and a live layout
// open, live views streaming and scripted actions. Every 30 s: server RSS/heap
// (after GC), open sockets and handles, each page's JS heap (after GC) and the
// controllers' connection counts. Fails on unbounded growth.
import { test, expect, useStack, sleep, record } from "../lib/fixtures.js";

const MIN = Number(process.env.SOAK_MIN || 10);
const S = useStack("soak", { serverEnv: { NODE_OPTIONS: "--expose-gc" } });

test("soak: pages open, live views streaming, scripted actions", async ({ newPage, guard, stack }) => {
  guard.allowNetwork();
  test.setTimeout((MIN + 5) * 60000);
  await stack.heal();
  const layout = await stack.api("POST", "/api/layouts", { name: "Soak", runs: Object.values(stack.ctl).map((c, i) => ({ controllerId: c.id, start: 0, count: c.leds, points: [[0, i * 100], [1000, i * 100]] })) });
  await stack.emu("roof", "/json/state", { psave: 1, n: "Soak A", o: true, seg: [{ id: 0, fx: 9 }] });
  await stack.emu("roof", "/json/state", { psave: 2, n: "Soak B", o: true, seg: [{ id: 0, fx: 0, col: [[0, 80, 255]] }] });

  const dash = await newPage(), studio = await newPage(), lay = await newPage();
  studio.on("dialog", d => d.accept());
  await dash.goto("/");
  await studio.goto(`/studio.html?c=${stack.ctl.mtrx.id}`);
  await expect(studio.locator("#status")).toContainText("256 LEDs", { timeout: 30000 });
  // V3: the Animate toggle lives on the stage (the old #anim checkbox is hidden)
  const animBtn = studio.locator("[data-animbtn]").first();
  if ((await animBtn.getAttribute("aria-pressed")) !== "true") await animBtn.click();
  await expect(animBtn).toHaveAttribute("aria-pressed", "true");
  await lay.goto(`/layout.html?id=${layout.id}`);
  await lay.waitForFunction(() => !!window.__layoutEditor?.S.layout);
  await lay.locator('#modeSeg [data-mode="live"]').click();
  const cdp = {};
  for (const [k, p] of Object.entries({ dash, studio, lay })) { cdp[k] = await p.context().newCDPSession(p); await cdp[k].send("Performance.enable"); }

  const samples = [];
  const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} took over ${ms} ms`)), ms))]);
  const sample = async (t) => within(sampleNow(t), 20000, "a sample");
  const sampleNow = async (t) => {
    await fetch(`http://127.0.0.1:${stack.debugPort}/gc`).catch(() => {});
    const d = await stack.debug();
    const pages = {};
    for (const [k, c] of Object.entries(cdp)) {
      await c.send("HeapProfiler.collectGarbage").catch(() => {});
      const m = Object.fromEntries((await c.send("Performance.getMetrics")).metrics.map(x => [x.name, x.value]));
      pages[k] = { heapMB: +(m.JSHeapUsedSize / 1e6).toFixed(2), nodes: m.Nodes, listeners: m.JSEventListeners };
    }
    const emu = {};
    for (const k of Object.keys(stack.ctl)) { const e = await stack.emuState(k); emu[k] = { conns: e.connections, ws: e.wsClients, live: e.liveClient }; }
    const s = { t, rssMB: +(d.rss / 1e6).toFixed(1), heapMB: +(d.heapUsed / 1e6).toFixed(2), connections: d.connections, sse: d.sse, handles: d.handles, pages, emu };
    samples.push(s);
    console.log(`soak t=${t}s rss=${s.rssMB}MB heap=${s.heapMB}MB conns=${s.connections} handles=${s.handles} pages=${Object.entries(pages).map(([k, v]) => `${k}:${v.heapMB}MB/${v.nodes}n`).join(" ")} emu=${Object.entries(emu).map(([k, v]) => `${k}:${v.conns}c/${v.ws}ws`).join(" ")}`);
  };

  // scripted actions, one every ~5 s, round robin
  let n = 0, stop = false, failures = 0;
  const actions = [
    () => studio.evaluate(() => { L = [newLayer({ fx: FX.indexOf("Rainbow"), col: [[Math.random() * 255 | 0, 100, 50]] }), newLayer({ start: 50, stop: 120, fx: FX.indexOf("Twinkle") })]; focus = 0; renderAll(); return send(); }),
    () => dash.locator(`.ctl-card[data-id="${stack.ctl.roof.id}"] .ctl-presets [data-ps]`).nth(n % 2).click({ timeout: 5000 }),
    () => dash.locator(`.ctl-card[data-id="${stack.ctl.mtrx.id}"]`).getByRole("slider", { name: "Brightness" }).fill(String(60 + (n * 37) % 190)),
    () => lay.locator(`#modeSeg [data-mode="${n % 2 ? "preview" : "live"}"]`).click(),
    () => stack.api("GET", "/api/status"),
    () => studio.locator("#library").click().then(() => studio.locator('#libdlg [data-lib="scenes"]').click()).then(() => studio.locator("#libclose").click()),
  ];
  const actor = (async () => {
    while (!stop) {
      try { await within(actions[n % actions.length](), 20000, "an action"); } catch (e) { failures++; console.log("soak action failed:", e.message.split("\n")[0]); }
      n++;
      await sleep(5000);
    }
  })();
  const t0 = Date.now();
  await sample(0);
  for (let i = 1; i <= MIN * 2; i++) {
    await sleep(30000);
    const t = Math.round((Date.now() - t0) / 1000);
    expect(t, "the machine stalled (slept?) between samples").toBeLessThan(i * 30 + 60);
    await sample(t);
  }
  stop = true; await actor;

  // growth check: the warm-up (first minute) is excluded; compare the start of
  // the steady state with the end
  const steady = samples.filter(s => s.t >= 60);
  const head = steady.slice(0, 3), tail = steady.slice(-3);
  const avg = (a, f) => a.reduce((x, s) => x + f(s), 0) / a.length;
  const growth = f => avg(tail, f) - avg(head, f);
  const summary = {
    minutes: MIN, samples: samples.length, actions: n, actionFailures: failures,
    serverRssMB: [samples[0].rssMB, samples.at(-1).rssMB, Math.max(...samples.map(s => s.rssMB))],
    serverHeapMB: [samples[0].heapMB, samples.at(-1).heapMB], serverHeapGrowthMB: +growth(s => s.heapMB).toFixed(2),
    serverConnections: [samples[0].connections, samples.at(-1).connections, Math.max(...samples.map(s => s.connections))],
    handles: [samples[0].handles, samples.at(-1).handles],
    pageHeapMB: Object.fromEntries(Object.keys(cdp).map(k => [k, [samples[0].pages[k].heapMB, samples.at(-1).pages[k].heapMB, +growth(s => s.pages[k].heapMB).toFixed(2)]])),
    pageNodes: Object.fromEntries(Object.keys(cdp).map(k => [k, [samples[0].pages[k].nodes, samples.at(-1).pages[k].nodes]])),
    emuConnections: Object.fromEntries(Object.keys(stack.ctl).map(k => [k, Math.max(...samples.map(s => s.emu[k].conns))])),
  };
  record("soak.json", { summary, samples });
  console.log("soak summary", JSON.stringify(summary));
  expect(failures, "scripted actions that failed").toBeLessThanOrEqual(Math.ceil(n * 0.05));
  if (steady.length >= 6) {
    expect(growth(s => s.heapMB), "server heap growth (MB)").toBeLessThan(15);
    expect(growth(s => s.rssMB), "server RSS growth (MB)").toBeLessThan(40);
    expect(growth(s => s.connections), "server sockets growth").toBeLessThan(4);
    expect(growth(s => s.handles), "server handles growth").toBeLessThan(10);
    for (const k of Object.keys(cdp)) {
      expect(growth(s => s.pages[k].heapMB), `${k} JS heap growth (MB)`).toBeLessThan(10);
      expect(growth(s => s.pages[k].nodes), `${k} DOM nodes growth`).toBeLessThan(2000);
    }
  }
  for (const k of Object.keys(stack.ctl)) expect(summary.emuConnections[k], `${k}: connections at once`).toBeLessThanOrEqual(8);
});
