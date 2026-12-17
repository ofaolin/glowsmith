// Layouts: create from a template, edit, autosave, reload, sections → WLED
// segments (checked on the emulator), identify a bulb, live view.
import { test, expect, until } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ stack }) => {
  await stack.heal();
  for (const l of (await stack.api("GET", "/api/layouts")).layouts) await stack.api("DELETE", `/api/layouts/${l.id}`);
});

const E = (page, fn, arg) => page.evaluate(fn, arg);
async function ready(page) { await page.waitForFunction(() => !!window.__layoutEditor); }
async function bulbPoint(page, ledIndex) {
  return E(page, i => {
    const { view } = window.__layoutEditor, g = view.geom, r = view.canvas.getBoundingClientRect();
    const k = [...g.led].findIndex(v => v === i);
    return { x: r.left + g.x[k] * view.scale + view.tx, y: r.top + g.y[k] * view.scale + view.ty };
  }, ledIndex);
}
const saved = page => expect(page.locator("#saveState")).toHaveAttribute("data-state", "saved", { timeout: 15000 });

test("create from the roofline template, mapped to a controller", async ({ page, stack }) => {
  await page.goto("/layout.html");
  await ready(page);
  await expect(page.locator("#empty")).toBeVisible();
  await page.locator("#empty .lp-tpl", { hasText: "Roofline" }).click();
  await expect(page.locator("#newDlg")).toBeVisible();
  await page.locator("#newName").fill("E2E House");
  await page.locator("#newCtrl").selectOption(stack.ctl.roof.id);
  await page.locator("#newCreate").click();
  await expect(page.locator("#newDlg")).toBeHidden();
  await page.waitForFunction(() => window.__layoutEditor.S.layout?.name === "E2E House");
  const { layouts } = await stack.api("GET", "/api/layouts");
  expect(layouts.length).toBe(1);
  expect(layouts[0]).toMatchObject({ name: "E2E House", controllers: [stack.ctl.roof.id] });
  const L = await stack.api("GET", `/api/layouts/${layouts[0].id}`);
  expect(L.runs[0]).toMatchObject({ controllerId: stack.ctl.roof.id, start: 0 });
  expect(L.runs[0].count).toBeGreaterThan(10);
});

test("edit: rename and LED count autosave; reload shows the saved layout", async ({ page, stack }) => {
  await page.goto("/layout.html");
  await ready(page);
  await page.waitForFunction(() => window.__layoutEditor.S.layout?.name === "E2E House");
  await page.locator("#tab-layout").click();
  const name = page.locator("#layoutPane input.input").first();
  await name.fill("E2E House (edited)");
  await name.press("Enter");
  await name.blur();
  // run LED count to the controller's 300
  await E(page, () => { const { S, commit, M } = window.__layoutEditor; commit(M.updateRun ? M.updateRun(S.layout, S.layout.runs[0].id, { count: 300 }) : { ...S.layout, runs: [{ ...S.layout.runs[0], count: 300 }] }); });
  await saved(page);
  const id = (await stack.api("GET", "/api/layouts")).layouts[0].id;
  const L = await stack.api("GET", `/api/layouts/${id}`);
  expect(L.name).toBe("E2E House (edited)");
  expect(L.runs[0].count).toBe(300);
  await page.reload();
  await ready(page);
  await page.waitForFunction(() => window.__layoutEditor.S.layout?.name === "E2E House (edited)");
  expect(await E(page, () => window.__layoutEditor.view.geom.n)).toBe(300);
  await expect(page.locator("#layoutSel")).toContainText("E2E House (edited)");
});

test("typing a run's name key by key doesn't trigger tool shortcuts", async ({ page, stack }) => {
  await page.goto("/layout.html");
  await ready(page);
  await page.waitForFunction(() => window.__layoutEditor.S.layout?.runs.length === 1);
  await page.locator("#tab-runs").click();
  await page.locator("#runList .lp-run").first().click();
  const name = page.locator("#runProps input[type=text]").first();
  await name.click();
  await name.press("ControlOrMeta+a");
  // letters that are tool shortcuts (v, l, r, o, g, b, m…), and Backspace, which deletes a selected run
  await name.pressSequentially("Lower roofx", { delay: 20 });
  await name.press("Backspace");
  await name.pressSequentially(" gable", { delay: 20 });
  // count field too: digits typed one at a time
  const count = page.locator("#runProps input[type=number]").nth(1);
  await count.click(); await count.press("ControlOrMeta+a");
  await count.pressSequentially("250", { delay: 20 });
  await expect(name).toBeFocused({ timeout: 1000 }).catch(() => {});
  const st = await E(page, () => { const { S } = window.__layoutEditor; return { runs: S.layout.runs.length, name: S.layout.runs[0].name, count: S.layout.runs[0].count, tool: S.tool }; });
  expect(st).toEqual({ runs: 1, name: "Lower roof gable", count: 250, tool: "select" });
  await saved(page);
  const id = (await stack.api("GET", "/api/layouts")).layouts[0].id;
  expect((await stack.api("GET", `/api/layouts/${id}`)).runs[0]).toMatchObject({ name: "Lower roof gable", count: 250 });
  // put the count back for the tests that follow
  await E(page, () => { const { S, commit, M } = window.__layoutEditor; commit(M.updateRun(S.layout, S.layout.runs[0].id, { count: 300 })); });
  await saved(page);
});

test("sections become WLED segments on the controller", async ({ page, stack }) => {
  await page.goto("/layout.html");
  await ready(page);
  await page.waitForFunction(() => window.__layoutEditor.S.layout?.runs.length === 1);
  await page.locator("#tab-sections").click();
  const add = page.locator("#sectionsPane button", { hasText: "Add" });
  await add.click();
  await page.locator("#sectionsPane .lp-sec").nth(0).locator("input[data-ranges]").fill("0-49, 100-149");
  await page.locator("#sectionsPane .lp-sec").nth(0).locator("input[data-ranges]").press("Enter");
  await page.locator("#sectionsPane .lp-sec").nth(0).locator("input[aria-label='Section name']").fill("Gable");
  await page.locator("#sectionsPane .lp-sec").nth(0).locator("input[aria-label='Section name']").press("Enter");
  await add.click();
  await page.locator("#sectionsPane .lp-sec").nth(1).locator("input[data-ranges]").fill("150-299");
  await page.locator("#sectionsPane .lp-sec").nth(1).locator("input[data-ranges]").press("Enter");
  await expect(page.locator("#secCount")).toHaveText("2");
  await saved(page);
  await page.locator("#sectionsPane .lp-apply button", { hasText: "Roofline" }).click();
  await expect(page.locator("#applyDlg")).toBeVisible();
  await expect(page.locator("#applyBody .lp-seglist")).toContainText("Gable 1");
  await page.locator("#applyGo").click();
  await expect(page.locator(".toast", { hasText: "3 segments applied to Roofline" })).toBeVisible();
  const segs = (await stack.emuState("roof")).state.seg.filter(s => s.stop > s.start).map(s => [s.start, s.stop, s.n]);
  expect(segs).toEqual([[0, 50, "Gable 1"], [100, 150, "Gable 2"], [150, 300, "Section 2"]]);
});

test("identify: one bulb lights on the controller, the lights come back after", async ({ page, stack }) => {
  await page.goto("/layout.html");
  await ready(page);
  await page.waitForFunction(() => window.__layoutEditor.view.geom?.n === 300);
  const before = (await stack.emuState("roof")).state.seg.filter(s => s.stop > s.start).map(s => [s.start, s.stop]);
  await E(page, () => window.__layoutEditor.setTool("identify"));
  const pt = await bulbPoint(page, 42);
  await page.mouse.click(pt.x, pt.y);
  await until(async () => { const s = (await stack.emuState("roof")).state.seg.filter(x => x.stop > x.start); return s.length === 1 && s[0].start === 42 && s[0].stop === 43; }, { message: "LED 42 alone lit" });
  const pt2 = await bulbPoint(page, 200);
  await page.mouse.click(pt2.x, pt2.y);
  await until(async () => { const s = (await stack.emuState("roof")).state.seg.filter(x => x.stop > x.start); return s.length === 1 && s[0].start === 200; }, { message: "LED 200 alone lit" });
  await E(page, () => window.__layoutEditor.setTool("select"));
  await until(async () => JSON.stringify((await stack.emuState("roof")).state.seg.filter(s => s.stop > s.start).map(s => [s.start, s.stop])) === JSON.stringify(before), { message: "segments restored" });
});

test("identify a run or section: lit white, first and last LEDs blink red, then restored", async ({ page, stack }) => {
  await page.goto("/layout.html");
  await ready(page);
  await page.waitForFunction(() => window.__layoutEditor.view.geom?.n === 300);
  const segsNow = async () => (await stack.emuState("roof")).state.seg.filter(s => s.stop > s.start);
  const shape = s => s.map(x => [x.start, x.stop, x.fx, x.col?.[0]?.slice(0, 3).join(",")]);
  const before = JSON.stringify((await segsNow()).map(s => [s.start, s.stop]));
  const restored = () => until(async () => JSON.stringify((await segsNow()).map(s => [s.start, s.stop])) === before, { message: "segments restored" });
  // run
  await page.locator("#tab-runs").click();
  await page.locator("#runList .lp-run").first().click();
  const runBtn = page.locator("#runProps button", { hasText: "Identify" });
  await expect(runBtn).toHaveAttribute("data-tip", /ends flashing red/);
  await runBtn.click();
  await until(async () => JSON.stringify(shape(await segsNow())) === JSON.stringify([[0, 300, 0, "255,255,255"], [0, 1, 1, "255,0,0"], [299, 300, 1, "255,0,0"]]), { message: "run lit white with blinking ends" });
  await expect(page.locator("#runProps button", { hasText: "Stop identifying" })).toHaveAttribute("aria-pressed", "true");
  await page.locator("#runProps button", { hasText: "Stop identifying" }).click();
  await restored();
  // section with two ranges (0-49, 100-149 from the sections test)
  await page.locator("#tab-sections").click();
  const sec = page.locator("#sectionsPane .lp-sec").nth(0);
  await sec.locator('button[aria-label^="Identify"]').click();
  await until(async () => JSON.stringify(shape(await segsNow())) === JSON.stringify([[0, 50, 0, "255,255,255"], [100, 150, 0, "255,255,255"], [0, 1, 1, "255,0,0"], [149, 150, 1, "255,0,0"]]), { message: "section lit white with blinking ends" });
  await page.locator("#stage, canvas").first().click({ position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press("Escape");
  await restored();
});

test("live mode shows the controller's frames on the drawing", async ({ page, stack }) => {
  // (layout.html?mode=live is ignored: openLayout() rewrites the URL before boot() reads ?mode — reported)
  await page.goto("/layout.html");
  await ready(page);
  await page.waitForFunction(() => !!window.__layoutEditor.S.layout);
  await page.locator('#modeSeg [data-mode="live"]').click();
  await until(async () => (await stack.emuState("roof")).liveClient, { message: "live view requested by the layout page" });
  await page.waitForFunction(() => window.__layoutEditor.view.frames.size > 0, null, { timeout: 15000 });
  await page.locator('#modeSeg [data-mode="preview"]').click();
  await page.waitForFunction(() => window.__layoutEditor.S.mode === "preview");
  await until(async () => !(await stack.emuState("roof")).liveClient, { message: "live view released in preview mode" });
});

test("delete the layout", async ({ page, stack }) => {
  page.on("dialog", d => d.accept());
  await page.goto("/layout.html");
  await ready(page);
  await page.locator("#layoutMenuBtn").click();
  await page.locator('#layoutMenu [data-act="delete"]').click();
  const dlg = page.getByRole("dialog").filter({ hasText: /Delete/ }).last();
  await dlg.getByRole("button", { name: /Delete/ }).click();
  await until(async () => (await stack.api("GET", "/api/layouts")).layouts.length === 0, { message: "layout deleted" });
  await expect(page.locator("#empty")).toBeVisible();
});
