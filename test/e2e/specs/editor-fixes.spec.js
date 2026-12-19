// The timeline editor's fixes: undo and other windows' changes, "Try another", the cue limit,
// the song's version, separating the instruments (who may cancel it, cancelling the upload,
// no graphics chip), info tips on a phone, undo steps per gesture, keyboard focus, a show
// deleted while it plays, and the editor not fetching its own saves again.
import { test, expect, until, sleep } from "../lib/fixtures.js";

test.describe.configure({ mode: "serial" });

// a WAV: `sec` seconds at 120 BPM, a kick on every beat, at `hz` (two songs that differ)
function song(sec = 20, hz = 330) {
  const SR = 22050, n = SR * sec, pcm = new Int16Array(n);
  for (let t = 0; t < sec; t += 0.5) {
    const s = Math.round(t * SR);
    for (let i = 0; i < SR * 0.2 && s + i < n; i++) pcm[s + i] += Math.sin(2 * Math.PI * 55 * i / SR) * Math.exp(-i / (SR * 0.06)) * 20000;
    for (let i = 0; i < SR * 0.5 && s + i < n; i++) pcm[s + i] += Math.sin(2 * Math.PI * hz * (s + i) / SR) * 3000 * (t % 8 < 4 ? 0.3 : 1);
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + n * 2, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(n * 2, 40);
  return Buffer.concat([h, Buffer.from(pcm.buffer)]);
}
const cue = (id, controllerId, at, dur = 1000) => ({ id, controllerId, at, dur, state: { seg: [{ id: 0, fx: 0, sx: 128, ix: 128, pal: 0, col: [[255, 0, 0], [0, 0, 0], [0, 0, 0]], rev: false, mi: false }] }, bri: 255, beat: null, fadeIn: 0, fadeOut: 0 });
const T = page => page.evaluate(() => window.__timeline.tl);

let ctls = [];
async function makeShow(stack, name, { cues = [], audio = null, durationMs = 20000 } = {}) {
  const s = await stack.api("POST", "/api/shows", { name, kind: "timeline", outputs: ctls.slice(0, 2).map((c, i) => ({ controllerId: c.id, leds: 60, channel: 1 + i * 200 })) });
  const tl = (await stack.api("GET", `/api/shows/${s.id}`)).timeline;
  await stack.api("PUT", `/api/shows/${s.id}/timeline`, { ...tl, durationMs, cues });
  if (audio) {
    const r = await fetch(`${stack.url}/api/shows/${s.id}/audio`, { method: "PUT", body: audio, headers: { "content-type": "audio/wav", "x-filename": "song.wav" } });
    expect(r.status).toBe(200);
  }
  return s.id;
}
async function open(page, id, { song: withSong = false } = {}) {
  await page.goto(`/timeline.html?s=${id}`);
  await until(() => page.evaluate(w => !!window.__timeline?.tl && (!w || !!window.__timeline.song?.energy), withSong), { message: "editor open", timeout: 30000 });
}
const saved = page => until(() => page.evaluate(() => !window.__timeline.dirty), { message: "saved" });
// the stems server, mocked: jobs that run until cancelled (POST answered after `delay` ms)
async function mockStems(page, { delay = 0 } = {}) {
  const calls = [];
  await page.route("**/api/stems/jobs**", async r => {
    const m = r.request().method(); calls.push(m);
    if (m === "POST") { await sleep(delay); return r.fulfill({ json: { id: "j1" } }).catch(() => {}); }
    if (m === "DELETE") return r.fulfill({ json: {} });
    return r.fulfill({ json: { state: "separating", done: 1, total: 10 } });
  });
  return calls;
}

test.beforeAll(async ({ stack }) => {
  await stack.heal();
  await stack.api("POST", "/api/player/stop", {});
  for (const s of (await stack.api("GET", "/api/shows")).shows) await stack.api("DELETE", `/api/shows/${s.id}`);
  ctls = (await stack.api("GET", "/api/controllers")).controllers;
});
test.afterAll(async ({ stack }) => { await stack.api("POST", "/api/player/stop", {}).catch(() => {}); });

test("a change from another window: undo here doesn't bring the old timeline back over it", async ({ page, newPage, stack }) => {
  const id = await makeShow(stack, "Two windows");
  const other = await newPage();
  await open(page, id); await open(other, id);
  await other.keyboard.press("n"); await saved(other);                 // theirs: a cue at 0
  await until(async () => (await T(page)).cues.length === 1, { message: "the other window's cue here" });
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-undo]")).toBeDisabled();
  // undo in the window that made it, after this one made another
  await page.keyboard.press("End"); for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Escape"); await page.keyboard.press("n"); await saved(page);
  await until(async () => (await T(other)).cues.length === 2, { message: "this window's cue there" });
  await expect(other.locator("[data-undo]")).toBeDisabled();             // their history went with the timeline they had
  await other.keyboard.press("Escape"); await other.keyboard.press("Control+z"); await sleep(1500);
  expect((await stack.api("GET", `/api/shows/${id}`)).timeline.cues).toHaveLength(2);
});

test("Try another: takes the build back only while it's the last change; none offered when nothing was built", async ({ page, stack }) => {
  const id = await makeShow(stack, "Builds", { audio: song(20), durationMs: 20000 });
  await page.addInitScript(() => localStorage.setItem("glowsmith:stems-on", "server"));
  // no separating in this test: the server's job fails at once (Produce goes on from the mix)
  await page.route("**/api/stems/jobs**", r => r.fulfill({ json: r.request().method() === "POST" ? { id: "j1" } : { state: "error", error: "not in this test" } }));
  await open(page, id, { song: true });
  const produce = async mode => {
    await page.click("[data-auto]");
    const d = page.getByRole("dialog", { name: "Produce the show" });
    await d.locator(`[data-mode] [data-v=${mode}]`).click();
    await d.locator("[data-ok]").click();
    await expect(d).toBeHidden({ timeout: 30000 });
  };
  await produce("replace");
  const built = (await T(page)).cues.map(c => c.id);
  expect(built.length).toBeGreaterThan(0);
  // Try another straight away: the first build is taken back
  await page.getByRole("button", { name: "Try another" }).first().click();
  await until(async () => { const ids = (await T(page)).cues.map(c => c.id); return ids.length && !ids.some(x => built.includes(x)); }, { message: "the first build replaced" });
  // an edit of yours after the build: Try another doesn't undo it; it builds anew, a step of its own (undo: your edit is back)
  await page.keyboard.press("Escape");
  await page.keyboard.press("n");
  const mine = (await page.evaluate(() => window.__timeline.sel))[0], depth = await page.evaluate(() => window.__timeline.undoDepth);
  await page.getByRole("button", { name: "Try another" }).first().click();
  await until(() => page.evaluate(d => window.__timeline.undoDepth === d + 1, depth), { message: "built again, as a new step" });
  await page.keyboard.press("Escape"); await page.keyboard.press("Control+z");
  expect((await T(page)).cues.some(c => c.id === mine)).toBe(true);
  // Keep mine where everything is lit (a cue on every controller, the whole song): nothing built, no Try another
  await page.keyboard.press("Control+a"); await page.keyboard.press("Backspace");
  await page.click('.tle-lane[data-lane="all"] .tle-track', { position: { x: 5, y: 10 } });
  await page.keyboard.press("Home"); await page.keyboard.press("n");
  await page.fill("#ti-at", "0"); await page.press("#ti-at", "Tab");
  await page.fill("#ti-dur", "20"); await page.press("#ti-dur", "Tab");
  await page.keyboard.press("Escape");
  await page.locator(".toast").evaluateAll(ts => ts.forEach(t => t.remove()));
  await produce("fill");
  await expect(page.locator(".toast").filter({ hasText: "Nothing to add" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try another" })).toHaveCount(0);
  await saved(page);
});

test("the cue limit: copies that would go past it are refused, and the show still saves", async ({ page, stack }) => {
  const lane = ctls[0].id;
  const cues = Array.from({ length: 1995 }, (_, i) => cue(`q_l${i}`, lane, i * 10, 50));
  const id = await makeShow(stack, "Full", { cues, durationMs: 60000 });
  await open(page, id);
  await page.locator(`.tle-cue[data-cue="q_l0"]`).focus(); await page.keyboard.press("Enter");
  await page.keyboard.press("r");
  await page.fill("#rp-n", "10"); await page.click("dialog [data-ok]");
  await expect(page.locator(".toast").filter({ hasText: "at most 2000 cues" })).toBeVisible();
  expect((await T(page)).cues).toHaveLength(1995);
  await page.keyboard.press("Control+d");                                   // one more fits
  await until(async () => (await T(page)).cues.length === 1996, { message: "duplicated" });
  await saved(page);
  await expect(page.locator("[data-save-state]")).toHaveText("Saved");
  expect((await stack.api("GET", `/api/shows/${id}`)).timeline.cues).toHaveLength(1996);
});

test("a new song: the preview and the lights' song follower use the new one", async ({ page, stack }) => {
  const id = await makeShow(stack, "Songs", { audio: song(12, 330), durationMs: 12000 });
  await open(page, id, { song: true });
  const v1 = (await stack.api("GET", `/api/shows/${id}`)).audio.uploadedAt;
  expect(await page.evaluate(() => window.__timeline.follower.o.url())).toContain(encodeURIComponent(v1));
  await page.click("[data-settings]");
  await page.setInputFiles("[data-song-file]", { name: "other.wav", mimeType: "audio/wav", buffer: song(8, 440) });
  await until(() => page.evaluate(() => Math.abs(window.__timeline.song?.duration - 8000) < 100), { message: "the new song read" });
  const v2 = (await stack.api("GET", `/api/shows/${id}`)).audio.uploadedAt;
  expect(v2).not.toBe(v1);
  expect(await page.evaluate(() => window.__timeline.follower.o.url())).toContain(encodeURIComponent(v2));
  await page.click("[data-preview]"); await sleep(400); await page.click("[data-preview]");
  // what the preview's <audio> loaded (the upload itself, a fetch, aside)
  const media = await page.evaluate(() => performance.getEntriesByType("resource").filter(e => /\/audio(\?|$)/.test(e.name) && e.initiatorType !== "fetch").map(e => e.name));
  expect(media.length).toBeGreaterThan(0);
  expect(media.filter(n => !n.includes("?v="))).toEqual([]);
  expect(media.at(-1)).toContain(encodeURIComponent(v2));
});

test("separating: the Produce dialog leaves one it didn't start alone (and waits for it); cancelling the upload cancels it", async ({ page, stack }) => {
  const id = await makeShow(stack, "Stems", { audio: song(10), durationMs: 10000 });
  await page.addInitScript(() => localStorage.setItem("glowsmith:stems-on", "server"));
  const calls = await mockStems(page);
  await open(page, id, { song: true });
  await page.click("[data-sep]");
  await expect(page.locator("[data-sep-cancel]")).toBeVisible();
  await until(() => calls.includes("POST"), { message: "job started" });
  // Produce while it runs: Build waits for it (its progress in the dialog); closing the dialog doesn't stop it
  await page.locator(".tle-insp [data-auto2]").click();
  const d = page.getByRole("dialog", { name: "Produce the show" });
  await d.locator("[data-ok]").click();
  await expect(d.locator("[data-ab-sep]")).toBeVisible();
  await expect(d.locator("[data-ab-sep]")).toContainText(/Separating|Starting|Sending/);
  await d.getByRole("button", { name: "Cancel" }).click();
  await expect(d).toBeHidden();
  await sleep(1200);
  await expect(page.locator("[data-sep-cancel]")).toBeVisible();
  expect(calls).not.toContain("DELETE");
  await page.click("[data-sep-cancel]");
  await expect(page.locator("[data-sep]")).toBeVisible();
  await until(() => calls.includes("DELETE"), { message: "the job cancelled" });
  // cancelled while the song is still going up: the upload stops (no job left on the server), nothing polls
  await page.unroute("**/api/stems/jobs**");
  const calls2 = await mockStems(page, { delay: 4000 });
  const failed = [];
  page.on("requestfailed", r => { if (/\/api\/stems\/jobs/.test(r.url())) failed.push(r.method()); });
  await page.click("[data-sep]");
  await until(() => calls2.includes("POST"), { message: "upload started" });
  await page.click("[data-sep-cancel]");
  await until(() => failed.includes("POST"), { message: "the upload aborted" });
  await sleep(4500);
  expect(calls2.filter(m => m === "GET")).toEqual([]);
  await expect(page.locator("[data-sep]")).toBeVisible();
});

test("WebGPU with no graphics chip to use: it separates on the server", async ({ page, stack }) => {
  const id = await makeShow(stack, "No chip", { audio: song(10), durationMs: 10000 });
  await page.addInitScript(() => { Object.defineProperty(navigator, "gpu", { configurable: true, value: { requestAdapter: async () => null } }); });
  const calls = await mockStems(page);
  await open(page, id, { song: true });
  await page.click("[data-sep]");
  await until(() => calls.includes("POST"), { message: "sent to the server" });
  await expect(page.locator(".toast").filter({ hasText: "Couldn't separate" })).toHaveCount(0);
  await page.click("[data-sep-cancel]");
  await expect(page.locator(".tle-insp [data-sep-where]")).toHaveText("On your Glowsmith server: a few minutes");
});

test("info tips on a phone stay on the screen", async ({ newPage, stack }) => {
  const id = await makeShow(stack, "Phone", { audio: song(10), durationMs: 10000 });
  const page = await newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
  await open(page, id);
  await page.locator(".tle-insp [data-auto2]").tap();
  const tips = page.locator("dialog.tle-ab .info-tip");
  for (let i = 0; i < await tips.count(); i++) {
    await tips.nth(i).tap();
    const r = await tips.nth(i).evaluate(el => {
      const b = el.getBoundingClientRect(), cs = getComputedStyle(el, "::after"), w = parseFloat(cs.width), dx = parseFloat(el.style.getPropertyValue("--tip-dx")) || 0;
      const left = b.left + b.width / 2 - w / 2 + dx;
      return { left, right: left + w, vw: document.documentElement.clientWidth, content: cs.content };
    });
    expect(r.content).not.toBe("none");
    expect(r.left).toBeGreaterThanOrEqual(0);
    expect(r.right).toBeLessThanOrEqual(r.vw);
  }
});

test("undo steps: one per slider drag, per cue; keyboard focus stays on the cue; selecting doesn't redraw the cues", async ({ page, stack }) => {
  const lane = ctls[0].id;
  const id = await makeShow(stack, "Undo steps", { cues: [cue("q_a", lane, 0, 2000), cue("q_b", lane, 4000, 2000)], durationMs: 20000 });
  await open(page, id);
  const slide = async v => page.evaluate(v => { const s = document.querySelector(".tle-insp [data-k=bri]"); s.value = String(v); s.dispatchEvent(new Event("input", { bubbles: true })); }, v);
  const letGo = () => page.evaluate(() => document.querySelector(".tle-insp [data-k=bri]").dispatchEvent(new Event("change", { bubbles: true })));
  const bri = async cid => (await T(page)).cues.find(c => c.id === cid).bri;
  const elA = await page.locator('.tle-cue[data-cue="q_a"]').elementHandle();
  await page.locator('.tle-cue[data-cue="q_a"]').click();
  // selecting changed the cue in place (the same element)
  expect(await elA.evaluate(el => el.isConnected && el.classList.contains("is-sel"))).toBe(true);
  await slide(100); await slide(120); await letGo();
  await slide(140); await letGo();                                     // a second drag: its own step
  await page.locator('.tle-cue[data-cue="q_b"]').click();
  await slide(50);                                                     // another cue, without letting go in between
  expect(await page.evaluate(() => window.__timeline.undoDepth)).toBe(3);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+z");
  expect([await bri("q_a"), await bri("q_b")]).toEqual([140, 255]);
  await page.keyboard.press("Control+z");
  expect(await bri("q_a")).toBe(120);
  await page.keyboard.press("Control+z");
  expect(await bri("q_a")).toBe(255);
  // the keyboard: Enter selects the focused cue, the arrows move it, the focus stays on it
  await page.locator('.tle-cue[data-cue="q_b"]').focus();
  await page.keyboard.press("Enter");
  expect(await page.evaluate(() => document.activeElement?.dataset.cue)).toBe("q_b");
  await page.keyboard.press("ArrowRight");
  await until(async () => (await T(page)).cues.find(c => c.id === "q_b").at > 4000, { message: "moved" });
  expect(await page.evaluate(() => document.activeElement?.dataset.cue)).toBe("q_b");
  await page.keyboard.press("ArrowDown");                                // to the next lane: another track, the same focus
  expect(await page.evaluate(() => document.activeElement?.dataset.cue)).toBe("q_b");
  await saved(page);
});

test("the song's analysis isn't undone with your edits", async ({ page, stack }) => {
  const id = await makeShow(stack, "Analysis", { audio: song(16), durationMs: 16000 });
  // a cue made before the song has been read (most often): undoing it must not undo the reading
  await open(page, id);
  await page.keyboard.press("n");
  await until(() => page.evaluate(() => !!window.__timeline.tl.energy?.high), { message: "the song's loudness" });
  const energy = await page.evaluate(() => JSON.stringify(window.__timeline.tl.energy));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+z");
  expect((await T(page)).cues).toHaveLength(0);
  expect(await page.evaluate(() => JSON.stringify(window.__timeline.tl.energy))).toBe(energy);
  await saved(page);
});

test("no song: 'Use tracks I separated' can't be used", async ({ page, stack }) => {
  const id = await makeShow(stack, "No song");
  await open(page, id);
  await expect(page.locator(".tle-insp [data-sep-files]")).toBeDisabled();
  await expect(page.locator(".tle-insp [data-sep]")).toBeDisabled();
});

test("the editor doesn't fetch its own saves again; idle, its frame loop rests", async ({ page, stack }) => {
  const id = await makeShow(stack, "Own saves", { cues: [cue("q_a", ctls[0].id, 0, 2000)] });
  await open(page, id);
  await sleep(500);
  let gets = 0;
  page.on("request", r => { if (r.method() === "GET" && r.url().endsWith(`/api/shows/${id}`)) gets++; });
  await page.locator('.tle-cue[data-cue="q_a"]').click();
  await page.keyboard.press("ArrowRight"); await saved(page);
  await page.keyboard.press("ArrowRight"); await saved(page);
  await sleep(800);
  expect(gets).toBe(0);
  await until(() => page.evaluate(() => !window.__timeline.looping), { message: "the frame loop stopped" });
  await page.click("[data-preview]");
  expect(await page.evaluate(() => window.__timeline.looping)).toBe(true);
  await page.click("[data-preview]");
  await until(() => page.evaluate(() => !window.__timeline.looping), { message: "stopped again" });
});

test("a show deleted (elsewhere) while it previews: the song stops, nothing breaks", async ({ page, stack }) => {
  const id = await makeShow(stack, "Doomed", { audio: song(20), cues: [cue("q_a", ctls[0].id, 0, 5000)], durationMs: 20000 });
  await open(page, id, { song: true });
  await page.click("[data-preview]");
  await until(() => page.evaluate(() => window.__timeline.playhead > 300), { message: "playing" });
  await stack.api("DELETE", `/api/shows/${id}`);
  await expect(page.getByText("This show was deleted.")).toBeVisible();
  expect(await page.evaluate(() => [window.__timeline.mode, window.__timeline.dirty, window.__timeline.looping])).toEqual(["idle", false, false]);
  await sleep(800);   // a frame or two later: still no errors (the guard fails the test on any)
  // the shortcuts are off too: Space doesn't start the song again
  await page.keyboard.press("Space"); await page.keyboard.press("n"); await sleep(300);
  expect(await page.evaluate(() => [window.__timeline.mode, window.__timeline.looping])).toEqual(["idle", false]);
});

test("a cue selected here and deleted in another window: dragging the rest still works", async ({ page, stack }) => {
  const lane = ctls[0].id;
  const id = await makeShow(stack, "Stale selection", { cues: [cue("q_a", lane, 0, 2000), cue("q_b", lane, 6000, 2000)], durationMs: 20000 });
  await open(page, id);
  await page.locator('.tle-cue[data-cue="q_a"]').click();
  await page.locator('.tle-cue[data-cue="q_b"]').click({ modifiers: ["Shift"] });
  expect((await page.evaluate(() => window.__timeline.sel)).sort()).toEqual(["q_a", "q_b"]);
  const s = await stack.api("GET", `/api/shows/${id}`);
  await stack.api("PUT", `/api/shows/${id}/timeline`, { ...s.timeline, cues: s.timeline.cues.filter(c => c.id !== "q_a") });
  await until(async () => (await T(page)).cues.length === 1, { message: "their timeline here" });
  expect(await page.evaluate(() => window.__timeline.sel)).toEqual(["q_b"]);
  const b = await page.locator('.tle-cue[data-cue="q_b"]').boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 60, b.y + b.height / 2, { steps: 5 }); await page.mouse.up();
  await until(async () => (await T(page)).cues[0].at > 6000, { message: "moved" });
  await saved(page);
});

test("a cue a few pixels wide is dragged as a whole, not stretched", async ({ page, stack }) => {
  const id = await makeShow(stack, "Tiny", { cues: [cue("q_t", ctls[0].id, 5000, 200)], durationMs: 60000 });
  await open(page, id);
  const el = page.locator('.tle-cue[data-cue="q_t"]');
  await expect(el).toHaveClass(/is-tiny/);
  const b = await el.boundingBox();
  expect(b.width).toBeLessThan(20);
  await page.mouse.move(b.x + 1, b.y + b.height / 2); await page.mouse.down();   // where its left handle would be
  await page.mouse.move(b.x + 61, b.y + b.height / 2, { steps: 5 }); await page.mouse.up();
  await until(async () => (await T(page)).cues[0].at > 5000, { message: "moved" });
  expect((await T(page)).cues[0].dur).toBe(200);
  await saved(page);
});

test("Start and Length typed past the show's end: kept inside it, the fields show what was kept", async ({ page, stack }) => {
  const id = await makeShow(stack, "Times", { cues: [cue("q_a", ctls[0].id, 1000, 2000)], durationMs: 20000 });
  await open(page, id);
  await page.locator('.tle-cue[data-cue="q_a"]').click();
  await page.fill("#ti-at", "999"); await page.press("#ti-at", "Tab");
  expect((await T(page)).cues[0]).toMatchObject({ at: 18000, dur: 2000 });   // the length stays: it ends at the end
  await expect(page.locator("#ti-at")).toHaveValue("18.00");
  await page.fill("#ti-dur", "0"); await page.press("#ti-dur", "Tab");
  expect((await T(page)).cues[0].dur).toBe(50);
  await expect(page.locator("#ti-dur")).toHaveValue("0.05");
  await page.fill("#ti-dur", "999"); await page.press("#ti-dur", "Tab");
  expect((await T(page)).cues[0]).toMatchObject({ at: 18000, dur: 2000 });
  await expect(page.locator("#ti-dur")).toHaveValue("2.00");
  await saved(page);
});

test("a scene cue pasted with a group lane clicked last stays on its controller's lane", async ({ page, stack }) => {
  const lane = ctls[0].id;
  const id = await makeShow(stack, "Scene paste", { cues: [{ ...cue("q_s", lane, 0, 2000), source: { kind: "scene", name: "Warm" } }], durationMs: 20000 });
  await open(page, id);
  await page.locator('.tle-cue[data-cue="q_s"]').click();
  await page.keyboard.press("Control+c");
  await page.click('.tle-lane[data-lane="all"] .tle-track', { position: { x: 300, y: 10 } });   // the lane clicked last, the playhead there
  await page.keyboard.press("Control+v");
  await until(async () => (await T(page)).cues.length === 2, { message: "pasted" });
  const pasted = (await T(page)).cues.find(c => c.id !== "q_s");
  expect(pasted.controllerId).toBe(lane);
  expect(pasted.at).toBeGreaterThan(0);
  await saved(page);
});

test("Space on a focused button presses it; it doesn't start the preview", async ({ page, stack }) => {
  const id = await makeShow(stack, "Space", { cues: [cue("q_a", ctls[0].id, 0, 2000)] });
  await open(page, id);
  await page.locator("[data-snap]").focus();
  await page.keyboard.press("Space");
  await expect(page.locator("[data-snap]")).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => window.__timeline.mode)).toBe("idle");
  await page.locator(".tle-scroll").focus();
  await page.keyboard.press("Space");
  expect(await page.evaluate(() => window.__timeline.mode)).toBe("preview");
  await page.keyboard.press("Space");
});

test("the song's hits and chords follow a BPM change, found off the main thread", async ({ page, stack }) => {
  const id = await makeShow(stack, "Grid", { audio: song(16), durationMs: 16000 });
  await open(page, id, { song: true });
  await until(() => page.evaluate(() => !!window.__timeline.tl.hits?.song && !window.__timeline.analyzing), { message: "the hits found" });
  expect(await page.evaluate(() => window.__timeline.worker.running)).toBe(true);   // in the worker, not here
  await page.click("[data-settings]");
  await page.fill("[data-bpm]", "100"); await page.press("[data-bpm]", "Tab");
  await until(() => page.evaluate(() => window.__timeline.tl.hits?.song?.includes("|100|") && Array.isArray(window.__timeline.tl.chords)), { message: "the hits on the new grid" });
  // two edits close together: the last grid wins (the first answer is dropped)
  await page.fill("[data-bpm]", "110"); await page.press("[data-bpm]", "Tab");
  await page.fill("[data-bpm]", "120"); await page.press("[data-bpm]", "Tab");
  await until(() => page.evaluate(() => window.__timeline.tl.hits?.song?.includes("|120|") && !window.__timeline.analyzing), { message: "the last grid" });
  await sleep(1500);
  expect(await page.evaluate(() => window.__timeline.tl.hits.song)).toContain("|120|");
  expect(await page.evaluate(() => window.__timeline.tl.hits.kick.length)).toBeGreaterThan(20);
  await saved(page);
});
