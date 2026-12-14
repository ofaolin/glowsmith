// Studio: build layers, pick an effect, send, scenes, playlists, custom effects,
// favorites; presets.json and the studio file stay valid after every write.
import { test, expect, until, presetsOk } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });
const KEY = "roof";
let fxNames = [];

test.beforeAll(async ({ stack }) => {
  await stack.heal();
  fxNames = await (await fetch(stack.ctl[KEY].url + "/json/eff")).json();
});

async function openStudio(page, stack, key = KEY) {
  page.on("dialog", d => d.accept());
  await page.goto(`/studio.html?c=${stack.ctl[key].id}`);
  await expect(page.locator("#status")).toContainText(`${stack.ctl[key].leds} LEDs`, { timeout: 20000 });
  await page.waitForFunction(() => typeof started !== "undefined" && started === true, null, { timeout: 30000 });
}
const status = page => page.locator("#status");
const lockFree = async (stack, key = KEY) => { const t = stack.emuFile(key, "glowsmith.lock"); return t === null || t === "{}" || !(JSON.parse(t).until > Date.now()); };

const row = (page, name) => page.locator("#layers .lrow", { hasText: name });
async function openLib(page, kind) {
  if (!(await page.locator("#libdlg").isVisible().catch(() => false))) await page.locator("#library").click();
  await page.locator(`#libdlg [data-lib="${kind}"]`).click();
  await expect(page.locator(`#libdlg [data-libpane="${kind}"]`)).toBeVisible();
}
const closeLib = page => page.locator("#libclose").click();
const litSegs = async stack => (await stack.emuState(KEY)).state.seg.filter(s => s.stop > s.start);

test("build layers, pick an effect, send to the lights", async ({ page, stack }) => {
  await openStudio(page, stack);
  // start from a known build: one layer covering everything
  await page.evaluate(() => { L = [newLayer()]; renderAll(); changed(); });
  await expect(page.locator("#layers .lrow")).toHaveCount(1);
  await page.locator("#addlayer").click();
  await page.locator('#addmenu [data-add="empty"]').click();
  await expect(page.locator("#layers .lrow")).toHaveCount(2);
  // the new layer is on top of the list, selected; it covers LEDs 100-199 typed in Covers
  await page.locator("#ed-ledadd").fill("100-199");
  await page.locator('#editor [data-act="ledadd"]').click();
  await expect(page.locator("#layers .lrow").first()).toContainText("LEDs 100–199");
  await page.locator('#editor [data-act="pickfx"]').click();
  await expect(page.locator("#fxdlg")).toBeVisible();
  await page.locator("#fxsearch").fill("rainbow");
  await page.locator("#fxlist .fxi .nm", { hasText: /^Rainbow$/ }).click();
  await page.locator("#fxdone").click();
  await expect(page.locator("#layers .lrow").first()).toContainText("Rainbow");
  await expect(page.locator("#sendstate")).toContainText("Not sent");
  await page.locator("#send").click();
  await expect(page.locator("#sendstate")).toContainText("The lights are showing your build");
  const segs = await litSegs(stack);
  expect(segs.length).toBe(2);
  expect(segs[1]).toMatchObject({ start: 100, stop: 200, fx: fxNames.indexOf("Rainbow") });
  expect((await stack.emuState(KEY)).state.on).toBe(true);
});

test("layers: select several, edit together, reorder by dragging, delete; undo / redo", async ({ page, stack }) => {
  await openStudio(page, stack);
  await page.evaluate(() => { L = [newLayer({ n: "A", target: [{ k: "leds", ranges: [[0, 10]] }] }), newLayer({ n: "B", target: [{ k: "leds", ranges: [[10, 20]] }] }), newLayer({ n: "C", target: [{ k: "leds", ranges: [[20, 30]] }] })]; selectLayers([L[2].id], L[2].id); renderAll(); changed(); });
  // the list is top-most first
  await expect(page.locator("#layers .lrow .lname, #layers .lrow")).toHaveCount(3);
  await expect(page.locator("#layers .lrow").first()).toContainText("C");
  await row(page, "A").locator(".lchk").click();
  await expect(page.locator("#bulkbar")).toBeVisible();
  await expect(page.locator("#bulkbar")).toContainText("2 selected");
  // one effect for both selected layers
  await page.locator('#editor [data-act="pickfx"]').click();
  await page.locator("#fxsearch").fill("twinkle");
  await page.locator("#fxlist .fxi .nm", { hasText: /^Twinkle$/ }).click();
  await page.locator("#fxdone").click();
  const fx = await page.evaluate(() => Object.fromEntries(L.map(l => [l.n, l.fx])));
  expect(fx.A).toBe(fxNames.indexOf("Twinkle")); expect(fx.C).toBe(fxNames.indexOf("Twinkle")); expect(fx.B).toBe(0);
  // Off for the selection
  await page.locator('#bulkbar [data-bulk="off"]').click();
  expect(await page.evaluate(() => L.map(l => l.on))).toEqual([false, true, false]);
  // drag A (bottom of the list) to the top
  const g = await row(page, "A").locator(".lgrip").boundingBox(), top = await row(page, "C").boundingBox();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2); await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(g.x + g.width / 2, g.y + (top.y - 6 - g.y) * i / 10);
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => L.map(l => l.n).join(""))).toBe("BCA");
  await page.locator("#undo").click();
  await expect.poll(() => page.evaluate(() => L.map(l => l.n).join(""))).toBe("ABC");
  await page.locator("#redo").click();
  await expect.poll(() => page.evaluate(() => L.map(l => l.n).join(""))).toBe("BCA");
  // select all, delete (asks first: the dialog is accepted)
  await page.locator("#selall").check();
  await expect(page.locator("#bulkbar")).toContainText("3 selected");
  await page.locator('#bulkbar [data-bulk="del"]').click();
  await expect(page.locator("#layers .lrow")).toHaveCount(0);
});

test("layers from layout sections follow the layout; patterns and paint compile to segments", async ({ page, stack }) => {
  const cid = stack.ctl[KEY].id;
  const lay = await stack.api("POST", "/api/layouts", {
    name: "E2E Front",
    runs: [
      { id: "r1", name: "Roof left", controllerId: cid, start: 0, count: 150, points: [[0, 0], [500, 0]] },
      { id: "r2", name: "Roof right", controllerId: cid, start: 150, count: 150, points: [[500, 0], [1000, 0]] },
    ],
    sections: [{ id: "s1", name: "Windows", color: "#ffcc00", controllerId: cid, ranges: [[200, 230], [10, 30]] },
               { id: "s2", name: "Door", color: "#00ccff", controllerId: cid, ranges: [[100, 120]] }],
  });
  try {
    // the lights API numbers the controller's LEDs across layouts
    const lights = await stack.api("GET", `/api/controllers/${cid}/lights`);
    expect(lights.nextFree).toBe(300);
    expect(lights.layouts.find(l => l.id === lay.id).sections.map(s => s.name)).toEqual(["Windows", "Door"]);
    await openStudio(page, stack);
    await page.waitForFunction(() => (LIGHTS?.layouts || []).some(l => l.name === "E2E Front"));
    await page.evaluate(() => { L = []; renderAll(); changed(); });
    await page.locator("#addlayer").click();
    await page.locator('#addmenu [data-add="persec"]').click();
    await expect(page.locator("#layers .lrow")).toHaveCount(2);
    await expect(row(page, "Windows")).toBeVisible();
    // Windows becomes a two-color repeating pattern: 2 colors × 2 ranges = 4 segments
    await row(page, "Windows").locator(".lsw").click();
    await page.locator('#editor [data-kind="pattern"]').click();
    await page.evaluate(() => edit(() => { focusLayer().pattern = { colors: ["#ff0000", "#00ff00"], cells: [0, 1, -1] }; }));
    await page.locator("#send").click();
    await expect(page.locator("#sendstate")).toContainText("The lights are showing your build");
    let segs = (await litSegs(stack)).map(s => ({ start: s.start, stop: s.stop, grp: s.grp, spc: s.spc }));
    expect(segs).toEqual(expect.arrayContaining([
      { start: 10, stop: 30, grp: 1, spc: 2 }, { start: 11, stop: 30, grp: 1, spc: 2 },
      { start: 200, stop: 230, grp: 1, spc: 2 }, { start: 201, stop: 230, grp: 1, spc: 2 },
      { start: 100, stop: 120, grp: 1, spc: 0 },
    ]));
    // the layout's Door section changes: the linked layer follows
    const full = await stack.api("GET", `/api/layouts/${lay.id}`);
    full.sections.find(s => s.id === "s2").ranges = [[100, 140]];
    await stack.api("PUT", `/api/layouts/${lay.id}`, full);
    await expect.poll(() => page.evaluate(() => JSON.stringify(resolveTarget(L.find(l => layerName(l) === "Door")))), { timeout: 15000 }).toBe("[[100,140]]");
    // paint three bulbs red: one frozen segment with per-LED colors
    await page.evaluate(() => paintLeds([50, 51, 52], "ff0000"));
    await expect(row(page, "Paint")).toBeVisible();
    await page.locator("#send").click();
    await expect(page.locator("#sendstate")).toContainText("The lights are showing your build");
    segs = await litSegs(stack);
    const painted = segs.find(s => s.start === 50 && s.stop === 53);
    expect(painted, "paint segment").toBeTruthy();
    expect(painted.frz).toBe(true);
    // the stage selects bulbs and makes a layer from them
    await page.evaluate(() => studioStage.setSelection([60, 61, 62, 63]));
    await expect(page.locator("#stage-selbar")).toContainText("4 bulbs");
    await page.locator('#stage-selbar [data-sa="new"]').click();
    expect(await page.evaluate(() => JSON.stringify(L[L.length - 1].target))).toBe('[{"k":"leds","ranges":[[60,64]]}]');
  } finally {
    await page.goto("about:blank");
    await stack.api("DELETE", `/api/layouts/${lay.id}`);
  }
});

test("several layers + a color set: the set is spread over them; the draft strip shows the LEDs the layout uses", async ({ page, stack }) => {
  const cid = stack.ctl[KEY].id;
  // the controller has 300 LEDs; the layout draws only the first 150
  const lay = await stack.api("POST", "/api/layouts", {
    name: "E2E Half",
    runs: [
      { id: "h1", name: "Left", controllerId: cid, start: 0, count: 50, points: [[0, 0], [300, 0]] },
      { id: "h2", name: "Middle", controllerId: cid, start: 50, count: 50, points: [[300, 0], [600, 0]] },
      { id: "h3", name: "Right", controllerId: cid, start: 100, count: 50, points: [[600, 0], [900, 0]] },
    ],
  });
  try {
    await openStudio(page, stack);
    await page.waitForFunction(() => (LIGHTS?.layouts || []).some(l => l.name === "E2E Half"));
    await page.evaluate(() => { L = []; renderAll(); changed(); });
    await page.locator("#addlayer").click();
    await page.locator('#addmenu [data-add="perrun"]').click();
    // (other specs may leave layouts on this controller: keep only this layout's layers)
    await page.evaluate(id => { L = L.filter(l => l.target?.[0]?.layout === id); renderAll(); changed(); }, lay.id);
    await expect(page.locator("#layers .lrow")).toHaveCount(3);
    // the strip shows the LEDs the layouts use, not all 300
    expect(await page.evaluate(() => { const m = stripLeds(), used = LIGHTS.used.reduce((t, [a, b]) => t + b - a, 0); return [m?.length, used]; }))
      .toEqual(await page.evaluate(() => { const used = LIGHTS.used.reduce((t, [a, b]) => t + b - a, 0); return [used < COUNT ? used : undefined, used]; }));
    // select all, Rainbow: one color each (Solid shows one), in strip order
    await page.locator("#selall").check();
    await page.locator('#editor [data-act="sets"]').click();
    await page.locator('#setgroups [data-g="Everyday"]').click();
    await page.locator('#setlist [data-set="Rainbow"]').click();
    await page.locator("#psetdone").click();
    const firsts = () => page.evaluate(() => L.slice().sort((a, b) => resolveTarget(a)[0][0] - resolveTarget(b)[0][0]).map(l => hex(l.col[0])));
    expect(await firsts()).toEqual(["#ff0000", "#ff8000", "#ffff00"]);
    // a 3-color effect: each takes the next three
    await page.evaluate(() => setField("fx", FX.indexOf("Chase")));
    expect(await firsts()).toEqual(["#ff0000", "#00ff00", "#ff0000"]);
    // the draft strip is all lit, and its right end is the Right run
    const dark = await page.evaluate(() => { const c = renderBuild(); return [...Array(150).keys()].filter(p => !c[p]).length; });
    expect(dark).toBe(0);
    // clicking the strip picks the layer at that LED (strip positions → LEDs)
    const box = await page.locator("#cvBuild").boundingBox();
    const x = await page.evaluate(w => { const m = stripLeds(), n = m ? m.length : COUNT, j = m ? stripIndex(m, 120) : 120; return (j + 0.5) / n * w; }, box.width);
    await page.mouse.click(box.x + x, box.y + 8);
    expect(await page.evaluate(() => lname(focusLayer()))).toBe("Right");
    // one layer: a new effect keeps its place in the set (Middle stays green)
    await page.evaluate(() => { const m = L.find(l => lname(l) === "Middle"); selectLayers([m.id], m.id); setField("fx", FX.indexOf("Scanner")); });
    expect(await page.evaluate(() => hex(L.find(l => lname(l) === "Middle").col[0]))).toBe("#00ff00");
    // the Pattern tab shows the pattern (a still one: Scanner would draw over its colors); Effect brings Scanner back
    const mid = () => page.evaluate(() => { const m = L.find(l => lname(l) === "Middle"); return `${kindOf(m)} ${fxName(m.fx)}`; });
    await page.locator('#editor [data-kind="pattern"]').click();
    expect(await mid()).toBe("pattern Solid");
    // every effect on the pattern shows only the pattern's colors (its Effect-tab colors stay out)
    const patCols = () => page.evaluate(() => {
      // a lit LED must be one of the pattern's colors, maybe dimmed (twinkles and fades)
      const m = L.find(l => lname(l) === "Middle"), want = m.pattern.colors.map(h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16))), rs = getCompiled().ranges[m.id];
      const dimOf = (c, w) => { const k = Math.max(...c) / Math.max(...w); return c.every((v, i) => Math.abs(v - k * w[i]) <= 12); };
      let bad = 0;
      for (const t of [0.4, 1.1, 2.3]) { const fr = renderBuild(t); for (const [a, b] of rs) for (let p = a; p < b; p++) { const c = fr[p]; if (c && Math.max(...c) > 24 && !want.some(w => dimOf(c, w))) bad++; } }
      return bad;
    });
    for (const name of ["Blink", "Twinklefox"]) {
      await page.evaluate(n => setField("fx", FX.indexOf(n)), name);
      expect(await patCols(), name).toBe(0);
    }
    expect(await page.evaluate(() => PAL[L.find(l => lname(l) === "Middle").pal])).toBe("* Color 1");
    // an effect that can't show a pattern says so
    await page.evaluate(() => setField("fx", FX.indexOf("Aurora")));
    await expect(page.locator("#editor .ed-nopat")).toContainText("doesn't show your pattern");
    await page.evaluate(() => setField("fx", 0));
    await page.locator('#editor [data-kind="effect"]').click();
    expect(await mid()).toBe("effect Scanner");
    // adding a run that a layer higher in the list already shows: the editor says so, Move it above fixes it
    const left = await page.evaluate(() => { const l = L.find(l => lname(l) === "Left"); selectLayers([l.id], l.id); return l.id; });
    await page.locator('#editor [data-act="tgt"]').click();
    await expect(page.locator('#tgtbody .tg-it:has-text("Right") .tg-under')).toBeVisible();
    await page.locator('#tgtbody .tg-it:has-text("Right") input').check();
    await page.locator("#tgtdone").click();
    await expect(page.locator("#editor .ed-hid")).toContainText("50 of its LEDs are covered");
    await page.locator('#editor [data-act="raise"]').click();
    await expect(page.locator("#editor .ed-hid")).toHaveCount(0);
    expect(await page.evaluate(id => [...Array(150).keys()].filter(p => p >= 100).every(p => ownerAt(p) === id), left)).toBe(true);
    // paint layers take the set too
    await page.locator("#selall").check();
    await page.evaluate(() => { setKind("paint"); edit(() => { for (const l of L) l.paint = { [resolveTarget(l)[0][0]]: "123456" }; }); });
    await page.locator('#editor [data-act="sets"]').click();
    await page.locator('#setlist [data-set="Ice"]').click();
    await page.locator("#psetdone").click();
    expect(await page.evaluate(() => L.map(l => Object.values(l.paint)[0]))).toEqual(["ffffff", "ffffff", "ffffff"]);
  } finally {
    await page.goto("about:blank");
    await stack.api("DELETE", `/api/layouts/${lay.id}`);
  }
});

test("save the build as a scene (layers kept); presets.json stays valid", async ({ page, stack }) => {
  await openStudio(page, stack);
  await page.evaluate(() => { L = [newLayer(), newLayer({ n: "Top", target: [{ k: "leds", ranges: [[100, 200]] }] })]; renderAll(); changed(); });
  await openLib(page, "scenes");
  await page.locator("#scname").fill("E2E Scene A");
  await page.locator("#scsave").click();
  await expect(status(page)).toHaveText("Saved scene E2E Scene A", { timeout: 30000 });
  const file = await presetsOk(stack, KEY);
  const [id, p] = Object.entries(file).find(([, v]) => v.n === "E2E Scene A") || [];
  expect(id, "scene saved").toBeTruthy();
  expect(p.seg.filter(s => (s.stop ?? 0) > (s.start ?? 0)).length).toBe(2);
  expect(p.studio?.v).toBe(3);
  expect(p.studio.layers.map(l => l.n)).toEqual(["", "Top"]);
  await expect(page.locator("#scenes .librow .nm", { hasText: "E2E Scene A" })).toBeVisible();
  await until(() => lockFree(stack), { message: "lock released" });
  // a second scene, then show the first one
  await page.locator("#scname").fill("E2E Scene B");
  await page.locator("#scsave").click();
  await expect(status(page)).toHaveText("Saved scene E2E Scene B", { timeout: 30000 });
  const file2 = await presetsOk(stack, KEY);
  expect(Object.values(file2).filter(v => /^E2E Scene [AB]$/.test(v.n)).length).toBe(2);
  await page.locator("#scenes .librow", { hasText: "E2E Scene A" }).locator('[data-act="play"]').click();
  await until(async () => (await stack.emuState(KEY)).state.ps === +id, { message: "scene A playing" });
  // opening a scene brings its layers back
  await page.evaluate(() => { L = []; renderAll(); });
  await page.locator("#scenes .librow", { hasText: "E2E Scene A" }).locator('button[data-act="edit"]').click();
  await expect.poll(() => page.evaluate(() => L.map(l => l.n).join("|"))).toBe("|Top");
  await until(() => lockFree(stack), { message: "lock released" });
});

test("playlist: build, play now, save, play saved", async ({ page, stack }) => {
  await openStudio(page, stack);
  await openLib(page, "playlists");
  // the editor only shows while making one
  await expect(page.locator("#pledit")).toBeHidden();
  await page.locator('#plnew:visible, #playlists [data-pl="new"]:visible').first().click();
  await expect(page.locator("#pledit")).toBeVisible();
  await page.locator("#plname").fill("E2E Playlist");
  await expect(page.locator("#plrows .pl-row")).toHaveCount(2);     // starts with two scenes
  await page.locator("#pladd").click();
  await expect(page.locator("#plrows .pl-row")).toHaveCount(3);
  await page.locator('#plrows .pl-row[data-i="2"] [data-k="x"]').click();
  await expect(page.locator("#plrows .pl-row")).toHaveCount(2);
  const file = await presetsOk(stack, KEY);
  const a = +Object.entries(file).find(([, v]) => v.n === "E2E Scene A")[0], b = +Object.entries(file).find(([, v]) => v.n === "E2E Scene B")[0];
  await page.locator('#plrows .pl-row[data-i="0"] select').selectOption(String(a));
  await page.locator('#plrows .pl-row[data-i="1"] select').selectOption(String(b));
  // reorder: Alt+↓ on the first step's grip swaps them, then drag it back to the top
  await page.locator('#plrows .pl-row[data-i="0"] .plgrip').focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(() => page.evaluate(() => plSteps.map(s => s.ps).join(","))).toBe(`${b},${a}`);
  const g = await page.locator('#plrows .pl-row[data-i="1"] .plgrip').boundingBox(), t0 = await page.locator('#plrows .pl-row[data-i="0"]').boundingBox();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2); await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, t0.y + 2, { steps: 6 }); await page.mouse.up();
  await expect.poll(() => page.evaluate(() => plSteps.map(s => s.ps).join(","))).toBe(`${a},${b}`);
  await page.locator('#plrows .pl-row[data-i="0"] [data-k="dur"]').fill("2");
  await page.locator("#plplay").click();
  await expect(status(page)).toHaveText("Playing playlist");
  await until(async () => (await stack.emuState(KEY)).playlist?.len === 2, { message: "unsaved playlist running" });
  await page.locator("#plsave").click();
  await expect(status(page)).toHaveText("Saved playlist E2E Playlist", { timeout: 30000 });
  await expect(page.locator("#pledit")).toBeHidden();                // saving goes back to the list
  const f2 = await presetsOk(stack, KEY);
  const [pid, pl] = Object.entries(f2).find(([, v]) => v.n === "E2E Playlist");
  expect(pl.playlist.ps).toEqual([a, b]);
  expect(pl.playlist.dur[0]).toBe(20);
  await page.locator("#playlists .librow", { hasText: "E2E Playlist" }).locator('[data-act="play"]').click();
  await until(async () => (await stack.emuState(KEY)).playlist?.id === +pid, { message: "saved playlist running" });
  await until(() => lockFree(stack), { message: "lock released" });
});

test("custom effect: saved in the studio, used on a layer, installed on the controller, deleted", async ({ page, stack }) => {
  await openStudio(page, stack);
  await page.evaluate(() => { L = [newLayer({ n: "Base" }), newLayer({ n: "Fx", target: [{ k: "leds", ranges: [[0, 60]] }] })]; selectLayers([L[1].id], L[1].id); renderAll(); changed(); });
  await page.locator('#editor [data-kind="custom"]').click();
  await page.locator('#editor [data-act="effnew"]').click();
  await expect(page.locator("#effdlg")).toBeVisible();
  await page.locator("#effname").fill("E2E Effect");
  await page.locator("#e-block").fill("6");
  await page.locator("#e-block").press("Tab");
  await page.locator("#effsave").click();
  // saved on the server, not as controller presets
  await until(async () => (await stack.api("GET", "/api/effects")).effects.some(e => e.name === "E2E Effect"), { message: "effect in the studio library" });
  const eff = (await stack.api("GET", "/api/effects")).effects.find(e => e.name === "E2E Effect");
  expect(Object.values(await presetsOk(stack, KEY)).some(v => /^E2E Effect/.test(v.n || ""))).toBe(false);
  await page.locator("#effclose").click();
  // the layer plays it
  await expect.poll(() => page.evaluate(() => JSON.stringify(L.find(l => l.n === "Fx").custom))).toBe(JSON.stringify({ effectId: eff.id }));
  await page.locator("#send").click();
  await until(async () => (await stack.emuState(KEY)).playlist?.len > 1, { message: "draft effect playing", timeout: 45000 });
  await presetsOk(stack, KEY);
  await until(() => lockFree(stack), { message: "lock released" });
  // installed to play by itself, then removed from the library
  await openLib(page, "effects");
  const r = page.locator("#efflist .librow", { hasText: "E2E Effect" });
  await expect(r).toBeVisible();
  // Apply… asks which layers: put it on Base too
  await r.locator('button[data-act="apply"]').click();
  await expect(page.locator("#applydlg")).toBeVisible();
  await page.locator("#aplayers .aprow", { hasText: "Base" }).locator("input").check();
  await page.locator("#apgo").click();
  await expect(page.locator("#applydlg")).toBeHidden();
  await expect.poll(() => page.evaluate(() => L.find(l => l.n === "Base")?.custom?.effectId)).toBe(eff.id);
  await openLib(page, "effects");
  await r.locator('select[data-act="more"]').selectOption("play");
  await until(async () => Object.values(await presetsOk(stack, KEY)).some(v => v.n === "E2E Effect" && v.playlist), { message: "installed as a playlist", timeout: 45000 });
  await until(async () => (await stack.api("GET", "/api/effects")).effects.find(e => e.id === eff.id)?.installs?.[stack.ctl[KEY].id], { message: "install recorded" });
  await until(() => lockFree(stack), { message: "lock released" });
  await page.evaluate(() => { L = [newLayer()]; renderAll(); });   // the layer no longer uses it
  await page.locator("#efflist .librow", { hasText: "E2E Effect" }).locator('select[data-act="more"]').selectOption("del");
  await until(async () => !(await stack.api("GET", "/api/effects")).effects.some(e => e.id === eff.id), { message: "effect deleted" });
  await closeLib(page);
  JSON.parse(stack.emuFile(KEY, "glowsmith-presets-backup.json"));
});

test("favorite effects are written to the studio file", async ({ page, stack }) => {
  await openStudio(page, stack);
  await page.locator('#editor [data-act="pickfx"]').click();
  await page.locator("#fxsearch").fill("rainbow");
  const it = page.locator("#fxlist .fxi", { has: page.locator(".nm", { hasText: /^Rainbow$/ }) });
  await it.locator("[data-star]").click();
  await page.locator("#fxdone").click();
  const rb = fxNames.indexOf("Rainbow");
  await until(() => { const t = stack.emuFile(KEY, "glowsmith.json"); return t && JSON.parse(t).favFx.includes(rb); }, { message: "favorite saved" });
  await until(() => lockFree(stack), { message: "lock released" });
});

test("delete scenes; reload shows the same library", async ({ page, stack }) => {
  await openStudio(page, stack);
  await openLib(page, "scenes");
  await page.locator("#scenes .row", { hasText: "E2E Scene B" }).locator('[data-act="del"]').click();
  await expect(status(page)).toHaveText("Deleted E2E Scene B", { timeout: 30000 });
  const f = await presetsOk(stack, KEY);
  expect(Object.values(f).some(v => v.n === "E2E Scene B")).toBe(false);
  expect(Object.values(f).some(v => v.n === "E2E Scene A")).toBe(true);
  await page.reload();
  await expect(page.locator("#status")).toContainText("300 LEDs", { timeout: 20000 });
  await openLib(page, "scenes");
  await expect(page.locator("#scenes .row .nm", { hasText: "E2E Scene A" })).toBeVisible();
  await expect(page.locator("#scenes .row .nm", { hasText: "E2E Scene B" })).toHaveCount(0);
});

test("controller switcher and the matrix controller", async ({ page, stack }) => {
  await openStudio(page, stack, "mtrx");
  await expect(page.locator("#ctlname")).toHaveText("Matrix");
  await page.getByRole("button", { name: /Switch controller/ }).click();
  await page.getByRole("menuitem", { name: "Roofline" }).click();
  await expect(page).toHaveURL(/c=c_roof/);
  await expect(page.locator("#status")).toContainText("300 LEDs", { timeout: 20000 });
});

test("editor: a slider drag keeps the control, one undo step, list follows; brightness follows the drag; idle = no animation loop", async ({ page, stack }) => {
  await openStudio(page, stack);
  await page.evaluate(() => { L = [newLayer({ n: "Slider", fx: 8 }), newLayer({ n: "Other" })]; hist = []; redoHist = []; renderAll(); setFocus(L[0].id); });
  const r = await page.evaluate(() => {
    const el = document.querySelector('#editor input[data-k="sx"]'); el.__mark = 1;
    const h0 = hist.length, t = performance.now();
    for (let v = 1; v <= 120; v++) { el.value = String(v); el.dispatchEvent(new Event("input", { bubbles: true })); }
    const ms = performance.now() - t;
    // the old path rebuilt the layer list on every input event: same 120 edits through renderAll, for the record
    const t2 = performance.now();
    ED.hold = true; for (let v = 1; v <= 120; v++) edit(() => { focusLayer().ix = v; }, { merge: true }); ED.hold = false;
    const msOld = performance.now() - t2;
    return { same: document.querySelector('#editor input[data-k="sx"]')?.__mark === 1, sx: focusLayer().sx, steps: hist.length - h0, ms, msOld };
  });
  console.log(`slider: 120 input events ${r.ms.toFixed(1)} ms (list rebuilt each time: ${r.msOld.toFixed(1)} ms)`);
  expect(r.same).toBe(true);                // the slider under the finger wasn't replaced
  expect(r.sx).toBe(120);
  expect(r.steps).toBeLessThanOrEqual(2);   // the drag (+ the comparison edits) collapse into one undo step each
  await page.evaluate(() => undo());
  expect(await page.evaluate(() => focusLayer().ix)).toBe(128);
  // brightness: dragged quickly, the lights end at the last value (one request at a time, latest wins)
  await page.evaluate(() => { const b = document.querySelector("#bri"); for (let v = 10; v <= 250; v += 10) { b.value = String(v); b.dispatchEvent(new Event("input", { bubbles: true })); } });
  await until(async () => (await stack.emuState(KEY)).state.bri === 250, { message: "brightness reached the lights" });
  // nothing animating: no rAF loop running for the draft strip; Animate starts it, turning it off stops it
  await page.evaluate(() => setAnimate(false));
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => animRaf)).toBe(0);
  await page.evaluate(() => setAnimate(true));
  expect(await page.evaluate(() => animRaf)).not.toBe(0);
  await page.evaluate(() => setAnimate(false));
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => animRaf)).toBe(0);
  // the Library opened straight onto Effects runs its preview
  await page.evaluate(() => { ui.libTab = "effects"; openLibrary("effects"); });
  expect(await page.evaluate(() => libFxRaf)).not.toBe(0);
  await closeLib(page);
});

test("rename: a controller's pre-Glowsmith /wled-studio.json is read once, then saved as /glowsmith.json", async ({ page, stack }) => {
  const fs = await import("node:fs"), path = await import("node:path");
  const dir = path.join(stack.emuDir, String(stack.ctl[KEY].port));
  fs.rmSync(path.join(dir, "glowsmith.json"), { force: true });
  fs.writeFileSync(path.join(dir, "wled-studio.json"), JSON.stringify({ v: 1, favFx: [], favColors: ["#123456"], mySets: [{ name: "Old set", colors: ["#ff0000", "#00ff00"] }] }));
  await openStudio(page, stack);
  await page.waitForFunction(() => store.favColors.includes("#123456") && store.mySets.some(s => s.name === "Old set"), null, { timeout: 20000 });
  await page.evaluate(() => updateStore(st => { st.favColors.push("#abcdef"); }));
  await until(() => { const t = stack.emuFile(KEY, "glowsmith.json"); if (!t) return false; const d = JSON.parse(t); return d.favColors.includes("#123456") && d.favColors.includes("#abcdef") && d.mySets.some(s => s.name === "Old set"); },
    { message: "the old file's favorites saved under the new name" });
  await until(() => lockFree(stack), { message: "lock released" });
  fs.rmSync(path.join(dir, "wled-studio.json"), { force: true });
});
