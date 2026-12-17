// Props in the timeline editor: the runs and sections of your layouts as lanes under their controller
// (taken by themselves when a show has none yet), folding them away, a cue on a prop's lane lighting only
// its LEDs in the preview, the inspector's Lane select, dragging a cue onto a prop's lane, and Update after
// the layout changed (cues on props that are gone are removed; undo brings them back).
import { test, expect, until } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });

const tlOf = page => page.evaluate(() => window.__timeline.tl);
const insp = page => page.getByRole("complementary", { name: "Inspector" });
const ROOF = "c_roof";
// the LEDs of the roof's strip in the preview that are lit
const litLeds = page => page.evaluate(id => {
  const cv = document.querySelector(`[data-strip="${id}"]`), d = cv.getContext("2d").getImageData(0, 0, cv.width, 1).data, out = [];
  for (let i = 0; i < cv.width; i++) if (d[i * 4] > 30 || d[i * 4 + 1] > 30 || d[i * 4 + 2] > 30) out.push(i);
  return out;
}, ROOF);
const span = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);
async function playheadAt(page, ms) {
  await page.evaluate(() => scrollTo(0, 0));
  const rb = await page.locator(".tle-ruler .tle-track").boundingBox(), z = await page.evaluate(() => window.__timeline.z);
  await page.mouse.click(rb.x + ms * z, rb.y + rb.height / 2);
  await until(() => page.evaluate(t => Math.abs(window.__timeline.playhead - t) < 120, ms), { message: "playhead" });
}

let showId = null, layoutId = null;
const LAYOUT = {
  name: "Props test", canvas: { w: 1600, h: 900 },
  runs: [
    { id: "r_left", name: "Left eave", controllerId: ROOF, start: 0, count: 100, points: [[100, 300], [700, 300]] },
    { id: "r_right", name: "Right eave", controllerId: ROOF, start: 100, count: 100, points: [[900, 300], [1500, 300]] }],
  sections: [{ id: "s_mid", name: "Left middle", controllerId: ROOF, ranges: [[40, 60]] }],
};
test.beforeAll(async ({ stack }) => {
  await stack.heal();
  await stack.api("POST", "/api/player/stop", {});
  for (const s of (await stack.api("GET", "/api/shows")).shows) await stack.api("DELETE", `/api/shows/${s.id}`);
  for (const l of (await stack.api("GET", "/api/layouts")).layouts) await stack.api("DELETE", `/api/layouts/${l.id}`);
  layoutId = (await stack.api("POST", "/api/layouts", LAYOUT)).id;
  const show = await stack.api("POST", "/api/shows", { name: "Props", kind: "timeline" });
  showId = show.id;
  const tl = (await stack.api("GET", `/api/shows/${showId}`)).timeline;
  await stack.api("PUT", `/api/shows/${showId}/timeline`, { ...tl, durationMs: 20000, bpm: 120, beatOffsetMs: 0, cues: [] });
});
test.afterAll(async ({ stack }) => { if (layoutId) await stack.api("DELETE", `/api/layouts/${layoutId}`).catch(() => {}); });
test.afterEach(async ({ page }) => {
  if (await page.evaluate(() => !!window.__timeline?.tl).catch(() => false)) await until(() => page.evaluate(() => !window.__timeline.dirty), { message: "saved" });
});

async function open(page) {
  await page.goto(`/timeline.html?s=${showId}`);
  await until(() => page.evaluate(() => !!window.__timeline?.tl && [...window.__timeline.lanes.values()].every(l => l.renderer)), { message: "engines ready", timeout: 30000 });
}

test("prop lanes from the layouts; fold them; a cue on a prop lights only its LEDs; the Lane select; drag onto a prop", async ({ page, stack }) => {
  await open(page);
  // the show had no props: taken from the layouts, under the roof's lane, a section under its run
  const props = page.locator(`.tle-lane.is-prop[data-of="${ROOF}"]`);
  await expect(props).toHaveCount(3);
  await expect(props.locator(".tle-head .truncate")).toHaveText(["Left eave", "Left middle", "Right eave"]);
  await expect(props.nth(1)).toHaveClass(/is-sub/);
  const tl = await tlOf(page);
  const [left, mid, right] = tl.props;
  expect([left.ranges, mid.ranges, right.ranges, mid.parent]).toEqual([[[0, 100]], [[40, 60]], [[100, 200]], left.id]);
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.props?.length === 3, { message: "props saved" });
  await expect(insp(page).locator("[data-props-n]")).toHaveText("3");

  // fold them away (remembered), and back
  const disc = page.locator(`[data-props="${ROOF}"]`);
  await disc.click();
  await expect(props.first()).toBeHidden();
  await expect(disc).toHaveAttribute("aria-expanded", "false");
  await page.reload();
  await until(() => page.evaluate(() => !!window.__timeline?.tl), { message: "loaded" });
  await expect(page.locator(`.tle-lane.is-prop[data-of="${ROOF}"]`).first()).toBeHidden();
  await page.locator(`[data-props="${ROOF}"]`).click();
  await expect(page.locator(`.tle-lane.is-prop[data-of="${ROOF}"]`).first()).toBeVisible();
  await until(() => page.evaluate(() => [...window.__timeline.lanes.values()].every(l => l.renderer)), { message: "engines ready" });

  // double-click the section's lane: a cue there; the preview lights just its LEDs
  const z = await page.evaluate(() => window.__timeline.z);
  const midTrack = page.locator(`.tle-lane[data-lane="${mid.id}"] .tle-track`);
  const mb = await midTrack.boundingBox();
  await midTrack.dblclick({ position: { x: Math.round(1000 * z), y: mb.height / 2 } });
  await until(async () => (await tlOf(page)).cues.some(c => c.controllerId === mid.id), { message: "a cue on the section" });
  const cue = (await tlOf(page)).cues[0];
  await playheadAt(page, cue.at + 300);
  await until(async () => JSON.stringify(await litLeds(page)) === JSON.stringify(span(40, 60)), { message: "only the section's LEDs lit" });

  // the inspector's Lane select lists the props: move it to the right-hand run
  const lane = insp(page).getByLabel("Lane");
  await expect(lane.locator("option")).toContainText(["Left eave", "Left middle", "Right eave"]);
  await lane.selectOption(right.id);
  await until(async () => (await tlOf(page)).cues[0].controllerId === right.id, { message: "moved to the right-hand run" });
  await expect(page.locator(`.tle-lane[data-lane="${right.id}"] .tle-cue`)).toHaveCount(1);
  await until(async () => JSON.stringify(await litLeds(page)) === JSON.stringify(span(100, 200)), { message: "the right-hand run lit" });

  // drag it up onto the left-hand run's lane
  const el = page.locator(`.tle-cue[data-cue="${cue.id}"]`), box = await el.boundingBox();
  const target = await page.locator(`.tle-lane[data-lane="${left.id}"] .tle-track`).boundingBox();
  await page.mouse.move(box.x + 10, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 10, target.y + target.height / 2, { steps: 8 });
  await page.mouse.up();
  await until(async () => (await tlOf(page)).cues[0].controllerId === left.id, { message: "dragged onto the left-hand run" });
  await until(async () => JSON.stringify(await litLeds(page)) === JSON.stringify(span(0, 100)), { message: "the left-hand run lit" });
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.cues[0]?.controllerId === left.id, { message: "saved" });
});

test("update the props after the layout changed: cues on props that are gone are removed, undo brings them back", async ({ page, stack }) => {
  // the left-hand run is taken out of the layout, the right-hand one renamed
  const l = await stack.api("GET", `/api/layouts/${layoutId}`);
  await stack.api("PUT", `/api/layouts/${layoutId}`, { ...l, runs: [{ ...l.runs[1], name: "Right side" }], sections: [] });
  await open(page);
  const props = page.locator(`.tle-lane.is-prop[data-of="${ROOF}"]`);
  await expect(props).toHaveCount(3, { timeout: 5000 });   // the show keeps its copy until you update it
  await expect(page.locator(".tle-cue")).toHaveCount(1);
  await insp(page).getByRole("button", { name: "Update" }).click();
  await expect(page.locator(".toast", { hasText: "Props updated: 1 · 1 cue removed with its prop" })).toBeVisible();
  await expect(props.locator(".tle-head .truncate")).toHaveText(["Right side"]);
  await expect(page.locator(".tle-cue")).toHaveCount(0);
  await expect(insp(page).locator("[data-props-n]")).toHaveText("1");
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.props?.length === 1, { message: "saved" });
  // undo: the props and the cue come back
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(props).toHaveCount(3);
  await expect(page.locator(".tle-cue")).toHaveCount(1);
});
