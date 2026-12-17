// Glowsmith's own effects (music-fx.js) in the timeline editor: picked in the effect dialog (Music
// effects, with pictures drawn from a made-up song), set up in the cue inspector (what it plays, its
// style, across what, its sliders and colors, color sets), layered, saved (the server checks them),
// drawn by the preview from the song's notes, and swapped back for one of WLED's.
import { test, expect, until } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });

const tlOf = page => page.evaluate(() => window.__timeline.tl);
const insp = page => page.getByRole("complementary", { name: "Inspector" });
const cueOf = async (page, id) => (await tlOf(page)).cues.find(c => c.id === id);
const saved = (stack, id, fn, message) => until(async () => fn((await stack.api("GET", `/api/shows/${showId}`)).timeline.cues.find(c => c.id === id)), { message });
const setRange = (loc, v) => loc.evaluate((el, v) => { el.value = String(v); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); }, v);
const lit = (page, sel) => page.evaluate(s => { const cv = document.querySelector(s); return !!cv && cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data.some((v, i) => i % 4 !== 3 && v > 30); }, sel);
async function playheadAt(page, ms) {
  await page.evaluate(() => scrollTo(0, 0));
  const rb = await page.locator(".tle-ruler .tle-track").boundingBox(), z = await page.evaluate(() => window.__timeline.z);
  await page.mouse.click(rb.x + ms * z, rb.y + rb.height / 2);
  await until(() => page.evaluate(t => Math.abs(window.__timeline.playhead - t) < 120, ms), { message: "playhead" });
}

let showId = null, ctls = [];
const A = "q_gsa", B = "q_gsb";
const RED = [[255, 0, 0], [0, 0, 0], [0, 0, 0]];
test.beforeAll(async ({ stack }) => {
  await stack.heal();
  await stack.api("POST", "/api/player/stop", {});
  for (const s of (await stack.api("GET", "/api/shows")).shows) await stack.api("DELETE", `/api/shows/${s.id}`);
  ctls = (await stack.api("GET", "/api/controllers")).controllers;
  await until(async () => { const st = await stack.api("GET", "/api/status"); return ctls.every(c => st[c.id]?.info?.leds?.count); }, { message: "LED counts" });
  const show = await stack.api("POST", "/api/shows", { name: "Music effects", kind: "timeline" });
  showId = show.id;
  // the song's beats, drums, a sung line (a long note at 4-6 s, nothing after 10 s) and its chords; two WLED cues
  const tl = (await stack.api("GET", `/api/shows/${showId}`)).timeline;
  const beats = Array.from({ length: 40 }, (_, i) => i * 500);
  const cue = (id, controllerId) => ({ id, controllerId, at: 0, dur: 12000, state: { seg: [{ fx: 0, col: RED }] }, bri: 255, beat: null, fadeIn: 0, fadeOut: 0 });
  await stack.api("PUT", `/api/shows/${showId}/timeline`, {
    ...tl, durationMs: 20000, bpm: 120, beatOffsetMs: 0, downbeat: 0,
    hits: { kick: beats, snare: beats.filter((_, i) => i % 2), hat: beats.map(t => t + 250), accent: [] },
    notes: { vocals: [[0, 60, 400], [1000, 64, 400], [2000, 67, 900], [4000, 72, 2000], [7000, 62, 800], [9000, 65, 500]] },
    chords: [[0, 0, 0], [4000, 9, 1], [8000, 5, 0]],
    cues: [cue(A, ctls[0].id), cue(B, ctls[1].id)],
  });
});
test.afterEach(async ({ page }) => {
  if (await page.evaluate(() => !!window.__timeline?.tl).catch(() => false)) await until(() => page.evaluate(() => !window.__timeline.dirty), { message: "saved" });
});

async function open(page) {
  await page.goto(`/timeline.html?s=${showId}`);
  await until(() => page.evaluate(() => !!window.__timeline?.tl && [...window.__timeline.lanes.values()].every(l => l.renderer)), { message: "engines ready", timeout: 30000 });
}
async function pick(page, cueId) {
  await page.locator(`.tle-cue[data-cue="${cueId}"]`).click();
  await expect(insp(page).locator(".px-label")).toHaveText("Cue");
}

test("pick a music effect: its pictures, the cue's colors, saved; plays, style, across, sliders, colors, color sets", async ({ page, stack }) => {
  await open(page);
  await pick(page, A);
  await insp(page).locator("[data-fxbtn]").click();
  const fd = page.getByRole("dialog", { name: /^Effect for/ });
  await fd.getByRole("button", { name: /^Music effects/ }).click();
  const list = fd.getByRole("listbox", { name: "Effect" });
  for (const n of ["Notes", "Hits", "Level", "Sweep", "Wave", "Glow", "Chord colors", "Sparkle"]) await expect(list.getByRole("option", { name: n, exact: true })).toBeVisible();
  await expect(list.getByRole("option", { name: "Layers" })).toHaveCount(0);
  // the pictures play a made-up song, in the cue's colors (red)
  await until(() => page.evaluate(() => [...document.querySelectorAll("canvas[data-gspic]")].every(cv => cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data.some((v, i) => i % 4 !== 3 && v > 40))), { message: "music pictures drawn" });
  const red = await page.evaluate(() => { const d = document.querySelector('canvas[data-gspic="glow"]').getContext("2d").getImageData(0, 0, 30, 22).data; let r = 0, g = 0; for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1] + d[i + 2]; } return r > 0 && g === 0; });
  expect(red, "Glow's picture in the cue's red").toBe(true);
  // searching finds them too
  await fd.getByLabel("Search effects").fill("chord");
  await expect(list.getByRole("option", { name: "Chord colors" })).toBeVisible();
  await fd.getByLabel("Search effects").fill("");
  await list.getByRole("option", { name: "Notes", exact: true }).click();
  let cue = await cueOf(page, A);
  expect(cue.state).toEqual({ gs: { fx: "notes", src: "vocals", col: [[255, 0, 0]] } });
  await expect(list.getByRole("option", { name: "Notes", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(list.getByRole("option", { name: "Solid", exact: true })).toHaveCount(0);   // only the music effects in this group
  await fd.getByRole("button", { name: "Done" }).click();
  await saved(stack, A, c => c?.state.gs?.fx === "notes", "the server took the music look");
  // its name on the timeline and in the inspector, its colors on the cue
  await expect(page.locator(`.tle-cue[data-cue="${A}"] .tle-cue-name`)).toHaveText("Notes · Vocals");
  await expect(page.locator(`.tle-cue[data-cue="${A}"] .tle-cue-sw`)).toHaveAttribute("style", /background:\s*(#ff0000|rgb\(255, 0, 0\))/);
  const p = insp(page);
  await expect(p.locator("#ti-fx-n")).toHaveText("Notes");
  // what it plays: the song has sung notes; the other instruments need separating
  const plays = p.getByLabel("Plays");
  await expect(plays.locator('option[value="vocals"]')).toBeEnabled();
  await expect(plays.locator('option[value="piano"]')).toBeDisabled();
  await expect(plays.locator('optgroup[label="Needs the instruments separated"] option[value="piano"]')).toHaveCount(1);
  await expect(p.getByRole("button", { name: "Add a layer" })).toBeEnabled();
  // Hits: the hi-hats, as a ripple across the house, a longer decay
  await p.locator("[data-fxbtn]").click();
  await page.getByRole("dialog", { name: /^Effect for/ }).getByRole("option", { name: "Hits", exact: true }).click();
  await page.getByRole("dialog", { name: /^Effect for/ }).getByRole("button", { name: "Done" }).click();
  expect((await cueOf(page, A)).state.gs).toMatchObject({ fx: "hits", src: "kick", style: "fill", col: [[255, 0, 0]] });
  await p.getByLabel("Plays").selectOption("hat");
  await p.getByRole("group", { name: "Style" }).getByRole("button", { name: "Ripple" }).click();
  await p.getByLabel("Across").selectOption({ label: "Out from the middle" });
  await setRange(p.getByLabel("Decay (ms)"), 600);
  cue = await cueOf(page, A);
  expect(cue.state.gs).toMatchObject({ fx: "hits", src: "hat", style: "ripple", axis: "radial", decay: 600 });
  await expect(p.getByRole("group", { name: "Style" }).getByRole("button", { name: "Ripple" })).toHaveAttribute("aria-pressed", "true");
  // colors: change one, add two, remove one
  await p.getByLabel("Color 1", { exact: true }).fill("#00ff00");
  await p.getByRole("button", { name: "Add a color", exact: true }).click();
  await p.getByRole("button", { name: "Add a color", exact: true }).click();
  expect((await cueOf(page, A)).state.gs.col).toEqual([[0, 255, 0], [255, 255, 255], [255, 40, 140]]);
  await p.getByRole("button", { name: "Remove color 2", exact: true }).click();
  expect((await cueOf(page, A)).state.gs.col).toEqual([[0, 255, 0], [255, 40, 140]]);
  // a color set fills its colors (no palette), and the cue keeps the set
  await p.getByRole("button", { name: "Color sets" }).click();
  const cd = page.getByRole("dialog", { name: /^Colors for/ });
  await expect(cd.getByRole("button", { name: /WLED palettes/ })).toHaveCount(0);
  await cd.getByRole("button", { name: /^Everyday/ }).click();
  await cd.getByRole("option", { name: "Ocean", exact: true }).click();
  await cd.getByRole("button", { name: "Done" }).click();
  cue = await cueOf(page, A);
  expect(cue.cset).toEqual({ name: "Ocean", colors: ["#0030ff", "#00a0ff", "#00ffd0", "#0000a0"] });
  expect(cue.state.gs.col).toEqual([[0, 0x30, 0xff], [0, 0xa0, 0xff], [0, 0xff, 0xd0], [0, 0, 0xa0]]);
  await expect(p.locator(".field-label", { hasText: "Colors" }).first()).toContainText("Ocean");
  await saved(stack, A, c => c?.cset?.name === "Ocean" && c.state.gs.col.length === 4 && c.state.gs.decay === 600, "saved");
  // undo takes the set back
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("ControlOrMeta+z");
  expect((await cueOf(page, A)).state.gs.col).toEqual([[0, 255, 0], [255, 40, 140]]);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  expect((await cueOf(page, A)).cset?.name).toBe("Ocean");
});

test("layers: add (a look becomes layers), change one's effect, reorder, remove; a saved look; back to WLED's", async ({ page, stack }) => {
  await open(page);
  await pick(page, A);
  const p = insp(page);
  // a second effect over this one
  await p.getByRole("button", { name: "Add a layer" }).click();
  const ld = page.getByRole("dialog", { name: "Effect for a new layer" });
  await expect(ld.getByRole("group", { name: "Groups" })).toHaveText(/^Music effects/);   // only music effects can be layers
  await ld.getByRole("option", { name: "Chord colors" }).click();
  let g = (await cueOf(page, A)).state.gs;
  expect(g.fx).toBe("stack");
  expect(g.layers.map(l => l.fx)).toEqual(["hits", "chord"]);
  expect(g.layers[1].col).toHaveLength(4);   // the cue's set (Ocean)
  // trying another in the same dialog changes the new layer (doesn't add more)
  await ld.getByRole("option", { name: "Notes", exact: true }).click();
  expect((await cueOf(page, A)).state.gs.layers.map(l => l.fx)).toEqual(["hits", "notes"]);
  await ld.getByRole("button", { name: "Done" }).click();
  await expect(p.getByRole("button", { name: /Layer 1: Hits · Hi-hats/ })).toHaveAttribute("aria-expanded", "false");
  await expect(p.getByRole("button", { name: /Layer 2: Notes · Vocals/ })).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(`.tle-cue[data-cue="${A}"] .tle-cue-name`)).toHaveText("Hits · Hi-hats + Notes · Vocals");
  // a layer's own settings
  await p.locator("#tg1-src").selectOption("vocals");
  await setRange(p.locator("#tg1-width"), 30);
  expect((await cueOf(page, A)).state.gs.layers[1].width).toBe(30);
  // a third, then reorder and remove
  await p.getByRole("button", { name: "Add a layer" }).click();
  await page.getByRole("dialog", { name: "Effect for a new layer" }).getByRole("option", { name: "Sweep" }).click();
  await page.getByRole("dialog", { name: "Effect for a new layer" }).getByRole("button", { name: "Done" }).click();
  expect((await cueOf(page, A)).state.gs.layers.map(l => l.fx)).toEqual(["hits", "notes", "sweep"]);
  await p.getByRole("button", { name: "Move Layer 3 up" }).click();
  expect((await cueOf(page, A)).state.gs.layers.map(l => l.fx)).toEqual(["hits", "sweep", "notes"]);
  await saved(stack, A, c => c?.state.gs?.layers?.length === 3, "layers saved");
  await p.getByRole("button", { name: "Remove Layer 1" }).click();
  expect((await cueOf(page, A)).state.gs.layers.map(l => l.fx)).toEqual(["sweep", "notes"]);
  // its card stays open as it moves; fold it and open it again; a layer's effect from its card
  const tog = p.getByRole("button", { name: /Layer 1: Sweep/ });
  await expect(tog).toHaveAttribute("aria-expanded", "true");
  await tog.click();
  await expect(p.locator('[data-lfx="0"]')).toBeHidden();
  await tog.click();
  await p.locator('[data-lfx="0"]').click();
  await page.getByRole("dialog", { name: "Effect for layer 1" }).getByRole("option", { name: "Glow" }).click();
  await page.getByRole("dialog", { name: "Effect for layer 1" }).getByRole("button", { name: "Done" }).click();
  expect((await cueOf(page, A)).state.gs.layers.map(l => l.fx)).toEqual(["glow", "notes"]);
  // the last but one removed: just that effect again
  await p.getByRole("button", { name: "Remove Layer 1" }).click();
  g = (await cueOf(page, A)).state.gs;
  expect(g.fx).toBe("notes");
  expect(g.width).toBe(30);
  // a saved look keeps the music effect; its swatch shows its colors
  await p.locator("[data-fxbtn]").click();
  const fd = page.getByRole("dialog", { name: /^Effect for/ });
  await expect(fd.locator("[data-cur]")).toHaveText("Now: Notes (a music effect)");
  await fd.getByRole("button", { name: /Saved looks/ }).click();
  await fd.getByRole("button", { name: "Save this cue's look" }).click();
  const sd = page.getByRole("dialog", { name: "Save this look" });
  await sd.getByLabel("Name").fill("Sung notes");
  await sd.getByRole("button", { name: "Save" }).click();
  await expect(fd.getByRole("option", { name: "Sung notes" }).locator(".tle-pick-sw")).toHaveAttribute("style", /linear-gradient/);
  // back to one of WLED's: its colors from the music look
  await fd.getByRole("button", { name: /All effects/ }).click();
  await fd.getByLabel("Search effects").fill("solid");
  await fd.getByRole("option", { name: "Solid", exact: true }).click();
  let cue = await cueOf(page, A);
  expect(cue.state.gs).toBeUndefined();
  expect(cue.state.seg[0].fx).toBe(0);
  expect(cue.state.seg[0].col[0]).toEqual([0, 0x30, 0xff]);
  // and the saved look brings the music effect back
  await fd.getByLabel("Search effects").fill("");
  await fd.getByRole("button", { name: /Saved looks/ }).click();
  await fd.getByRole("option", { name: "Sung notes" }).click();
  cue = await cueOf(page, A);
  expect(cue.state.gs.fx).toBe("notes");
  await fd.getByRole("button", { name: "Done" }).click();
  await expect(insp(page).locator("#ti-fx-n")).toHaveText("Notes");
  await saved(stack, A, c => c?.state.gs?.fx === "notes" && !c.state.seg, "saved");
});

test("the preview draws the music look from the song's notes; several cues at once", async ({ page, stack }) => {
  await open(page);
  // cue A plays the sung notes: lit while one sounds (4-6 s), dark where none is (after 10 s)
  await pick(page, A);
  await insp(page).locator("[data-fxbtn]").click();
  const fd = page.getByRole("dialog", { name: /^Effect for/ });
  await fd.getByRole("button", { name: /^Music effects/ }).click();
  await fd.getByRole("option", { name: "Notes", exact: true }).click();
  await fd.getByRole("button", { name: "Done" }).click();
  await page.evaluate(() => document.querySelector(".tle-stage-mode [data-stage=strips]").click());
  const strip = `[data-strip="${ctls[0].id}"]`;
  await playheadAt(page, 5000);
  await until(() => lit(page, strip), { message: "lit by the note" });
  // still in the cue (0-12 s), after the last note: nothing sounds
  await playheadAt(page, 11500);
  await until(async () => !(await lit(page, strip)), { message: "dark between notes" });
  // two cues at once: both get the music effect, then both play the hi-hats
  await page.locator(`.tle-cue[data-cue="${A}"]`).click();
  await page.locator(`.tle-cue[data-cue="${B}"]`).click({ modifiers: ["Shift"] });
  await expect(insp(page).locator(".px-label")).toHaveText("2 cues");
  await insp(page).locator("[data-fxbtn]").click();
  const md = page.getByRole("dialog", { name: "Effect for 2 cues" });
  await md.getByRole("button", { name: /^Music effects/ }).click();
  await md.getByRole("option", { name: "Hits", exact: true }).click();
  await md.getByRole("button", { name: "Done" }).click();
  let [a, b] = [await cueOf(page, A), await cueOf(page, B)];
  expect(a.state.gs.fx).toBe("hits");
  expect(b.state.gs).toEqual({ fx: "hits", src: "kick", style: "fill", col: [[255, 0, 0]] });   // B's own red
  await insp(page).getByLabel("Plays").selectOption("hat");
  await setRange(insp(page).getByLabel("Amount"), 50);
  [a, b] = [await cueOf(page, A), await cueOf(page, B)];
  expect([a.state.gs.src, b.state.gs.src, a.state.gs.amount, b.state.gs.amount]).toEqual(["hat", "hat", 50, 50]);
  await insp(page).getByRole("button", { name: "Add a layer" }).click();
  await page.getByRole("dialog", { name: "A new layer for 2 cues" }).getByRole("option", { name: "Glow" }).click();
  await page.getByRole("dialog", { name: "A new layer for 2 cues" }).getByRole("button", { name: "Done" }).click();
  [a, b] = [await cueOf(page, A), await cueOf(page, B)];
  expect([a.state.gs.layers.map(l => l.fx), b.state.gs.layers.map(l => l.fx)]).toEqual([["hits", "glow"], ["hits", "glow"]]);
  await saved(stack, B, c => c?.state.gs?.layers?.[1]?.fx === "glow", "saved");
});
