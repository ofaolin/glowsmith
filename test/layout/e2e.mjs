#!/usr/bin/env node
// End-to-end run of the layout designer against test/layout/mock-server.js.
//   PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs node test/layout/e2e.mjs [outDir]
// Drives desktop (1440×900) and phone (390×844): draw a roofline, set counts,
// sections, save + reload, live and preview modes, perf with 3000 bulbs.
// Exits non-zero on any failed check or console error.
import { createMockServer } from "./mock-server.js";
import path from "node:path";
import fs from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT || "playwright");
const OUT = path.resolve(process.argv[2] || "test/layout/out");
fs.mkdirSync(OUT, { recursive: true });
const PORT = 16000 + Math.floor(Math.random() * 900);
const mock = createMockServer({ leds: [300, 200], maxLive: 100 });
await new Promise(r => mock.server.listen(PORT, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " — " + detail : ""}`); };
const errors = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

const browser = await chromium.launch();
async function newPage(viewport, touch = false) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 2, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  page.on("console", m => { if (m.type() === "error") errors.push(`[${viewport.width}] ${m.text()}`); });
  page.on("pageerror", e => errors.push(`[${viewport.width}] pageerror ${e.message}`));
  return page;
}
const E = page => page.evaluate(() => !!window.__layoutEditor);
const st = (page, fn) => page.evaluate(fn);

try {
  // ------------------------------------------------ desktop
  const page = await newPage({ width: 1440, height: 900 });
  await page.goto(`${BASE}/layout.html`);
  await page.waitForFunction(() => window.__layoutEditor);
  await page.screenshot({ path: `${OUT}/01-empty-desktop.png` });
  check("empty state shows templates", await page.locator("#empty .lp-tpl").count() >= 6);

  // create blank layout via dialog
  await page.locator("#empty .lp-tpl", { hasText: "Blank" }).click();
  await page.fill("#newName", "Front of house");
  await page.screenshot({ path: `${OUT}/02-new-dialog.png` });
  await page.click("#newCreate");
  await page.waitForFunction(() => window.__layoutEditor.S.layout?.name === "Front of house");
  check("layout created", true);

  // draw a roofline with the path tool
  await page.keyboard.press("p");
  const box = await page.locator("#canvasWrap canvas").boundingBox();
  const P = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
  const pts = [[0.15, 0.62], [0.38, 0.28], [0.6, 0.62], [0.62, 0.62], [0.62, 0.72], [0.88, 0.72]];
  for (const [fx, fy] of pts) { const [x, y] = P(fx, fy); await page.mouse.click(x, y); await sleep(40); }
  await page.mouse.move(...P(0.9, 0.5));
  await page.screenshot({ path: `${OUT}/03-drawing-path.png` });
  await page.keyboard.press("Enter");
  let L = await st(page, () => window.__layoutEditor.S.layout);
  check("path run created", L.runs.length === 1 && L.runs[0].points.length === 6, `points=${L.runs[0]?.points.length}`);
  check("run got the first controller", L.runs[0].controllerId === "c_1");

  // set count through the panel
  const count = page.locator("#runProps .field", { hasText: "LED count" }).locator("input");
  await count.fill("150");
  await page.locator("#runProps .field", { hasText: "Name" }).locator("input").fill("Roofline");
  await sleep(100);
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("count set to 150", L.runs[0].count === 150);
  check("run renamed", L.runs[0].name === "Roofline");

  // second run on the second controller: a rectangle window
  await page.keyboard.press("r");
  await page.mouse.move(...P(0.25, 0.45)); await page.mouse.down(); await page.mouse.move(...P(0.32, 0.55), { steps: 5 }); await page.mouse.up();
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("rectangle run created", L.runs.length === 2 && L.runs[1].closed);
  await page.locator("#runProps select").first().selectOption("c_2");
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("controller changed", L.runs[1].controllerId === "c_2");

  // undo / redo
  await page.keyboard.press("Escape");
  await page.locator("#canvasWrap canvas").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("Control+z");
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("undo restores controller", L.runs[1].controllerId === "c_1");
  await page.keyboard.press("Control+Shift+z");
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("redo", L.runs[1].controllerId === "c_2");

  // vertex drag in select mode
  await page.keyboard.press("v");
  const [rx, ry] = P(0.38, 0.4);
  await page.mouse.click(...P(0.2, 0.546));     // select roofline edge
  L = await st(page, () => window.__layoutEditor.S);
  const v = await page.evaluate(() => { const { S, view } = window.__layoutEditor; const r = S.layout.runs.find(x => x.id === S.runId); return r ? view.toScreen(...r.points[1]) : null; });
  if (v) {
    await page.mouse.move(box.x + v[0], box.y + v[1]); await page.mouse.down(); await page.mouse.move(rx, ry - 30, { steps: 6 }); await page.mouse.up();
    const moved = await page.evaluate(() => window.__layoutEditor.S.layout.runs[0].points[1]);
    check("vertex dragged", Math.abs(moved[1] - L.layout.runs[0].points[1][1]) > 5);
  } else check("select run by clicking its edge", false);
  await page.screenshot({ path: `${OUT}/04-selected-run.png` });

  // sections: lasso the left half of the roofline
  await page.keyboard.press("s");
  await page.mouse.move(...P(0.1, 0.2)); await page.mouse.down();
  for (const [fx, fy] of [[0.385, 0.2], [0.385, 0.7], [0.1, 0.7], [0.1, 0.21]]) await page.mouse.move(...P(fx, fy), { steps: 4 });
  await page.mouse.up();
  const nsel = await page.evaluate(() => window.__layoutEditor.S.sel.size);
  check("lasso selects bulbs", nsel > 20, `selected ${nsel}`);
  await page.locator("#sectionsPane button", { hasText: "New section" }).click();
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("section created", L.sections.length >= 1 && L.sections[0].ranges.length >= 1, JSON.stringify(L.sections.map(s => s.ranges)));
  // typed ranges
  await page.locator("#sectionsPane button", { hasText: "Add" }).click();
  await sleep(50);
  const rng = page.locator("#sectionsPane input[data-ranges]").last();
  await rng.fill("100-149"); await rng.press("Enter");
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("typed section ranges", JSON.stringify(L.sections[L.sections.length - 1].ranges) === "[[100,150]]");
  await page.screenshot({ path: `${OUT}/05-sections.png` });

  // apply sections → controller segments
  await page.locator("#sectionsPane .lp-apply button").first().click();
  await page.waitForSelector("#applyBody .lp-seglist");
  await page.screenshot({ path: `${OUT}/06-apply-dialog.png` });
  await page.click("#applyGo");
  await sleep(300);
  const segs = mock.state.wleds.get("c_1").st.seg;
  check("segments applied to controller", segs.length === L.sections.filter(s => s.controllerId === "c_1").reduce((n, s) => n + s.ranges.length, 0), JSON.stringify(segs.map(s => [s.start, s.stop])));

  // autosave + reload
  await page.waitForFunction(() => document.querySelector("#saveState").dataset.state === "saved", null, { timeout: 5000 });
  const saved = mock.state.layouts.get(L.id);
  check("autosaved to server", saved && saved.runs.length === 2 && saved.sections.length === L.sections.length);
  await page.reload();
  await page.waitForFunction(() => window.__layoutEditor?.S.layout);
  L = await st(page, () => window.__layoutEditor.S.layout);
  check("reload keeps drawing", L.runs.length === 2 && L.runs[0].count === 150);

  // save failure → local draft, then recovery
  mock.state.failPut = true;
  await page.evaluate(() => { const E = window.__layoutEditor; E.commit(E.M.updateRun(E.S.layout, E.S.layout.runs[0].id, { name: "Offline edit" })); });
  await page.waitForFunction(() => document.querySelector("#saveState").dataset.state === "error", null, { timeout: 5000 });
  const draft = await page.evaluate(id => localStorage.getItem(`glowsmith.layout.draft.${id}`), L.id);
  check("failed save keeps a local draft", draft && draft.includes("Offline edit"));
  await page.screenshot({ path: `${OUT}/07-save-error.png` });
  mock.state.failPut = false;
  await page.waitForFunction(() => document.querySelector("#saveState").dataset.state === "saved", null, { timeout: 10000 });
  check("save recovers when the server is back", mock.state.layouts.get(L.id).runs[0].name === "Offline edit");

  // live mode
  await page.keyboard.press("2");
  await page.waitForFunction(() => window.__layoutEditor.view.frames.size >= 2, null, { timeout: 5000 });
  await sleep(400);
  await page.screenshot({ path: `${OUT}/08-live.png` });
  const fr = await page.evaluate(() => { const f = window.__layoutEditor.view.frames.get("c_1"); return { len: f.rgb.length, n: f.ledCount }; });
  check("live frames (downsampled) arrive", fr.len === 300 && fr.n === 300, JSON.stringify(fr));
  check("only one live client per controller", mock.state.wleds.get("c_1").clients.size === 1);

  // preview mode + effect picker
  await page.keyboard.press("3");
  await page.waitForFunction(() => [...window.__layoutEditor.S.sources.values()].every(s => s.status === "preview" || s.status === "engine-fallback"), null, { timeout: 8000 });
  await sleep(300);
  const before = mock.state.wleds.get("c_1").posts.length;
  const fxSel = page.locator("#modebar select").first();
  const opts = await fxSel.locator("option").allTextContents();
  check("effect picker lists engine effects", opts.length > 10, `${opts.length} options`);
  await fxSel.selectOption({ label: opts.find(o => /Rainbow/.test(o)) || opts[2] });
  await sleep(500);
  await page.screenshot({ path: `${OUT}/09-preview.png` });
  check("preview doesn't touch the lights", mock.state.wleds.get("c_1").posts.length === before);
  const status = await page.evaluate(() => [...window.__layoutEditor.S.sources.values()].map(s => s.status));
  check("preview uses the wasm engine", status.every(s => s === "preview"), status.join(","));

  // identify
  await page.keyboard.press("1");
  await page.keyboard.press("i");
  const b0 = await page.evaluate(() => { const { view } = window.__layoutEditor, g = view.geom; return view.toScreen(g.x[10], g.y[10]); });
  await page.mouse.click(box.x + b0[0], box.y + b0[1]);
  await sleep(300);
  const seg0 = mock.state.wleds.get("c_1").st.seg[0];
  check("identify lights a single LED", seg0.stop - seg0.start === 1, JSON.stringify([seg0.start, seg0.stop]));
  await page.keyboard.press("v");
  await sleep(300);
  const restored = mock.state.wleds.get("c_1").st.seg;
  check("identify restores the segments", restored.length === segs.length && restored[0].stop - restored[0].start > 1);

  // labels + help
  await page.keyboard.press("n");
  await page.screenshot({ path: `${OUT}/10-labels.png` });
  await page.keyboard.press("?");
  await page.screenshot({ path: `${OUT}/11-help.png` });
  await page.keyboard.press("Escape");

  // ------------------------------------------------ perf: 3000 bulbs
  const perf = await page.evaluate(async () => {
    const { S, view, M, commit, setMode } = window.__layoutEditor;
    const runs = [];
    for (let i = 0; i < 30; i++) runs.push({ id: "p" + i, controllerId: i % 2 ? "c_2" : "c_1", start: (i >> 1) * 100, count: 100, points: [[100, 100 + i * 24], [800, 80 + i * 24], [1500, 120 + i * 24]], bulbSize: 8 });
    commit(M.normalizeLayout({ ...S.layout, runs, sections: [] }));
    setMode("design"); view.fit();
    view.setMode("live");
    await new Promise(r => setTimeout(r, 1000));   // glow sprites are built in idle time
    const frame = new Uint8Array(1500 * 3);
    const times = [];
    for (let k = 0; k < 120; k++) {
      for (let j = 0; j < frame.length; j++) frame[j] = (j * 7 + k * 13) & 255;
      view.setFrame("c_1", frame, 1500); view.setFrame("c_2", frame, 1500);
      const t = performance.now(); view.draw(); view.ctx.getImageData(0, 0, 1, 1); times.push(performance.now() - t);   // getImageData: include rasterization
    }
    times.sort((a, b) => a - b);
    // rAF-driven fps while frames stream
    let n = 0; const t0 = performance.now();
    await new Promise(res => { const tick = () => { view.setFrame("c_1", frame, 1500); n++; if (performance.now() - t0 < 2000) requestAnimationFrame(tick); else res(); }; requestAnimationFrame(tick); });
    return { bulbs: view.geom.n, median: times[60], p95: times[114], fps: n / 2, draws: view.stats.frames };
  });
  check("3000 bulbs at 2× DPR render < 33 ms/frame incl. raster (median, headless CPU raster)", perf.median < 33, `${perf.bulbs} bulbs: median ${perf.median.toFixed(2)} ms, p95 ${perf.p95.toFixed(2)} ms, ~${perf.fps} rAF fps`);
  await page.screenshot({ path: `${OUT}/12-perf-3000.png` });
  fs.writeFileSync(`${OUT}/perf.json`, JSON.stringify(perf, null, 1));

  // ------------------------------------------------ phone
  const ph = await newPage({ width: 390, height: 844 }, true);
  await ph.goto(`${BASE}/layout.html`);
  await ph.waitForFunction(() => window.__layoutEditor?.S.layout);
  await sleep(300);
  await ph.screenshot({ path: `${OUT}/20-phone.png` });
  const hasHScroll = await ph.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
  check("phone: no horizontal scroll", !hasHScroll);
  // draw with taps
  await ph.evaluate(() => { const { S, commit, M } = window.__layoutEditor; commit(M.normalizeLayout({ ...S.layout, runs: [] })); });
  await ph.locator('#tools [data-tool="path"]').tap();
  const pb = await ph.locator("#canvasWrap canvas").boundingBox();
  for (const [fx, fy] of [[0.1, 0.5], [0.5, 0.2], [0.9, 0.5]]) { await ph.touchscreen.tap(pb.x + pb.width * fx, pb.y + pb.height * fy); await sleep(350); }
  await ph.screenshot({ path: `${OUT}/21-phone-drawing.png` });
  await ph.locator('#drawBar [data-draw="done"]').tap();
  const pl = await ph.evaluate(() => window.__layoutEditor.S.layout.runs);
  check("phone: tap-draw a path", pl.length === 1 && pl[0].points.length === 3, `points=${pl[0]?.points.length}`);
  await ph.locator("#sheetHandle").tap();
  await sleep(400);
  await ph.screenshot({ path: `${OUT}/22-phone-sheet.png` });
  check("phone: bottom sheet opens", (await ph.locator("#panel").getAttribute("data-open")) === "true");
  await ph.locator("#sheetHandle").tap();
  await ph.locator('#modeSeg [data-mode="live"]').tap();
  await sleep(900);
  await ph.screenshot({ path: `${OUT}/23-phone-live.png` });
} catch (e) {
  check("e2e run", false, e.stack);
} finally {
  await browser.close();
  await mock.close();
}
const ignorable = e => /WebSocket connection .* failed|ERR_CONNECTION_REFUSED|status of 500/.test(e);   // 500s: the deliberate save-failure test
const real = errors.filter(e => !ignorable(e));
check("zero console errors", real.length === 0, real.slice(0, 5).join(" | "));
const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed; screenshots in ${OUT}`);
process.exit(failed.length ? 1 : 0);
