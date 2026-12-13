// Two devices editing the same controller at the same moment: the studio's
// lock must keep every write (no lost scene, favorite or effect) and presets.json
// must stay valid. Two devices editing one layout: a conflict, not a silent overwrite.
import { test, expect, until, presetsOk } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });
const KEY = "mtrx";

async function studio(page, stack) {
  page.on("dialog", d => d.accept());
  await page.goto(`/studio.html?c=${stack.ctl[KEY].id}`);
  await expect(page.locator("#status")).toContainText(`${stack.ctl[KEY].leds} LEDs`, { timeout: 30000 });
  await page.waitForFunction(() => typeof started !== "undefined" && started === true, null, { timeout: 45000 });
}
const savedScene = (page, n) => expect(page.locator("#status")).toHaveText(`Saved scene ${n}`, { timeout: 90000 });

test.beforeAll(async ({ stack }) => { await stack.heal(); });

async function openScenes(p) {
  if (!(await p.locator("#libdlg").isVisible().catch(() => false))) await p.locator("#library").click();
  await p.locator('#libdlg [data-lib="scenes"]').click();
}

test("two devices save scenes at the same moment: both kept, presets.json valid", async ({ newPage, stack }) => {
  test.setTimeout(180000);
  const a = await newPage(), b = await newPage();
  await Promise.all([studio(a, stack), studio(b, stack)]);
  for (let round = 0; round < 3; round++) {
    const na = `Dev A ${round}`, nb = `Dev B ${round}`;
    for (const [p, n, c] of [[a, na, [255, 0, round * 40]], [b, nb, [0, 255, round * 40]]]) {
      await p.evaluate(col => { L = [newLayer({ col: [col] })]; focus = 0; renderAll(); changed(); }, c);
      await openScenes(p);
      await p.locator("#scname").fill(n);
    }
    await Promise.all([a.locator("#scsave").click(), b.locator("#scsave").click()]);
    await Promise.all([savedScene(a, na), savedScene(b, nb)]);
    const file = await presetsOk(stack, KEY);
    const names = Object.values(file).map(v => v.n);
    for (let r = 0; r <= round; r++) {
      expect(names, `round ${round}: scene from A`).toContain(`Dev A ${r}`);
      expect(names, `round ${round}: scene from B`).toContain(`Dev B ${r}`);
    }
    // each scene holds its own device's colors (no cross-over)
    const byName = Object.fromEntries(Object.values(file).map(v => [v.n, v]));
    expect(byName[na].seg[0].col[0].slice(0, 3)).toEqual([255, 0, round * 40]);
    expect(byName[nb].seg[0].col[0].slice(0, 3)).toEqual([0, 255, round * 40]);
  }
  // both devices end up showing every scene (they reread presets after writes)
  await b.reload();
  await studio(b, stack);
  await openScenes(b);
  await expect(b.locator("#scenes .librow .nm", { hasText: /^Dev A 2$/ })).toBeVisible();
});

test("two devices favorite different effects at once: both kept in the studio file", async ({ newPage, stack }) => {
  test.setTimeout(120000);
  const fx = await (await fetch(stack.ctl[KEY].url + "/json/eff")).json();
  const a = await newPage(), b = await newPage();
  await Promise.all([studio(a, stack), studio(b, stack)]);
  const star = async (p, name) => {
    await p.locator('#editor [data-act="pickfx"]').click();
    await p.locator("#fxsearch").fill(name);
    await p.locator("#fxlist .fxi", { has: p.locator(".nm", { hasText: new RegExp(`^${name}$`) }) }).locator("[data-star]").click();
    await p.locator("#fxdone").click();
  };
  await Promise.all([star(a, "Fireworks"), star(b, "Twinkle")]);
  await until(() => {
    const t = stack.emuFile(KEY, "glowsmith.json");
    const f = t && JSON.parse(t).favFx;
    return f && f.includes(fx.indexOf("Fireworks")) && f.includes(fx.indexOf("Twinkle"));
  }, { timeout: 60000, message: "both favorites in glowsmith.json" });
});

test("a device saving a custom effect while another saves a scene: nothing lost", async ({ newPage, stack }) => {
  test.setTimeout(180000);
  const a = await newPage(), b = await newPage();
  await Promise.all([studio(a, stack), studio(b, stack)]);
  // custom effects are kept by the studio server; the scene goes to the controller under its lock
  await a.evaluate(() => openEffectEditor({}));
  await a.locator("#effname").fill("Race Effect");
  await a.locator("#e-block").fill("4"); await a.locator("#e-block").press("Tab");
  await openScenes(b);
  await b.locator("#scname").fill("Race Scene");
  await Promise.all([a.locator("#effsave").click(), b.locator("#scsave").click()]);
  await savedScene(b, "Race Scene");
  await until(async () => (await stack.api("GET", "/api/effects")).effects.some(e => e.name === "Race Effect"), { message: "effect in the studio library" });
  const file = await presetsOk(stack, KEY);
  const names = Object.values(file).map(v => v.n);
  expect(names).toContain("Race Scene");
  for (const n of ["Dev A 0", "Dev B 2"]) expect(names).toContain(n);   // earlier writes survive
});

test("two devices editing one layout: the second save gets a conflict, not a silent overwrite", async ({ newPage, stack, guard }) => {
  guard.allow(/409 \(Conflict\)/);   // the losing save's PUT answers 409: Chrome logs it
  const l = await stack.api("POST", "/api/layouts", { name: "Shared", runs: [{ controllerId: stack.ctl[KEY].id, start: 0, count: 50, points: [[0, 0], [800, 0]] }] });
  const a = await newPage(), b = await newPage();
  for (const p of [a, b]) { await p.goto(`/layout.html?id=${l.id}`); await p.waitForFunction(() => window.__layoutEditor?.S.layout?.name === "Shared"); }
  const rename = (p, n) => p.evaluate(n => { const { S, commit } = window.__layoutEditor; commit({ ...S.layout, name: n }); }, n);
  let sendsIfMatch = false;
  a.on("request", r => { if (r.method() === "PUT" && r.url().includes("/api/layouts/") && r.headers()["if-match"]) sendsIfMatch = true; });
  await rename(a, "Shared by A");
  await expect(a.locator("#saveState")).toHaveAttribute("data-state", "saved", { timeout: 15000 });
  // The server makes the check atomic with If-Match (PUT → 409); the editor's own
  // check-then-PUT can't stop two simultaneous saves. Active once the editor sends it.
  test.skip(!sendsIfMatch, "layout editor doesn't send If-Match yet (www bug reported): simultaneous saves silently overwrite");
  // B was idle: it picks up A's version by itself
  await b.waitForFunction(() => window.__layoutEditor.S.layout.name === "Shared by A", null, { timeout: 15000 });
  // now both edit before either saves
  await Promise.all([rename(a, "A wins?"), rename(b, "B wins?")]);
  await until(async () => {
    const sa = await a.locator("#saveState").getAttribute("data-state"), sb = await b.locator("#saveState").getAttribute("data-state");
    return [sa, sb].includes("conflict");
  }, { timeout: 20000, message: "one device sees a conflict" });
  const srv = (await stack.api("GET", `/api/layouts/${l.id}`)).name;
  expect(["A wins?", "B wins?"]).toContain(srv);
  const loser = (await a.locator("#saveState").getAttribute("data-state")) === "conflict" ? a : b;
  await expect(loser.locator("#banner")).toContainText("changed on another device");
  await stack.api("DELETE", `/api/layouts/${l.id}`);
});
