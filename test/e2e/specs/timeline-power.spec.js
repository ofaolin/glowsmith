// The timeline editor's bigger tools: "Produce the show" (auto-build: Glowsmith's music
// effects cast on the props, with its options and color sets), song sections (find, rename, copy a section's cues to
// another), group lanes with a chase across the controllers, keyframes and
// "follow the music", box selection, nudging and repeating, the visual effect
// picker (search, favorites, saved looks), and the house preview.
import { test, expect, until } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });

// 48 s at 120 BPM (first beat at 0): quiet 16 s, loud 16 s, quiet 16 s; a kick on every beat (22.05 kHz, 16-bit WAV)
function dynamicSong() {
  const SR = 22050, sec = 48, n = SR * sec, pcm = new Int16Array(n);
  const amp = t => (t >= 16 && t < 32 ? 1 : 0.12);
  for (let t = 0; t < sec; t += 0.5) {
    const s = Math.round(t * SR), a = amp(t);
    for (let i = 0; i < SR * 0.2 && s + i < n; i++) pcm[s + i] += Math.sin(2 * Math.PI * 55 * i / SR) * Math.exp(-i / (SR * 0.06)) * 22000 * a;
    for (let i = 0; i < SR * 0.5 && s + i < n; i++) pcm[s + i] += Math.sin(2 * Math.PI * 330 * (s + i) / SR) * 2500 * a;
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n * 2, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(n * 2, 40);
  return Buffer.concat([h, Buffer.from(pcm.buffer)]);
}
const tlOf = page => page.evaluate(() => window.__timeline.tl);
const insp = page => page.getByRole("complementary", { name: "Inspector" });
async function playheadAt(page, ms) {
  await page.evaluate(() => scrollTo(0, 0));   // the ruler, not under the sticky toolbar
  const rb = await page.locator(".tle-ruler .tle-track").boundingBox(), z = await page.evaluate(() => window.__timeline.z);
  await page.mouse.click(rb.x + ms * z, rb.y + rb.height / 2);
  await until(() => page.evaluate(t => Math.abs(window.__timeline.playhead - t) < 80, ms), { message: "playhead" });
}

let showId = null, ctls = [], layoutId = null;
test.beforeAll(async ({ stack }) => {
  await stack.heal();
  await stack.api("POST", "/api/player/stop", {});
  for (const s of (await stack.api("GET", "/api/shows")).shows) await stack.api("DELETE", `/api/shows/${s.id}`);
  for (const l of (await stack.api("GET", "/api/layouts")).layouts) await stack.api("DELETE", `/api/layouts/${l.id}`);
  ctls = (await stack.api("GET", "/api/controllers")).controllers;
  // the first controller's lights as props: two eaves (mirrored) and a peak in the right one
  layoutId = (await stack.api("POST", "/api/layouts", { name: "Power house", canvas: { w: 1600, h: 900 },
    runs: [{ id: "r_l", name: "Left eave", controllerId: ctls[0].id, start: 0, count: 100, points: [[100, 300], [700, 300]] },
      { id: "r_r", name: "Right eave", controllerId: ctls[0].id, start: 100, count: 100, points: [[900, 300], [1500, 300]] }],
    sections: [{ id: "s_p", name: "Peak", controllerId: ctls[0].id, ranges: [[140, 160]] }] })).id;
  await until(async () => { const st = await stack.api("GET", "/api/status"); return ctls.every(c => st[c.id]?.info?.leds?.count); }, { message: "LED counts" });
  const show = await stack.api("POST", "/api/shows", { name: "Power tools", kind: "timeline" });
  showId = show.id;
  const r = await fetch(`${stack.url}/api/shows/${showId}/audio`, { method: "PUT", body: dynamicSong(), headers: { "content-type": "audio/wav", "x-filename": "dynamic.wav" } });
  expect(r.status).toBe(200);
});
test.afterAll(async ({ stack }) => {
  await stack.api("POST", "/api/player/stop", {}).catch(() => {});
  if (layoutId) await stack.api("DELETE", `/api/layouts/${layoutId}`).catch(() => {});
});
// each test's edits are saved before the next one opens the show (saving waits 0.7 s after the last change)
test.afterEach(async ({ page }) => {
  if (await page.evaluate(() => !!window.__timeline?.tl).catch(() => false)) await until(() => page.evaluate(() => !window.__timeline.dirty), { message: "saved" });
});

async function open(page) {
  await page.goto(`/timeline.html?s=${showId}`);
  await until(() => page.evaluate(() => !!window.__timeline?.song?.energy && !!window.__timeline.tl.energy && [...window.__timeline.lanes.values()].every(l => l.renderer)), { message: "song read, engines ready", timeout: 30000 });
}

test("produce the show: the options, finds the beats and sections, separates first; on the props and the whole house; try another; undo", async ({ page, stack }) => {
  await page.addInitScript(() => localStorage.setItem("glowsmith:stems-on", "server"));   // it separates first: on the test server
  await open(page);
  // the song's loudness and its hits go with the show (the server's player reads them)
  await until(async () => { const t = (await stack.api("GET", `/api/shows/${showId}`)).timeline; return !!t.energy?.high; }, { message: "energy saved" });
  await until(async () => ((await tlOf(page)).props || []).length === 3, { message: "the layout's props taken" });
  await insp(page).getByRole("button", { name: "Produce the show" }).click();
  const d = page.getByRole("dialog", { name: "Produce the show" });
  await expect(d.locator("[data-uses]")).toContainText("Finds the beats · finds the sections · separates the instruments · 3 props");
  await expect(d).not.toContainText(/draft/i);
  // the options: Balanced, Lively, colors from the song
  for (const [group, on] of [["Intensity", "Balanced"], ["Movement", "Lively"], ["Colors", "From the song"]]) {
    const g = d.getByRole("group", { name: group });
    await expect(g.getByRole("button", { name: on })).toHaveAttribute("aria-pressed", "true");
  }
  await expect(d.getByRole("group", { name: "Intensity" }).getByRole("button")).toHaveText(["Calm", "Balanced", "Wild"]);
  await expect(d.getByRole("group", { name: "Movement" }).getByRole("button")).toHaveText(["Steady", "Lively", "Restless"]);
  await d.getByRole("group", { name: "Intensity" }).getByRole("button", { name: "Wild" }).click();
  await d.getByRole("button", { name: "Build" }).click();
  await expect(page.locator(".toast", { hasText: /Built \d+ cues/ })).toBeVisible({ timeout: 30000 });
  let tl = await tlOf(page);
  expect(Math.round(tl.bpm)).toBe(120);
  expect(tl.sections.map(s => s.name)).toEqual(["Intro", "Chorus", "Outro"]);
  expect(tl.sections.map(s => Math.round(s.at / 1000))).toEqual([0, 16, 32]);
  await expect(page.locator(".tle-sec")).toHaveCount(3);
  expect(tl.hits.kick.length).toBeGreaterThan(40);                    // a kick on every beat of the song
  expect(Object.keys(tl.stems?.level || {}).length).toBeGreaterThan(0);   // separated first
  const [, ch] = tl.sections;
  const propIds = new Set(tl.props.map(p => p.id));
  expect(tl.cues.length).toBeGreaterThan(8);
  expect(tl.cues.every(c => c.state.gs)).toBe(true);                       // Glowsmith's own effects
  expect(tl.cues.some(c => propIds.has(c.controllerId))).toBe(true);        // on the props
  expect(tl.cues.some(c => c.controllerId === ctls[1].id)).toBe(true);      // and on a controller without props (one prop)
  const impact = tl.cues.find(c => c.controllerId === "all" && Math.abs(c.at - ch.at) <= 1000);   // the drop's impact on the whole house (on the bar line)
  expect(impact).toBeTruthy();
  expect(tl.cues.filter(c => c.at <= impact.at - 100 && impact.at - 100 < c.at + c.dur)).toHaveLength(0);     // dark the moment before
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.cues.length === tl.cues.length, { message: "saved (valid)" });
  // the preview lights up in the loud part
  const lit = await page.evaluate(() => { let n = 0; for (const l of window.__timeline.lanes.values()) for (let t = 17000; t < 31000; t += 250) { const rgb = l.renderer.render(t, t); for (let i = 0; i < rgb.length; i++) if (rgb[i] > 40) { n++; break; } } return n; });
  expect(lit).toBeGreaterThan(20);
  const first = JSON.stringify(tl.cues.map(c => [c.controllerId, c.state]));
  // another production
  await page.locator(".toast").getByRole("button", { name: "Try another" }).click();
  await until(async () => JSON.stringify((await tlOf(page)).cues.map(c => [c.controllerId, c.state])) !== first, { message: "another one" });
  // undo takes it back (the sections, beats and instruments stay)
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await until(async () => (await tlOf(page)).cues.length === 0, { message: "undone" });
  tl = await tlOf(page);
  expect(tl.sections).toHaveLength(3);
  expect(Object.keys(tl.stems?.level || {}).length).toBeGreaterThan(0);
  await page.evaluate(() => localStorage.removeItem("glowsmith:stems-on"));
});

test("produce with my color sets: picked as chips, only their colors; remembered; one section, keeping my cues", async ({ page, stack }) => {
  await open(page);
  await page.getByRole("button", { name: "Auto-build", exact: true }).click();
  const d = page.getByRole("dialog", { name: "Produce the show" });
  // "My color sets" with none yet: the picker opens; several can be picked
  await d.getByRole("group", { name: "Colors" }).getByRole("button", { name: "My color sets" }).click();
  const cd = page.getByRole("dialog", { name: "Color sets for the show" });
  await expect(cd.getByRole("listbox", { name: "Color sets" })).toHaveAttribute("aria-multiselectable", "true");
  await cd.getByRole("button", { name: /^Everyday/ }).click();
  await cd.getByRole("option", { name: "Ocean", exact: true }).click();
  await cd.getByRole("option", { name: "Forest", exact: true }).click();
  await expect(cd.getByRole("option", { name: "Ocean", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(cd).toContainText("2 picked: Ocean, Forest");
  await cd.getByRole("button", { name: "Done" }).click();
  const chips = d.getByRole("list", { name: "Your color sets" }).getByRole("listitem");
  await expect(chips).toHaveText(["Ocean", "Forest"]);
  await d.getByRole("button", { name: "Remove Forest" }).click();
  await expect(chips).toHaveText(["Ocean"]);
  await d.getByRole("button", { name: "Build" }).click();
  await expect(page.locator(".toast", { hasText: /Built \d+ cues/ })).toBeVisible({ timeout: 30000 });
  let tl = await tlOf(page);
  const ocean = ["0,48,255", "0,160,255", "0,255,208", "0,0,160"];
  const cols = c => (c.state.gs.fx === "stack" ? c.state.gs.layers : [c.state.gs]).flatMap(l => l.col || []).map(x => x.join());
  expect(tl.cues.length).toBeGreaterThan(8);
  expect(tl.cues.every(c => cols(c).every(x => ocean.includes(x))), "only the set's colors").toBe(true);
  expect(tl.cues.every(c => c.cset?.name === "Ocean")).toBe(true);
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.cues.length === tl.cues.length, { message: "saved (valid)" });
  // one section, keeping my cues: only where nothing lights the same LEDs; then replacing them there
  const [, ch, out] = tl.sections;
  const outside = JSON.stringify(tl.cues.filter(c => c.at + c.dur <= ch.at || c.at >= out.at).map(c => c.id).sort());
  await page.locator(".tle-sec").nth(1).click();
  await insp(page).getByRole("button", { name: "Produce this section" }).click();
  const d2 = page.getByRole("dialog", { name: "Produce the show" });
  await expect(d2.getByRole("group", { name: "Colors" }).getByRole("button", { name: "My color sets" })).toHaveAttribute("aria-pressed", "true");   // remembered
  await expect(d2.getByRole("list", { name: "Your color sets" }).getByRole("listitem")).toHaveText(["Ocean"]);
  await expect(d2.getByRole("group", { name: "Where" }).getByRole("button", { name: "Chorus" })).toHaveAttribute("aria-pressed", "true");
  await d2.getByRole("group", { name: "Your cues" }).getByRole("button", { name: "Keep mine" }).click();
  await d2.getByRole("button", { name: "Build" }).click();
  // the chorus is full already: nothing built (and no "Try another" for nothing)
  await expect(page.locator(".toast", { hasText: "Nothing to add" })).toBeVisible();
  await expect(page.locator(".toast", { hasText: "Nothing to add" }).getByRole("button", { name: "Try another" })).toHaveCount(0);
  expect((await tlOf(page)).cues.length).toBe(tl.cues.length);
  await page.locator(".tle-sec").nth(1).click();
  await insp(page).getByRole("button", { name: "Produce this section" }).click();
  const d3 = page.getByRole("dialog", { name: "Produce the show" });
  await d3.getByRole("group", { name: "Colors" }).getByRole("button", { name: "From the song" }).click();
  await d3.getByRole("button", { name: "Build" }).click();
  await until(async () => { const x = (await tlOf(page)).cues.filter(c => c.at >= ch.at && c.at < out.at); return x.length > 3 && x.every(c => !c.cset); }, { message: "the chorus produced again, from the song", timeout: 30000 });
  tl = await tlOf(page);
  const ids = new Set(tl.cues.map(c => c.id));
  expect(JSON.parse(outside).every(id => ids.has(id))).toBe(true);   // the rest stays
  const inCh = tl.cues.filter(c => c.at >= ch.at && c.at < out.at);
  expect(inCh.length).toBeGreaterThan(3);
  expect(inCh.every(c => !c.cset)).toBe(true);                     // from the song now
  expect(tl.cues.filter(c => c.cset?.name === "Ocean").every(c => c.at + c.dur <= ch.at || c.at >= out.at)).toBe(true);
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.cues.length === tl.cues.length, { message: "saved (valid)" });
});

test("a beat look on the drums: pick the kick drum for a cue", async ({ page }) => {
  await open(page);
  const c0 = (await tlOf(page)).cues.find(c => c.controllerId !== "all");
  await page.locator(`.tle-cue[data-cue="${c0.id}"]`).click();
  const p = insp(page);
  await p.getByRole("group", { name: "On the beat" }).getByRole("button", { name: "Flash" }).click();
  await p.getByLabel("On", { exact: true }).selectOption("kick");
  await p.getByRole("group", { name: "Follow the music" }).getByRole("button", { name: "Treble" }).click();
  const c = (await tlOf(page)).cues.find(x => x.id === c0.id);
  expect(c).toMatchObject({ beat: "flash", beatOn: "kick", react: { to: "treble" } });
});

test("sections: select one, rename, copy its cues to another; double-click selects its cues", async ({ page }) => {
  await open(page);
  await page.locator(".tle-sec").nth(1).click();
  const p = insp(page);
  await expect(p).toContainText("Section");
  await p.getByLabel("Name").fill("Big chorus");
  await p.getByLabel("Name").press("Enter");
  await expect(page.locator(".tle-sec").nth(1)).toContainText("Big chorus");
  const before = (await tlOf(page)).cues.length;
  const secs = (await tlOf(page)).sections;
  const inChorus = (await tlOf(page)).cues.filter(c => c.at >= secs[1].at - 50 && c.at < secs[2].at).length;
  await p.getByRole("button", { name: "Copy its cues" }).click();
  await expect(page.locator(".toast", { hasText: `copied from “Big chorus”` })).toBeVisible();
  // remove the outro's cues, then paste the chorus there
  await page.locator(".tle-sec").nth(2).dblclick();
  await until(async () => (await page.evaluate(() => window.__timeline.sel)).length > 0, { message: "outro cues selected" });
  await page.keyboard.press("Delete");
  await page.locator(".tle-sec").nth(2).click();
  await insp(page).getByRole("button", { name: "Paste at its start" }).click();
  const tl = await tlOf(page);
  const pasted = tl.cues.filter(c => c.at >= secs[2].at - 50);
  expect(pasted.length).toBe(inChorus);
  expect(tl.cues.length).toBeGreaterThanOrEqual(before - 20);
  expect(pasted.every(c => c.state.gs)).toBe(true);
});

test("a group lane: cues play on its controllers, and a chase runs across them on the beat", async ({ page }) => {
  await open(page);
  // a clean slate
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  await page.getByRole("button", { name: "Group", exact: true }).click();
  const gd = page.getByRole("dialog", { name: "New group" });
  await gd.getByLabel("Name").fill("Front");
  await gd.getByRole("button", { name: ctls[0].name }).click();
  await gd.getByRole("button", { name: ctls[1].name }).click();
  await gd.getByRole("button", { name: "Add the group" }).click();
  const lane = page.locator(".tle-lane.is-group", { hasText: "Front" });
  await expect(lane).toBeVisible();
  // a white cue on the group lane, chasing on the beat
  const tb = await lane.locator(".tle-track").boundingBox(), z = await page.evaluate(() => window.__timeline.z);
  await lane.locator(".tle-track").dblclick({ position: { x: Math.round(1000 * z), y: tb.height / 2 } });
  await expect(lane.locator(".tle-cue")).toHaveCount(1);
  const p = insp(page);
  await p.locator("[data-fxbtn]").click();
  await page.getByRole("dialog", { name: /^Effect for/ }).getByRole("listbox", { name: "Effect" }).getByRole("option", { name: "Solid", exact: true }).click();
  await page.getByRole("dialog", { name: /^Effect for/ }).getByRole("button", { name: "Done" }).click();
  await p.getByLabel("Color 1", { exact: true }).fill("#ffffff");
  await p.getByLabel("Length (s)").fill("8");
  await p.getByLabel("Length (s)").press("Enter");
  await p.getByRole("group", { name: "On the beat" }).getByRole("button", { name: "Chase" }).click();
  const tl = await tlOf(page);
  const g = tl.groups[0], c = tl.cues[0];
  expect(c.controllerId).toBe(g.id);
  expect(c.beat).toBe("chase");
  // in the preview, the two controllers take turns; the others stay dark
  const lit = await page.evaluate(({ ids, at }) => {
    const out = [];
    for (let k = 0; k < 4; k++) {
      const t = at + k * 500 + 100;
      out.push(ids.map(id => window.__timeline.lanes.get(id).renderer.render(t, t)[0] > 100));
    }
    return out;
  }, { ids: ctls.map(x => x.id), at: Math.ceil(c.at / 500) * 500 });
  for (const row of lit) {
    expect(row.slice(0, 2).filter(Boolean)).toHaveLength(1);
    expect(row.slice(2).some(Boolean)).toBe(false);
  }
  expect(lit[0][0]).not.toBe(lit[1][0]);
  // a scene can't go on a group lane: the Scene button is off there
  await expect(p.getByRole("button", { name: "Scene" })).toBeDisabled();
});

test("keyframes and follow the music on a cue", async ({ page, stack }) => {
  await open(page);
  const tl0 = await tlOf(page);
  const c0 = tl0.cues[0];
  await page.locator(`.tle-cue[data-cue="${c0.id}"]`).click();
  const p = insp(page);
  // brightness keys: dark at the start, full 4 s in
  await playheadAt(page, c0.at + 50);
  await p.getByRole("group", { name: "Changes over the cue" }).getByRole("button", { name: /^Brightness/ }).click();
  await p.getByRole("button", { name: "Key at the playhead" }).click();
  await p.getByLabel(/Brightness at 0\.\d\d s/).fill("0");
  await p.getByLabel(/Brightness at 0\.\d\d s/).press("Tab");
  await playheadAt(page, c0.at + 4000);
  await p.getByRole("button", { name: "Key at the playhead" }).click();
  await expect(page.locator(`.tle-cue[data-cue="${c0.id}"] .tle-key`)).toHaveCount(2);
  let c = (await tlOf(page)).cues[0];
  expect(c.keys.bri).toHaveLength(2);
  expect(c.keys.bri[0][1]).toBe(0);
  // dragging a point changes it
  const pt = await page.locator(`.tle-cue[data-cue="${c0.id}"] .tle-key`).nth(1).boundingBox();
  await page.mouse.move(pt.x + 5, pt.y + 5); await page.mouse.down(); await page.mouse.move(pt.x + 5, pt.y + 30, { steps: 4 }); await page.mouse.up();
  c = (await tlOf(page)).cues[0];
  expect(c.keys.bri[1][1]).toBeLessThan(255);
  // follow the bass
  await p.getByRole("group", { name: "Follow the music" }).getByRole("button", { name: "Bass" }).click();
  await p.getByLabel("Speed follows the music by").fill("80");
  c = (await tlOf(page)).cues[0];
  expect(c.react).toMatchObject({ to: "bass", bri: 60, sx: 80 });
  await expect(page.locator(`.tle-cue[data-cue="${c0.id}"] .tle-cue-mark`)).toHaveCount(2);
  // the server keeps it all
  await until(async () => { const s = await stack.api("GET", `/api/shows/${showId}`); const x = s.timeline.cues.find(y => y.id === c0.id); return x?.react?.sx === 80 && x.keys?.bri?.length === 2; }, { message: "saved" });
});

test("box select, nudge by a beat, repeat; the effect picker and color sets (the Forge's): groups, search, favorites, 🔒, saved looks", async ({ page, stack }) => {
  await open(page);
  // a cue on each of two controller lanes
  const z = await page.evaluate(() => window.__timeline.z);
  for (const id of [ctls[0].id, ctls[1].id]) {
    const tr = page.locator(`.tle-lane[data-lane="${id}"] .tle-track`), b = await tr.boundingBox();
    await tr.dblclick({ position: { x: Math.round(20000 * z), y: b.height / 2 } });
  }
  const ids = (await tlOf(page)).cues.filter(c => c.at >= 19000 && c.at < 21000).map(c => c.id);
  expect(ids).toHaveLength(2);
  // a box around both
  const a = await page.locator(`.tle-lane[data-lane="${ctls[0].id}"] .tle-track`).boundingBox(), b = await page.locator(`.tle-lane[data-lane="${ctls[1].id}"] .tle-track`).boundingBox();
  await page.mouse.move(a.x + 19000 * z, a.y + 3); await page.mouse.down();
  await page.mouse.move(b.x + 23000 * z, b.y + b.height - 3, { steps: 6 }); await page.mouse.up();
  expect((await page.evaluate(() => window.__timeline.sel)).sort()).toEqual(ids.sort());
  // → moves them a beat
  const at0 = (await tlOf(page)).cues.find(c => c.id === ids[0]).at;
  await page.keyboard.press("ArrowRight");
  expect(Math.abs((await tlOf(page)).cues.find(c => c.id === ids[0]).at - (at0 + 60000 / (await tlOf(page)).bpm))).toBeLessThanOrEqual(1);
  // repeat twice, every bar
  await page.keyboard.press("r");
  const rd = page.getByRole("dialog", { name: "Repeat 2 cues" });
  await rd.getByLabel("Times").fill("2");
  await rd.getByLabel("Every (bars)").fill("2");
  await rd.getByRole("button", { name: "Repeat" }).click();
  const all = (await tlOf(page)).cues.filter(c => c.controllerId === ctls[0].id && c.at >= at0);
  const bar = 240000 / (await tlOf(page)).bpm;   // the found tempo: ~120 BPM
  const got = all.map(c => c.at).sort((x, y) => x - y), want = [0, 1, 2].map(k => got[0] + k * 2 * bar);
  expect(got).toHaveLength(3);
  got.forEach((v, i) => expect(Math.abs(v - want[i])).toBeLessThanOrEqual(2));
  // the effect picker (the Forge's, as a dialog): groups, search, star, favorites, 🔒
  await page.locator(`.tle-cue[data-cue="${ids[0]}"]`).click();
  const p = insp(page);
  await p.locator("[data-fxbtn]").click();
  const fd = page.getByRole("dialog", { name: /^Effect for/ });
  const list = fd.getByRole("listbox", { name: "Effect" });
  await expect(fd.getByRole("group", { name: "Groups" })).toContainText("Fire, water & nature");
  await expect(fd.getByRole("group", { name: "Groups" })).not.toContainText("Music-reactive");   // a show can't use them
  await fd.getByLabel("Search effects").fill("fire");
  await expect(list.getByRole("option", { name: "Fire 2012" })).toBeVisible();
  await expect(list.getByRole("option", { name: "Rainbow", exact: true })).toHaveCount(0);
  await expect(list.getByRole("option", { name: "GEQ" })).toHaveCount(0);   // sound-reactive: not offered
  await fd.getByRole("button", { name: "Favorite Fire 2012" }).click();
  await fd.getByLabel("Search effects").fill("");
  await fd.getByRole("button", { name: /★ Favorites/ }).click();
  await expect(list.getByRole("option")).toHaveCount(1);
  await list.getByRole("option", { name: "Fire 2012" }).click();
  expect((await tlOf(page)).cues.find(c => c.id === ids[0]).state.seg[0].fx).toBe(66);
  await expect(list.getByRole("option", { name: "Fire 2012" })).toHaveAttribute("aria-selected", "true");
  // 🔒 effects (their own colors) can be hidden
  await fd.getByRole("button", { name: /All effects/ }).click();
  await expect(list.getByRole("option", { name: "Pride 2015", exact: true })).toContainText("🔒");
  await fd.getByLabel(/Hide 🔒/).check();
  await expect(list.getByRole("option", { name: "Pride 2015", exact: true })).toHaveCount(0);
  await expect(list.getByRole("option", { name: "Rainbow", exact: true })).toBeVisible();   // a palette effect: it takes your colors
  await fd.getByLabel(/Hide 🔒/).uncheck();
  // the pictures are drawn by the engine (not blank)
  await until(() => page.evaluate(() => [...document.querySelectorAll('.tle-pick-row canvas')].some(cv => cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data.some((v, i) => i % 4 !== 3 && v > 40))), { message: "pictures drawn" });
  // save the look, apply it to the other cue
  await fd.getByRole("button", { name: /Saved looks/ }).click();
  await fd.getByRole("button", { name: "Save this cue's look" }).click();
  const sd = page.getByRole("dialog", { name: "Save this look" });
  await sd.getByLabel("Name").fill("Hot roof");
  await sd.getByRole("button", { name: "Save" }).click();
  await expect(fd.getByRole("option", { name: "Hot roof" })).toBeVisible();
  await fd.getByRole("button", { name: "Done" }).click();
  await page.locator(`.tle-cue[data-cue="${ids[1]}"]`).click();
  await insp(page).locator("[data-fxbtn]").click();
  const fd2 = page.getByRole("dialog", { name: /^Effect for/ });
  await fd2.getByRole("button", { name: /Saved looks/ }).click();
  await fd2.getByRole("option", { name: "Hot roof" }).click();
  expect((await tlOf(page)).cues.find(c => c.id === ids[1]).state.seg[0].fx).toBe(66);
  // a color set (the Forge's): fills the colors; a new effect keeps them
  await fd2.getByRole("button", { name: /All effects/ }).click();
  await fd2.getByLabel("Search effects").fill("chase");
  await fd2.getByRole("option", { name: "Chase", exact: true }).click();
  await fd2.getByRole("button", { name: "Done" }).click();
  await insp(page).getByRole("button", { name: "Color sets" }).click();
  const cd = page.getByRole("dialog", { name: /^Colors for/ });
  await cd.getByRole("button", { name: /^Everyday/ }).click();
  await cd.getByRole("option", { name: "Ocean", exact: true }).click();
  await cd.getByRole("button", { name: "Done" }).click();
  let cue = (await tlOf(page)).cues.find(c => c.id === ids[1]);
  expect(cue.cset).toEqual({ name: "Ocean", colors: ["#0030ff", "#00a0ff", "#00ffd0", "#0000a0"] });
  expect(cue.state.seg[0].col[0]).toEqual([0, 0x30, 0xff]);
  await expect(insp(page).locator(".field-label", { hasText: "Colors" })).toContainText("Ocean");
  await insp(page).locator("[data-fxbtn]").click();
  const fd3 = page.getByRole("dialog", { name: /^Effect for/ });
  await fd3.getByLabel("Search effects").fill("colorwaves");
  await fd3.getByRole("option", { name: "Colorwaves", exact: true }).click();
  await fd3.getByRole("button", { name: "Done" }).click();
  cue = (await tlOf(page)).cues.find(c => c.id === ids[1]);
  expect(cue.state.seg[0].col.map(c => c.join(","))).toEqual(["0,48,255", "0,160,255", "0,255,208"]);   // a palette effect: all three, from the set
  expect(cue.state.seg[0].pal).toBeGreaterThan(0);                                                     // and the palette made of them
  // WLED's palettes in the same dialog
  await insp(page).locator("[data-palbtn]").click();
  const pd = page.getByRole("dialog", { name: /^Colors for/ });
  await expect(pd.getByRole("button", { name: /WLED palettes/ })).toHaveAttribute("aria-pressed", "true");
  await pd.getByRole("option", { name: "Lava", exact: true }).click();
  await pd.getByRole("button", { name: "Done" }).click();
  cue = (await tlOf(page)).cues.find(c => c.id === ids[1]);
  expect(cue.cset).toBeUndefined();
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.cues.find(c => c.id === ids[1])?.cset === undefined, { message: "saved" });
});

// separated tracks for the 48 s song: a voice (sung notes, rising), a kick on every beat, bass notes on the off-beats
function wav(sec, fn, SR = 11025) {
  const n = SR * sec, pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = Math.max(-32767, Math.min(32767, Math.round(fn(i / SR) * 30000)));
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n * 2, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(n * 2, 40);
  return Buffer.concat([h, Buffer.from(pcm.buffer)]);
}
const tracks = () => [
  { name: "vocals.wav", mimeType: "audio/wav", buffer: wav(48, t => { const k = Math.floor(t / 2); if (t % 2 > 1.6) return 0; const f = 196 * Math.pow(2, (k % 8) / 12); return 0.4 * Math.sin(2 * Math.PI * f * t) + 0.15 * Math.sin(4 * Math.PI * f * t); }) },
  { name: "drums.wav", mimeType: "audio/wav", buffer: wav(48, t => { const u = t % 0.5; return 0.8 * Math.sin(2 * Math.PI * 55 * u) * Math.exp(-u / 0.06); }) },
  { name: "bass.wav", mimeType: "audio/wav", buffer: wav(48, t => { const u = (t + 0.25) % 0.5; return 0.6 * Math.sin(2 * Math.PI * 82 * t) * Math.exp(-u / 0.15); }) },
];

test("instruments: tracks separated elsewhere; the lights follow them; produced on them", async ({ page, stack }) => {
  await open(page);
  await page.getByRole("button", { name: "Song & settings" }).click();
  const p = insp(page);
  await expect(p.getByRole("button", { name: /Separate (again|the instruments)/ })).toBeEnabled();
  // a file that isn't named after an instrument
  await p.locator("input[data-sep-files]").setInputFiles([{ name: "mystery.wav", mimeType: "audio/wav", buffer: wav(1, () => 0) }]);
  await expect(page.locator(".toast", { hasText: "Which instrument is “mystery.wav”" })).toBeVisible();
  await p.locator("input[data-sep-files]").setInputFiles(tracks());
  await expect(page.locator(".toast", { hasText: "Instruments: Vocals, Drums, Bass" })).toBeVisible({ timeout: 20000 });
  await expect(p.locator(".tle-inst-chips .chip")).toHaveText(["Vocals", "Drums", "Bass"]);
  await expect(page.locator(".tle-inst")).toBeVisible();
  let tl = await tlOf(page);
  expect(Object.keys(tl.stems.level)).toEqual(["vocals", "drums", "bass"]);
  expect(tl.stems.pitchRange[1]).toBeGreaterThan(tl.stems.pitchRange[0]);      // the voice rises
  expect(tl.hits.source).toBe("stems");
  expect(tl.hits.kick.length).toBeGreaterThan(80);                              // the drum track: a kick on every beat
  expect(tl.hits.vocal.length).toBeGreaterThan(15);                             // a sung note every 2 s
  expect(tl.hits.bassnote.length).toBeGreaterThan(40);
  await until(async () => !!(await stack.api("GET", `/api/shows/${showId}`)).timeline.stems?.level?.vocals, { message: "kept with the show" });
  // produced on them: the voice leads, the drums and the bass have their props
  await page.getByRole("button", { name: "Auto-build", exact: true }).click();
  const d = page.getByRole("dialog", { name: "Produce the show" });
  await expect(d.locator("[data-uses]")).toContainText("Vocals, Drums, Bass");
  await d.getByRole("button", { name: "Build" }).click();
  await expect(page.locator(".toast", { hasText: /Built \d+ cues/ })).toBeVisible();
  tl = await tlOf(page);
  const layers = c => c.state.gs.fx === "stack" ? c.state.gs.layers : [c.state.gs];
  expect(tl.cues.some(c => layers(c).some(l => l.src === "vocals" || l.src === "vocal"))).toBe(true);
  expect(tl.cues.some(c => layers(c).some(l => l.src === "kick"))).toBe(true);
  expect(tl.cues.some(c => layers(c).some(l => ["bass", "bassline", "bassnote"].includes(l.src)))).toBe(true);
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.cues.length === tl.cues.length, { message: "saved (valid)" });
  // a cue: follow an instrument, color from the singing (a WLED look)
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  const tr = page.locator(`.tle-lane[data-lane="${ctls[2].id}"] .tle-track`), bb = await tr.boundingBox(), z = await page.evaluate(() => window.__timeline.z);
  await tr.dblclick({ position: { x: Math.round(4000 * z), y: bb.height / 2 } });
  const c0 = (await tlOf(page)).cues[0];
  await page.locator(`.tle-cue[data-cue="${c0.id}"]`).click();
  const g = insp(page).getByRole("group", { name: "Follow an instrument" });
  await expect(g.getByRole("button")).toHaveText(["Vocals", "Drums", "Bass"]);
  await g.getByRole("button", { name: "Vocals" }).click();
  await insp(page).getByLabel(/Color follows the singing/).check();
  expect((await tlOf(page)).cues.find(c => c.id === c0.id).react).toMatchObject({ to: "vocals", hue: 85 });
  await insp(page).getByRole("group", { name: "On the beat" }).getByRole("button", { name: "Flash" }).click();
  await expect(insp(page).getByLabel("On", { exact: true }).locator('option[value="vocal"]')).toBeEnabled();
  // the server's separator: not downloaded in tests (it's ~300 MB), but it says so
  const st = await stack.api("GET", "/api/stems");
  expect(st.model.sources).toEqual(["drums", "bass", "other", "vocals", "guitar", "piano"]);
});

test("instruments: separated on the Glowsmith server (Safari, plain http, no WebGPU)", async ({ page, stack }) => {
  await page.addInitScript(() => localStorage.setItem("glowsmith:stems-on", "server"));
  await open(page);
  await page.getByRole("button", { name: "Song & settings" }).click();
  const p = insp(page);
  await expect(p.locator("[data-inst-panel] [data-sep-where]")).toContainText("On your Glowsmith server");
  await p.getByRole("button", { name: /Separate (again|the instruments)/ }).click();
  await expect(p.locator(".tle-sep")).toContainText(/Sending the song|on your Glowsmith server|loading the model|Listening/);
  await expect(page.locator(".toast", { hasText: "Instruments: Vocals, Drums" })).toBeVisible({ timeout: 20000 });
  const tl = await tlOf(page);
  expect(Object.keys(tl.stems.level)).toEqual(["vocals", "drums"]);
  expect(tl.stems.pitchRange).toEqual([55, 62]);
  expect(tl.hits.source).toBe("stems");
  expect(tl.hits.kick.length).toBe(96);
  expect(tl.hits.bassnote).toBeUndefined();
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.stems?.level?.vocals === tl.stems.level.vocals, { message: "kept with the show" });
  // cancel: the server stops too
  await p.getByRole("button", { name: "Separate again" }).click();
  await p.getByRole("button", { name: "Cancel" }).click();
  await expect(p.getByRole("button", { name: "Separate again" })).toBeVisible();
  await page.evaluate(() => localStorage.removeItem("glowsmith:stems-on"));
});

test("the house preview: the dashboard's Layout view, lit by the preview (or how to make one)", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "House", exact: true }).click();
  await expect(page.locator(".tle-house")).toBeVisible();
  const card = page.locator(".tle-house .lv");
  await until(() => page.evaluate(() => !!document.querySelector(".tle-house .lv-canvas canvas") || /Create a layout/.test(document.querySelector(".tle-house")?.textContent || "")), { message: "the view or the invite" });
  if (await page.locator(".tle-house .lv-canvas canvas").count()) {
    await expect(card.locator(".lv-head")).toContainText("Your house");
    // the preview lights it: play a moment and the view draws frames
    const f0 = await page.evaluate(() => window.__timeline.house.view.stats.frames);
    await page.evaluate(() => document.activeElement?.blur());   // Space on the focused House button would press it
    await page.keyboard.press("Space");
    await until(() => page.evaluate(f => window.__timeline.house.view.stats.frames > f + 5, f0), { message: "frames drawn" });
    await page.keyboard.press("Space");
  } else await expect(page.locator(".tle-house")).toContainText("Create a layout");
  await page.getByRole("button", { name: "Strips", exact: true }).click();
  await expect(page.locator(".tle-stage")).toBeVisible();
});
