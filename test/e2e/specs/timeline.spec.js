// Timeline shows (made in the app): make one on the Shows page, upload a song
// with a beat, find its beats in the editor, add and edit cues (the preview
// is WLED's engine), undo, play it on the lights and change it while it plays;
// schedules that play shows; show power through Home Assistant; the listen
// page; phone layout.
import { test, expect, until, sleep } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });

// 20 s at 120 BPM, first beat at 0.25 s: a kick on each beat, a hat between (22.05 kHz, 16-bit WAV)
function beatSong(sec = 20) {
  const SR = 22050, n = SR * sec, pcm = new Int16Array(n);
  let r = 3;
  const rnd = () => ((r = (r * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
  for (let t = 0.25; t < sec; t += 0.5) {
    const s = Math.round(t * SR);
    for (let i = 0; i < SR * 0.15 && s + i < n; i++) pcm[s + i] += Math.sin(2 * Math.PI * 55 * i / SR) * Math.exp(-i / (SR * 0.05)) * 20000;
    const hh = Math.round((t + 0.25) * SR);
    for (let i = 0; i < SR * 0.03 && hh + i < n; i++) pcm[hh + i] += rnd() * 6000 * Math.exp(-i / (SR * 0.01));
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n * 2, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(n * 2, 40);
  return Buffer.concat([h, Buffer.from(pcm.buffer)]);
}
const realtime = async (stack, key) => (await stack.emu(key)).realtime;
const px = (rt, i = 0) => (rt ? [...Buffer.from(rt.rgb, "base64").subarray(i * 3, i * 3 + 3)] : null);
const row = (page, name) => page.locator(".pl-row", { has: page.locator(".pl-name", { hasText: name }) });
const near = (a, b, d = 12) => a && b && a.every((v, i) => Math.abs(v - b[i]) <= d);
// the beat nearest to t on the show's grid (what snapping does)
const beatNear = (tl, t) => { const step = 60000 / tl.bpm, off = tl.beatOffsetMs; return Math.max(0, Math.round(off + Math.round((t - off) / step) * step)); };

let showId = null;
test.beforeAll(async ({ stack }) => {
  await stack.heal();
  await stack.api("POST", "/api/player/stop", {});
  for (const s of (await stack.api("GET", "/api/shows")).shows) await stack.api("DELETE", `/api/shows/${s.id}`);
  await stack.api("PUT", "/api/settings", { shows: { sound: "browser", power: [], station: null, latencyMs: 0 } });
  const controllers = (await stack.api("GET", "/api/controllers")).controllers;
  await until(async () => { const st = await stack.api("GET", "/api/status"); return controllers.every(c => st[c.id]?.info?.leds?.count); }, { message: "LED counts" });
});
test.afterAll(async ({ stack }) => {
  await stack.api("POST", "/api/player/stop", {}).catch(() => {});
  await stack.api("PUT", "/api/settings", { shows: { sound: "browser", power: [], station: null } }).catch(() => {});
  for (const s of (await stack.api("GET", "/api/schedules")).schedules) if (s.action?.type?.startsWith("show")) await stack.api("DELETE", `/api/schedules/${s.id}`).catch(() => {});
});

test("new show: the editor opens; name it, add its song and see its controllers there; waveform and beats", async ({ page, stack }) => {
  await page.goto("/shows.html");
  await expect(page.locator("#list")).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "New show" }).first().click();
  await expect(page).toHaveURL(/timeline\.html\?s=/);
  await expect(page.locator(".tle-lane:not(.is-group):not(.is-prop)")).toHaveCount(3);
  showId = new URL(page.url()).searchParams.get("s");
  // the show's settings are in the editor (nothing selected: the Show panel)
  const p = page.getByRole("complementary", { name: "Inspector" });
  await p.getByLabel("Name").fill("Winter Beat");
  await p.getByLabel("Name").press("Enter");
  await expect(page.locator(".tle-title")).toContainText("Winter Beat");
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).name === "Winter Beat", { message: "renamed" });
  // controllers & LEDs: each one a lane (no start channels on a timeline)
  await expect(p.getByRole("table", { name: "Controllers" }).getByRole("columnheader", { name: "Start channel" })).toBeHidden();
  await expect(p.locator(".show-out-row:not(.show-out-th)")).toHaveCount(3);
  await p.locator("input[data-song-file]").setInputFiles({ name: "winter-beat.wav", mimeType: "audio/wav", buffer: beatSong() });
  await expect(p.locator("[data-song-name]")).toHaveText("winter-beat.wav");
  await expect(page.locator(".toast", { hasText: "Song uploaded" })).toBeVisible();
  // the Shows page shows it, not ready (no cues)
  const shows = await stack.api("GET", "/api/shows");
  expect(shows.shows.find(s => s.id === showId).audio.name).toBe("winter-beat.wav");
  // the song is read: its length becomes the show's
  await until(() => page.evaluate(() => !!window.__timeline?.song?.peaks), { message: "waveform" });
  await until(() => page.evaluate(() => window.__timeline.tl.durationMs === 20000), { message: "length from the song" });
  await page.getByRole("button", { name: "Find the beats" }).click();
  await expect(page.locator(".toast", { hasText: "120 BPM" })).toBeVisible();
  const tl = await page.evaluate(() => window.__timeline.tl);
  expect(tl.bpm).toBeGreaterThan(119.5); expect(tl.bpm).toBeLessThan(120.5);
  expect(Math.abs(tl.beatOffsetMs - 250)).toBeLessThan(40);
  await expect(page.getByLabel("BPM")).toHaveValue(String(tl.bpm));
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.bpm === tl.bpm, { message: "saved" });
});

test("cues: add, pick an effect and colors, snap to beats, undo; the preview is the engine's", async ({ page, stack }) => {
  await page.goto(`/timeline.html?s=${showId}`);
  await expect(page.locator(".tle-lane:not(.is-group):not(.is-prop)")).toHaveCount(3);
  await until(() => page.evaluate(() => [...window.__timeline.lanes.values()].every(l => l.renderer)), { message: "preview engines" });
  // N adds a cue at the playhead on the first lane
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("n");
  await expect(page.locator(".tle-cue")).toHaveCount(1);
  const tl0 = await page.evaluate(() => window.__timeline.tl);
  let cue = tl0.cues[0];
  expect(cue.controllerId).toBe("c_roof");
  expect(cue.at).toBe(beatNear(tl0, 0));   // snapped to the first beat
  expect(Math.abs(cue.dur - 2000)).toBeLessThanOrEqual(2);   // four beats
  // a solid color
  const insp = page.getByRole("complementary", { name: "Inspector" });
  await insp.locator("[data-fxbtn]").click();
  await page.getByRole("dialog", { name: /^Effect for/ }).getByRole("listbox", { name: "Effect" }).getByRole("option", { name: "Solid", exact: true }).click();
  await page.getByRole("dialog", { name: /^Effect for/ }).getByRole("button", { name: "Done" }).click();
  await insp.getByLabel("Color 1", { exact: true }).fill("#00ff40");
  await until(() => page.evaluate(() => JSON.stringify(window.__timeline.tl.cues[0].state.seg[0].col[0]) === "[0,255,64]"), { message: "color" });
  await insp.getByLabel("Length (s)").fill("10");
  await insp.getByLabel("Length (s)").press("Enter");
  // the preview strip at the playhead (inside the cue) shows it
  const z = await page.evaluate(() => window.__timeline.z);
  await page.evaluate(() => scrollTo(0, 0));   // the ruler, not under the sticky toolbar
  const rb = await page.locator(".tle-ruler .tle-track").boundingBox();
  await page.mouse.click(rb.x + 1500 * z, rb.y + rb.height / 2);
  await until(() => page.evaluate(() => Math.abs(window.__timeline.playhead - 1500) < 60), { message: "playhead" });
  const strip = await page.evaluate(() => { const c = document.querySelector('[data-strip="c_roof"]'); return [...c.getContext("2d").getImageData(10, 0, 1, 1).data].slice(0, 3); });
  expect(strip).toEqual([0, 255, 64]);
  // drag it by about a beat and a bit: it lands on a beat
  const box = await page.locator(".tle-cue").boundingBox();
  await page.mouse.move(box.x + 30, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 30 + 650 * z, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  const before = cue.at;
  cue = (await page.evaluate(() => window.__timeline.tl)).cues[0];
  expect(cue.at).toBe(beatNear(tl0, before + 650));
  expect(cue.at - before).toBeGreaterThan(400);
  // double-click an empty spot of the Porch lane: a second cue there, with the last look
  const porch = page.locator('.tle-lane[data-lane="c_prch"] .tle-track');
  const pb = await porch.boundingBox();
  await porch.dblclick({ position: { x: Math.round(12250 * z), y: pb.height / 2 } });
  await expect(page.locator(".tle-cue")).toHaveCount(2);
  const second = (await page.evaluate(() => window.__timeline.tl)).cues.find(c => c.controllerId === "c_prch");
  expect(second.at).toBe(beatNear(tl0, 12250));
  // pulse on the beat
  await insp.getByRole("group", { name: "On the beat" }).getByRole("button", { name: "Pulse" }).click();
  await expect(page.locator('.tle-cue[aria-selected="true"] .tle-cue-beat')).toBeVisible();
  // undo removes the pulse, then the cue; redo brings the cue back
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".tle-cue-beat")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".tle-cue")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(page.locator(".tle-cue")).toHaveCount(2);
  // saved by itself
  await until(async () => (await stack.api("GET", `/api/shows/${showId}`)).timeline.cues.length === 2, { message: "saved" });
  await expect(page.locator("[data-save-state]")).toHaveText("Saved");
  // a reload shows the same
  await page.reload();
  await expect(page.locator(".tle-cue")).toHaveCount(2);
});

test("on the lights: plays from the playhead; a change while it plays reaches the lights", async ({ page, stack }) => {
  await page.goto(`/timeline.html?s=${showId}`);
  await expect(page.locator(".tle-cue")).toHaveCount(2);
  // the playhead into the Roofline cue (0.75 s - 10.75 s)
  await page.evaluate(() => scrollTo(0, 0));   // the ruler, not under the sticky toolbar
  const rb = await page.locator(".tle-ruler .tle-track").boundingBox();
  const z = await page.evaluate(() => window.__timeline.z);
  await page.mouse.click(rb.x + 2000 * z, rb.y + rb.height / 2);
  await page.getByRole("button", { name: "On the lights" }).click();
  await expect(page.getByRole("button", { name: "Stop the lights" })).toBeVisible();
  const st = await stack.api("GET", "/api/player");
  expect(st.state).toBe("playing");
  expect(st.positionMs).toBeGreaterThanOrEqual(1900);
  const green = [0, 255, 64];
  await until(async () => near(px(await realtime(stack, "roof")), green), { message: "Roofline green" });
  // change the color while it plays
  await page.locator('.tle-cue[data-cue]').first().click();
  const insp = page.getByRole("complementary", { name: "Inspector" });
  await insp.getByLabel("Color 1", { exact: true }).fill("#ff0000");
  const red = [255, 0, 0];
  await until(async () => near(px(await realtime(stack, "roof")), red), { message: "Roofline red, live", timeout: 8000 });
  await expect(page.locator("[data-save-state]")).toHaveText("Saved · changes go to the lights");
  // the playhead follows the server
  const ph = await page.evaluate(() => window.__timeline.playhead);
  expect(ph).toBeGreaterThan(2000);
  await page.getByRole("button", { name: "Stop the lights" }).click();
  await expect(page.getByRole("button", { name: "On the lights" })).toBeVisible();
  await until(async () => !(await realtime(stack, "roof")), { message: "Roofline back to its effect" });
});

test("show power: a Home Assistant plug goes on with the show and off after", async ({ page, stack }) => {
  await page.goto("/shows.html");
  await expect(page.locator(".pl-row")).toHaveCount(1);
  await page.getByRole("button", { name: "Sound & power" }).click();
  const d = page.getByRole("dialog", { name: "Sound & power" });
  await d.getByRole("button", { name: "Patio plug" }).click();
  await d.getByLabel("Seconds after the last show").fill("1");
  await d.getByLabel("FM station").fill("88.1 FM");
  await d.getByRole("button", { name: "Save" }).click();
  await expect(d).toBeHidden();
  const cfg = (await stack.api("GET", "/api/settings")).shows;
  expect(cfg).toMatchObject({ power: ["d_plug"], powerOffSec: 1, station: "88.1 FM", sound: "browser" });
  await stack.api("POST", "/api/devices/d_plug/command", { on: false });
  await until(async () => (await stack.api("GET", "/api/devices/status")).d_plug?.on === false, { message: "plug off" });
  await page.getByRole("button", { name: "Play Winter Beat", exact: true }).click();
  await until(async () => (await stack.api("GET", "/api/devices/status")).d_plug?.on === true, { message: "plug on with the show" });
  await page.locator("#now").getByRole("button", { name: "Stop" }).click();
  await until(async () => (await stack.api("GET", "/api/devices/status")).d_plug?.on === false, { message: "plug off after", timeout: 10000 });
});

test("schedules: play shows on repeat until a time, run now, stop the show", async ({ page, stack }) => {
  await page.goto("/schedules.html");
  await page.getByRole("button", { name: "New schedule" }).first().click();
  const d = page.getByRole("dialog", { name: "New schedule" });
  await d.getByLabel("Name").fill("Show time");
  await d.getByRole("button", { name: "Time", exact: true }).click();
  await d.getByRole("button", { name: "Show", exact: true }).click();
  await expect(d.getByText("Lights", { exact: true })).toBeHidden();
  await d.getByRole("button", { name: "Winter Beat" }).click();
  await d.getByLabel("Start over after the last one").check();
  await d.getByLabel("Stop at", { exact: true }).check();
  await d.locator("[data-until]").fill("23:59");
  await expect(d.locator("[data-preview]")).toContainText("play “winter beat” on repeat until");
  await d.getByRole("button", { name: "Create schedule" }).click();
  await expect(d).toBeHidden();
  const item = page.locator(".sched-item", { hasText: "Show time" });
  await expect(item).toContainText("Play “Winter Beat” on repeat until");
  const sch = (await stack.api("GET", "/api/schedules")).schedules.find(s => s.name === "Show time");
  expect(sch.action).toEqual({ type: "show", shows: [showId], loop: true, until: "23:59" });
  expect(sch.controllers).toEqual([]);
  await item.getByRole("button", { name: "Run now" }).click();
  await until(async () => (await stack.api("GET", "/api/player")).state === "playing", { message: "the show plays" });
  const st = await stack.api("GET", "/api/player");
  expect(st.list).toMatchObject({ count: 1, loop: true, label: "Show time" });

  // the Shows page says so
  await page.goto("/shows.html");
  await expect(page.locator("#now [data-list]")).toContainText("1 of 1 · on repeat · until");

  // a schedule that stops it
  await page.goto("/schedules.html");
  await page.getByRole("button", { name: "New schedule" }).first().click();
  const d2 = page.getByRole("dialog", { name: "New schedule" });
  await d2.getByLabel("Name").fill("Lights out");
  await d2.getByRole("button", { name: "Time", exact: true }).click();
  await d2.getByRole("button", { name: "Show", exact: true }).click();
  await d2.getByRole("button", { name: "Stop the show" }).click();
  await d2.getByRole("button", { name: "Create schedule" }).click();
  await expect(d2).toBeHidden();
  await page.locator(".sched-item", { hasText: "Lights out" }).getByRole("button", { name: "Run now" }).click();
  await until(async () => (await stack.api("GET", "/api/player")).state === "idle", { message: "stopped" });
  expect((await stack.api("GET", "/api/player")).list).toBeNull();
});

test("listen page: the station, and the song follows the show on a phone", async ({ newPage, stack }) => {
  const p = await newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await p.goto("/listen.html");
  await expect(p.getByText("Tune your radio to 88.1 FM, or listen here.")).toBeVisible();
  // nothing playing: when the next show starts (a schedule above plays one), or that none is scheduled
  const up = (await stack.api("GET", "/api/listen")).upcoming;
  if (up) {
    await expect(p.locator("[data-name]")).toHaveText(/^The next show starts (in \d+ minutes?|today at|tonight at|tomorrow at)/);
    await expect(p.locator("[data-sub]")).toContainText(up.name);
  } else await expect(p.locator("[data-name]")).toHaveText("No show is scheduled right now");
  await stack.api("POST", `/api/shows/${showId}/play`, { startMs: 1000 });
  await expect(p.getByText("Winter Beat")).toBeVisible();
  await p.getByRole("button", { name: "Listen here" }).click();
  await until(() => p.evaluate(() => !window.__listen.song.audio.paused), { message: "playing" });
  await sleep(3000);
  const off = await p.evaluate(() => window.__listen.song.audio.currentTime * 1000 - window.__listen.position());
  expect(Math.abs(off)).toBeLessThan(150);
  // only the song that is playing can be fetched
  const other = (await stack.api("POST", "/api/shows", { name: "Other", kind: "timeline" }));
  expect((await p.request.get(`/api/listen/audio/${other.id}`)).status()).toBe(404);
  await stack.api("DELETE", `/api/shows/${other.id}`);
  await stack.api("POST", "/api/player/stop", {});
  await until(() => p.evaluate(() => window.__listen.song.audio.paused), { message: "song paused" });
  const wide = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide).toBeLessThanOrEqual(0);
});

test("phone: the editor fits 360 px, the inspector under the lanes", async ({ newPage }) => {
  const p = await newPage({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
  await p.goto(`/timeline.html?s=${showId}`);
  await expect(p.locator(".tle-cue")).toHaveCount(2);
  const wide = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide).toBeLessThanOrEqual(0);
  const lanes = await p.locator(".tle-scroll").boundingBox(), insp = await p.locator(".tle-insp").boundingBox();
  expect(insp.y).toBeGreaterThan(lanes.y + lanes.height - 1);
  await p.locator(".tle-cue").first().tap();
  await expect(p.getByRole("complementary", { name: "Inspector" }).getByText("Cue", { exact: true })).toBeVisible();
});
