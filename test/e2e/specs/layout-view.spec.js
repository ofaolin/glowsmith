// Dashboard Layout view: several layouts placed on one blueprint canvas, lit
// live; Edit arranges them (move / scale / rotate / add / remove) and saves
// the arrangement as the view "main" (/api/views).
import fs from "node:fs";
import path from "node:path";
import { test, expect, until, sleep } from "../lib/fixtures.js";
import { OUT } from "../lib/stack.js";

test.describe.configure({ mode: "serial" });

const SHOTS = path.join(OUT, "screens");
const E = (page, fn, arg) => page.evaluate(fn, arg);
const LV = "#layoutView";
const shot = async (page, name, el) => {
  fs.mkdirSync(SHOTS, { recursive: true });
  await sleep(400);
  await (el ? page.locator(el) : page).screenshot({ path: path.join(SHOTS, `layout-view-${name}.png`) });
};
const ready = async page => {
  await expect(page.locator(`${LV} canvas`)).toBeVisible({ timeout: 15000 });
  await page.waitForFunction(() => window.__layoutView?.view?.layout?.runs.length > 0);
};
const items = page => E(page, () => window.__layoutView.items.map(i => ({ ...i })));
const handles = (page, id) => E(page, id => window.__layoutView.handles(id), id);
const getView = async stack => { try { return await stack.api("GET", "/api/views/main"); } catch (e) { if (e.status === 404) return null; throw e; } };
const close = (a, b, eps) => expect(Math.abs(a - b), `${a} ≈ ${b}`).toBeLessThanOrEqual(eps);

// a synthetic photo + its "wireframe" (transparent PNG with blue lines), made in the browser
async function pictures(page) {
  return E(page, async () => {
    const enc = async c => { const b = await c.convertToBlob({ type: "image/png" }); const u8 = new Uint8Array(await b.arrayBuffer()); let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return "data:image/png;base64," + btoa(s); };
    const photo = new OffscreenCanvas(800, 450), p = photo.getContext("2d");
    p.fillStyle = "#1d2a3a"; p.fillRect(0, 0, 800, 450);
    p.fillStyle = "#3a3030"; p.beginPath(); p.moveTo(120, 230); p.lineTo(400, 70); p.lineTo(680, 230); p.closePath(); p.fill();
    p.fillStyle = "#5a5048"; p.fillRect(160, 230, 480, 190);
    const wire = new OffscreenCanvas(800, 450), w = wire.getContext("2d");
    w.strokeStyle = "#6aa8ff"; w.lineWidth = 3;
    w.beginPath(); w.moveTo(120, 230); w.lineTo(400, 70); w.lineTo(680, 230); w.lineTo(120, 230); w.rect(160, 230, 480, 190); w.rect(250, 280, 80, 70); w.rect(470, 280, 80, 70); w.stroke();
    const tree = new OffscreenCanvas(400, 600), t = tree.getContext("2d");
    t.strokeStyle = "#8be0b6"; t.lineWidth = 3; t.beginPath(); t.moveTo(200, 40); t.lineTo(360, 540); t.lineTo(40, 540); t.closePath(); t.stroke();
    return { photo: await enc(photo), wire: await enc(wire), tree: await enc(tree) };
  });
}

let A, B, C;
async function seed(stack, page) {
  for (const v of (await stack.api("GET", "/api/views")).views) await stack.api("DELETE", `/api/views/${v.id}`);
  for (const l of (await stack.api("GET", "/api/layouts")).layouts) await stack.api("DELETE", `/api/layouts/${l.id}`);
  const pic = await pictures(page);
  const roof = stack.ctl.roof.id, mtrx = stack.ctl.mtrx.id;
  A = (await stack.api("POST", "/api/layouts", {
    name: "Front of house", canvas: { w: 1600, h: 900 },
    background: { src: pic.photo, x: 0, y: 0, w: 1600, h: 900, opacity: 0.8, style: "wireframe", wire: pic.wire, detail: 0.5, lineColor: "accent" },
    runs: [{ id: "r1", name: "Roof", controllerId: roof, start: 0, count: 150, points: [[240, 460], [800, 140], [1360, 460]], bulbSize: 12 }],
  })).id;
  B = (await stack.api("POST", "/api/layouts", {
    name: "Tree", canvas: { w: 800, h: 1200 },
    background: { src: pic.tree, x: 0, y: 0, w: 800, h: 1200, opacity: 0.7 },
    runs: [{ id: "r1", name: "Tree", controllerId: roof, start: 150, count: 150, points: [[400, 80], [720, 1080], [80, 1080], [400, 80]], bulbSize: 12 }],
  })).id;
  C = (await stack.api("POST", "/api/layouts", {
    name: "Matrix panel", canvas: { w: 600, h: 600 },
    runs: [{ id: "m1", name: "Panel", controllerId: mtrx, start: 0, count: 256, shape: "matrix", matrix: { x: 50, y: 50, w: 500, h: 500, cols: 16, rows: 16, serpentine: true, origin: "tl" }, bulbSize: 18 }],
  })).id;
}

test.beforeAll(async ({ stack, browser }) => {
  await stack.heal();
  const ctx = await browser.newContext({ baseURL: stack.url });
  const page = await ctx.newPage();
  await page.goto("/settings.html");
  await seed(stack, page);
  await ctx.close();
});

test("dashboard shows the Layout view: every layout side by side until a view is saved", async ({ page, stack }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await ready(page);
  await expect(page.locator(`${LV} .px-label`)).toHaveText("Layout view");
  await expect(page.getByText("House view")).toHaveCount(0);
  expect(await getView(stack)).toBeNull();
  const it = await items(page);
  expect(it.map(i => i.layoutId).sort()).toEqual([A, B, C].sort());
  // side by side: increasing x, nothing written to the server
  const xs = it.sort((a, b) => a.z - b.z).map(i => i.x);
  expect(xs).toEqual([...xs].sort((a, b) => a - b));
  // two backgrounds (wireframe + photo), both drawn; names under each layout
  const comp = await E(page, () => ({ bgs: window.__layoutView.view.layout.backgrounds.map(b => b.style), labels: window.__layoutView.view.opts.itemLabels.map(l => l.text) }));
  expect(comp.bgs.sort()).toEqual(["photo", "wireframe"]);
  expect(comp.labels.sort()).toEqual(["Front of house", "Matrix panel", "Tree"]);
  await shot(page, "desktop-view-default", LV);
});

test("live frames light every placed layout (one controller in two layouts)", async ({ page, stack }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await ready(page);
  await page.locator(LV).scrollIntoViewIfNeeded();
  await until(async () => (await stack.emuState("roof")).liveClient, { message: "roof live view requested" });
  // bright bulbs inside each layout's part of the composed drawing
  const lit = await until(() => E(page, () => {
    const v = window.__layoutView.view, L = v.layout, g = v.geom, c = v.canvas, x = c.getContext("2d");
    if (!v.frames.size) return null;
    const out = {};
    for (const p of L.parts) {
      let n = 0, on = 0;
      for (let i = 0; i < g.n; i++) {
        if (g.run[i] < p.from || g.run[i] >= p.to) continue;
        if (n++ > 40) break;
        const [sx, sy] = v.toScreen(g.x[i], g.y[i]);
        const d = x.getImageData(Math.round(sx * v.dpr), Math.round(sy * v.dpr), 1, 1).data;
        if (Math.max(d[0], d[1], d[2]) > 90) on++;
      }
      out[p.layoutId] = on;
    }
    return Object.values(out).filter(n => n > 3).length >= 2 ? out : null;
  }), { message: "bulbs lit in two layouts", timeout: 20000 });
  expect(lit[A]).toBeGreaterThan(3);
  expect(lit[B]).toBeGreaterThan(3);
  // one websocket per controller
  expect(await E(page, () => performance.getEntriesByType("resource").filter(e => /\/c\/c_roof\/ws/.test(e.name)).length)).toBeLessThanOrEqual(1);
  await shot(page, "desktop-view-live", LV);
});

test("edit: add a layout, move / scale / rotate it, save; reload shows the same placement", async ({ page, stack }) => {
  // start from a saved view with only the house
  const v0 = await stack.api("PUT", "/api/views/main", { name: "Layout view", items: [{ layoutId: A, x: 0, y: 0, scale: 1, z: 0 }] });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await ready(page);
  await expect(page.locator(`${LV} .lv-more`)).toContainText("2 more layouts");
  await page.locator(LV).getByRole("button", { name: "Edit the layout view" }).click();
  await expect(page.locator(`${LV} .lv-tools`)).toBeVisible();
  await expect(page.locator(`${LV} [data-act=save]`)).toBeDisabled();
  await page.locator(`${LV} .lv-add`).click();
  await expect(page.locator(".lv-menu")).toBeVisible();
  await expect(page.locator(".lv-menu [data-act=pick]")).toHaveCount(2);
  await page.locator(".lv-menu [data-act=pick]", { hasText: "Tree" }).click();
  await page.waitForFunction(B => window.__layoutView.items.some(i => i.layoutId === B), B);
  expect(await E(page, () => window.__layoutView.selected)).toBe(B);
  await expect(page.locator(`${LV} .lv-sel-name`)).toHaveText("Tree");
  await shot(page, "desktop-edit-added", LV);

  const before = (await items(page)).find(i => i.layoutId === B);
  // move: drag from the middle
  let h = await handles(page, B);
  await page.mouse.move(...h.center); await page.mouse.down();
  await page.mouse.move(h.center[0] - 60, h.center[1] - 30, { steps: 6 });
  await page.mouse.up();
  const moved = (await items(page)).find(i => i.layoutId === B);
  expect(Math.hypot(moved.x - before.x, moved.y - before.y)).toBeGreaterThan(30);
  // scale: drag the bottom-right corner inward (top-left stays put)
  h = await handles(page, B);
  const tl0 = h.corners[0];
  await page.mouse.move(...h.corners[2]); await page.mouse.down();
  await page.mouse.move(h.corners[2][0] - 40, h.corners[2][1] - 60, { steps: 6 });
  await page.mouse.up();
  const scaled = (await items(page)).find(i => i.layoutId === B);
  expect(scaled.scale).toBeLessThan(moved.scale * 0.95);
  h = await handles(page, B);
  close(h.corners[0][0], tl0[0], 1.5); close(h.corners[0][1], tl0[1], 1.5);
  // rotate with Shift: snaps to 15°
  const c = h.center;
  await page.mouse.move(...h.rotate); await page.mouse.down();
  await page.keyboard.down("Shift");
  await page.mouse.move(c[0] + 120, c[1] - 60, { steps: 8 });
  await page.keyboard.up("Shift");
  await page.mouse.up();
  const rotated = (await items(page)).find(i => i.layoutId === B);
  expect(rotated.rotation % 15).toBeCloseTo(0, 6);
  expect(rotated.rotation).toBeGreaterThan(0);
  // rotation keeps the box center
  const h2 = await handles(page, B);
  close(h2.center[0], c[0], 1.5); close(h2.center[1], c[1], 1.5);
  await expect(page.locator(`${LV} .lv-sub`)).toHaveText(/unsaved/);
  await shot(page, "desktop-edit", LV);
  // undo / redo
  await page.keyboard.press("Control+z");
  expect((await items(page)).find(i => i.layoutId === B).rotation).toBeCloseTo(scaled.rotation, 6);
  await page.keyboard.press("Control+Shift+z");
  expect((await items(page)).find(i => i.layoutId === B).rotation).toBeCloseTo(rotated.rotation, 6);
  // background toggle + stacking
  await page.locator(`${LV} [data-act=bg]`).click();
  expect((await items(page)).find(i => i.layoutId === B).showBackground).toBe(false);
  await page.locator(`${LV} [data-act=down]`).click();
  const want = (await items(page)).map(i => ({ ...i }));
  expect(want.find(i => i.layoutId === B).z).toBe(0);

  await page.locator(`${LV} [data-act=save]`).click();
  await expect(page.locator(`${LV} .lv-tools`)).toBeHidden();
  const v = await getView(stack);
  expect(v.updatedAt).not.toBe(v0.updatedAt);
  expect(v.items).toHaveLength(2);
  const sb = v.items.find(i => i.layoutId === B), wb = want.find(i => i.layoutId === B);
  close(sb.x, wb.x, 0.01); close(sb.y, wb.y, 0.01); close(sb.scale, wb.scale, 0.0001); close(sb.rotation, wb.rotation, 0.01);
  expect(sb.showBackground).toBe(false);
  expect(sb.z).toBe(0);
  expect(v.items.find(i => i.layoutId === A).z).toBe(1);

  await page.reload();
  await ready(page);
  const after = (await items(page)).find(i => i.layoutId === B);
  close(after.x, sb.x, 0.001); close(after.rotation, sb.rotation, 0.001); close(after.scale, sb.scale, 0.0001);
  await shot(page, "desktop-view-saved", LV);
});

test("cancel discards the edit", async ({ page, stack }) => {
  const v0 = await getView(stack);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await ready(page);
  await page.locator(LV).getByRole("button", { name: "Edit the layout view" }).click();
  const h = await handles(page, A);
  await page.mouse.click(...h.center);
  await page.locator(`${LV} [data-act=remove]`).click();
  expect((await items(page)).map(i => i.layoutId)).not.toContain(A);
  await page.locator(`${LV} [data-act=cancel]`).click();
  await expect(page.locator(`${LV} .lv-tools`)).toBeHidden();
  expect((await items(page)).map(i => i.layoutId).sort()).toEqual(v0.items.map(i => i.layoutId).sort());
  expect((await getView(stack)).updatedAt).toBe(v0.updatedAt);
});

test("two devices editing: the second save gets a conflict banner, nothing is overwritten", async ({ newPage, stack, guard }) => {
  guard.allow(/status of 409/);   // the refused save
  const p1 = await newPage({ viewport: { width: 1440, height: 900 } }), p2 = await newPage({ viewport: { width: 1440, height: 900 } });
  for (const p of [p1, p2]) {
    await p.goto("/");
    await ready(p);
    await p.locator(LV).getByRole("button", { name: "Edit the layout view" }).click();
  }
  const nudge = async (p, dx) => {
    const h = await handles(p, A);
    await p.mouse.move(...h.center); await p.mouse.down(); await p.mouse.move(h.center[0] + dx, h.center[1], { steps: 4 }); await p.mouse.up();
  };
  await nudge(p1, 40);
  await p1.locator(`${LV} [data-act=save]`).click();
  await expect(p1.locator(`${LV} .lv-tools`)).toBeHidden();
  const won = await getView(stack);
  // p2 hears about it while editing
  await expect(p2.locator(`${LV} .lv-banner`)).toContainText("changed on another device");
  await nudge(p2, -80);
  await p2.locator(`${LV} [data-act=save]`).click();
  await expect(p2.locator(`${LV} .lv-banner [role=alert]`)).toContainText("Not saved");
  await shot(p2, "desktop-conflict", LV);
  expect((await getView(stack)).updatedAt).toBe(won.updatedAt);
  // load theirs: p2 shows p1's placement
  await p2.locator(`${LV} [data-act=theirs]`).click();
  await expect(p2.locator(`${LV} .lv-tools`)).toBeHidden();
  await p2.waitForFunction(x => Math.abs(window.__layoutView.items.find(i => i.layoutId === x.A).x - x.x) < 0.01, { A, x: won.items.find(i => i.layoutId === A).x });
});

test("phone: touch editing (tap to select, drag, pinch zoom) and screenshots", async ({ newPage, stack }) => {
  const page = await newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  await page.goto("/");
  await ready(page);
  await page.locator(LV).scrollIntoViewIfNeeded();
  await shot(page, "phone-view");
  await page.locator(LV).getByRole("button", { name: "Edit the layout view" }).tap();
  await expect(page.locator(`${LV} .lv-tools`)).toBeVisible();
  await page.locator(`${LV} .lv-stage`).scrollIntoViewIfNeeded();
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, pts) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts.map(([x, y], id) => ({ x, y, id })) });
  let h = await handles(page, A);
  await page.touchscreen.tap(...h.center);
  await page.waitForFunction(A => window.__layoutView.selected === A, A);
  const before = (await items(page)).find(i => i.layoutId === A);
  // one-finger drag moves the layout
  await touch("touchStart", [h.center]);
  for (let k = 1; k <= 6; k++) await touch("touchMove", [[h.center[0] + k * 6, h.center[1] + k * 4]]);
  await touch("touchEnd", []);
  const moved = (await items(page)).find(i => i.layoutId === A);
  expect(moved.x).toBeGreaterThan(before.x);
  // corner handle (bigger on touch) scales
  h = await handles(page, A);
  const k2 = h.corners[2];
  await touch("touchStart", [k2]);
  for (let k = 1; k <= 5; k++) await touch("touchMove", [[k2[0] + k * 5, k2[1] + k * 5]]);
  await touch("touchEnd", []);
  expect((await items(page)).find(i => i.layoutId === A).scale).toBeGreaterThan(moved.scale);
  // two fingers pinch the canvas (zoom), never move the layout
  const z0 = await E(page, () => window.__layoutView.view.scale), it0 = (await items(page)).find(i => i.layoutId === A);
  const r = await page.locator(`${LV} .lv-stage`).boundingBox(), cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  await touch("touchStart", [[cx - 30, cy], [cx + 30, cy]]);
  for (let k = 1; k <= 6; k++) await touch("touchMove", [[cx - 30 - k * 10, cy], [cx + 30 + k * 10, cy]]);
  await touch("touchEnd", []);
  expect(await E(page, () => window.__layoutView.view.scale)).toBeGreaterThan(z0 * 1.5);
  const it1 = (await items(page)).find(i => i.layoutId === A);
  expect(it1.x).toBe(it0.x);
  await page.locator(`${LV} [data-act=fit]`).tap();
  await shot(page, "phone-edit");
  await page.locator(`${LV} [data-act=save]`).tap();
  await expect(page.locator(`${LV} .lv-tools`)).toBeHidden();
  close((await getView(stack)).items.find(i => i.layoutId === A).scale, it1.scale, 0.001);
});

test("deleting a layout removes it from the view", async ({ page, stack }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await ready(page);
  expect((await items(page)).map(i => i.layoutId)).toContain(B);
  await stack.api("DELETE", `/api/layouts/${B}`);
  await page.waitForFunction(B => !window.__layoutView.items.some(i => i.layoutId === B), B);
  expect((await getView(stack)).items.map(i => i.layoutId)).not.toContain(B);
  expect(await E(page, B => window.__layoutView.view.layout.runs.some(r => r.id.startsWith(B)), B)).toBe(false);
});

test("screenshots in every theme + render cost with 3 layouts (backgrounds, live)", async ({ page, stack }) => {
  // three layouts again, all placed, one rotated
  const pic = await (async () => { await page.goto("/settings.html"); return pictures(page); })();
  B = (await stack.api("POST", "/api/layouts", {
    name: "Tree", canvas: { w: 800, h: 1200 }, background: { src: pic.tree, x: 0, y: 0, w: 800, h: 1200, opacity: 0.7 },
    runs: [{ id: "r1", name: "Tree", controllerId: stack.ctl.roof.id, start: 150, count: 150, points: [[400, 80], [720, 1080], [80, 1080], [400, 80]], bulbSize: 12 }],
  })).id;
  await stack.api("PUT", "/api/views/main", { items: [
    { layoutId: A, x: 0, y: 0, scale: 1, z: 0 },
    { layoutId: B, x: 1750, y: -150, scale: 0.85, rotation: 0, z: 1 },
    { layoutId: C, x: 2600, y: 500, scale: 0.7, rotation: 15, z: 2 },
  ] });
  const themes = ["midnight", "graphite", "aurora", "ember", "daylight"];
  for (const [w, hgt, tag] of [[1440, 900, "desktop"], [390, 844, "phone"]]) {
    await page.setViewportSize({ width: w, height: hgt });
    for (const th of themes) {
      await page.addInitScript(t => { try { localStorage.setItem("wledStudio:theme", t); } catch {} }, th);
      await page.goto("/");
      await ready(page);
      await page.locator(LV).scrollIntoViewIfNeeded();
      await shot(page, `${tag}-theme-${th}`, LV);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await ready(page);
  await page.locator(LV).scrollIntoViewIfNeeded();
  // Ten page loads in a row: the previous page's socket can still be open when this one
  // connects, so a controller may first report "watched elsewhere" and only take the live
  // view at LiveLink's next probe (every 10 s, first one at ~3 s): allow two probe cycles.
  await until(() => E(page, () => window.__layoutView.view.frames.size >= 2), { message: "frames from both controllers", timeout: 35000 });
  // live: draws per second + average draw cost
  const live = await E(page, async () => {
    const v = window.__layoutView.view, f0 = v.stats.frames, t0 = performance.now();
    let raf = 0; const tick = () => { raf++; if (performance.now() - t0 < 3000) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    await new Promise(r => setTimeout(r, 3000));
    return { draws: (v.stats.frames - f0) / 3, rafFps: raf / 3, avgMs: v.stats.avgMs, n: v.geom.n, bgs: v.layout.backgrounds.length };
  });
  // edit: a full recompose + redraw per pointer move
  await page.locator(LV).getByRole("button", { name: "Edit the layout view" }).click();
  const h = await handles(page, A);
  await page.mouse.move(...h.center); await page.mouse.down();
  const t0 = Date.now();
  for (let k = 0; k < 60; k++) await page.mouse.move(h.center[0] + (k % 20) * 3, h.center[1] + (k % 10) * 2);
  const dragMs = (Date.now() - t0) / 60;
  const editAvg = await E(page, () => window.__layoutView.view.stats.avgMs);
  await page.mouse.up();
  await shot(page, "desktop-edit-3", LV);
  await page.locator(`${LV} [data-act=cancel]`).click();
  console.log(`[layout-view perf] ${JSON.stringify({ live, dragMsPerMove: dragMs, editDrawAvgMs: editAvg })}`);
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(OUT, "layout-view-perf.json"), JSON.stringify({ live, dragMsPerMove: dragMs, editDrawAvgMs: editAvg }, null, 1));
  expect(live.avgMs).toBeLessThan(16);
  expect(live.rafFps).toBeGreaterThan(30);
  expect(live.bgs).toBe(2);
});
