// Shows (the playlist page): make a show (its settings sheet: upload an xLights
// sequence and a song, edit its outputs), play it to the virtual controllers
// over DDP, watch the dashboard notice, test outputs, the song following the
// show in the browser, play to the end, reorder and Play all, a free song from
// the music catalog (a fake Openverse in test/e2e/lib/server-launcher.js),
// delete; phone layout.
import { test, expect, until, sleep } from "../lib/fixtures.js";
import { makeFseq } from "../../../server/test/fseq-helpers.js";

test.describe.configure({ mode: "serial" });

const STEP = 25;
// One frame: every controller's LEDs are [frame & 255, controller marker, 200] from its start channel.
function sequence(outputs, frames) {
  const channels = Math.max(...outputs.map(o => o.channel - 1 + o.leds * 3));
  return makeFseq(Array.from({ length: frames }, (_, f) => {
    const b = Buffer.alloc(channels);
    outputs.forEach((o, k) => { for (let i = 0; i < o.leds; i++) b.set([f & 255, 40 + k * 60, 200], o.channel - 1 + i * 3); });
    return b;
  }), { stepMs: STEP, compression: "zlib", framesPerBlock: 80, mf: "Carol of the Bells.mp3" });
}
// a WAV of `sec` seconds (8 kHz, 8-bit tone)
function wav(sec) {
  const n = 8000 * sec, b = Buffer.alloc(44 + n);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(8000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write("data", 36); b.writeUInt32LE(n, 40);
  for (let i = 0; i < n; i++) b[44 + i] = 128 + Math.round(30 * Math.sin(i / 6));
  return b;
}
const realtime = async (stack, key) => (await stack.emu(key)).realtime;
const pixels = rt => (rt ? [...Buffer.from(rt.rgb, "base64")] : []);
const row = (page, name) => page.locator(".pl-row", { has: page.locator(".pl-name", { hasText: name }) });
const playBtn = (page, name) => page.getByRole("button", { name: `Play ${name}`, exact: true });
const stopBtn = (page, name) => page.getByRole("button", { name: `Stop ${name}`, exact: true });
// the show's settings sheet (dialog named after the show)
async function settings(page, name) {
  await page.getByRole("button", { name: `Settings for ${name}` }).click();
  const d = page.getByRole("dialog", { name });
  await expect(d).toBeVisible();
  return d;
}
async function menu(page, name, item) {
  await page.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

let controllers = [];
test.beforeAll(async ({ stack }) => {
  await stack.heal();
  await stack.api("POST", "/api/player/stop", {});
  for (const s of (await stack.api("GET", "/api/shows")).shows) await stack.api("DELETE", `/api/shows/${s.id}`);
  controllers = (await stack.api("GET", "/api/controllers")).controllers;
  // LED counts are known once each controller was polled
  await until(async () => { const st = await stack.api("GET", "/api/status"); return controllers.every(c => st[c.id]?.info?.leds?.count); }, { message: "LED counts" });
});
test.afterAll(async ({ stack }) => { await stack.api("POST", "/api/player/stop", {}).catch(() => {}); });

// the outputs a new show gets: every controller, back to back from channel 1, in dashboard order
const defaultOutputs = stack => { let ch = 1; return controllers.map(x => { const o = { controllerId: x.id, channel: ch, leds: stack.ctl[Object.keys(stack.ctl).find(k => stack.ctl[k].id === x.id)].leds }; ch += o.leds * 3; return o; }); };
async function importFile(page, file) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Import from xLights" }).first().click();
  await (await chooser).setFiles(file);
}

test("import from xLights: a show from the .fseq, its settings open; add the song", async ({ page, stack, guard }) => {
  guard.allow(/status of 400 \(Bad Request\)/);   // the files that aren't sequences, below
  await page.goto("/shows.html");
  await expect(page.locator("#list")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByText("No shows yet")).toBeVisible();
  // a file that isn't a sequence: no show is left behind
  await importFile(page, { name: "notes.fseq", mimeType: "application/octet-stream", buffer: Buffer.from("hello, not a sequence") });
  await expect(page.locator(".toast", { hasText: "Couldn't import notes.fseq" })).toBeVisible();
  await until(async () => (await stack.api("GET", "/api/shows")).shows.length === 0, { message: "nothing left" });
  // the sequence: named after the file; every controller, back to back from channel 1
  const outs = defaultOutputs(stack);
  await importFile(page, { name: "Carol of the Bells.fseq", mimeType: "application/octet-stream", buffer: sequence(outs, 40 * 60) });
  const d = page.getByRole("dialog", { name: "Carol of the Bells" });
  await expect(d).toBeVisible();
  await expect(page.locator(".toast", { hasText: "Imported “Carol of the Bells”: 1:00" })).toBeVisible();
  const show = (await stack.api("GET", "/api/shows")).shows[0];
  expect(show.kind).toBe("sequence");
  expect(show.outputs).toEqual(outs);
  const rows = d.locator(".show-out-row:not(.show-out-th)");
  await expect(rows).toHaveCount(controllers.length);
  await expect(rows.first()).toContainText(controllers[0].name);
  await expect(rows.nth(1).locator('[data-k="channel"]')).toHaveValue(String(outs[1].channel));
  await expect(d.locator(".show-file-name").last()).toHaveText("Carol of the Bells.fseq");
  await expect(d).toContainText("1:00 · 2,400 frames");
  await expect(d).toContainText("made for Carol of the Bells.mp3");
  const r = row(page, "Carol of the Bells");
  await expect(r).toContainText("No song");
  await expect(r).toContainText("1:00");
  await expect(playBtn(page, "Carol of the Bells")).toBeEnabled();   // a sequence plays without a song

  // replacing it with a file that isn't a sequence is refused, the old one stays
  await d.locator("input[data-seq]").setInputFiles({ name: "notes.fseq", mimeType: "application/octet-stream", buffer: Buffer.from("hello, not a sequence") });
  await expect(page.locator('.toast[data-msg^="not an FSEQ file"]')).toBeVisible();
  await expect(d).toContainText("2,400 frames");

  await d.locator("input[data-audio]").setInputFiles({ name: "Carol of the Bells.wav", mimeType: "audio/wav", buffer: wav(60) });
  await expect(d.locator("[data-song-name]")).toHaveText("Carol of the Bells.wav");
  await expect(r).toContainText("Carol of the Bells.wav");
  await d.getByRole("button", { name: "Close" }).last().click();
  await expect(d).toHaveCount(0);
});

test("new show: no form, a timeline opens in the editor", async ({ page, stack }) => {
  await page.goto("/shows.html");
  await page.getByRole("button", { name: "New show" }).first().click();
  await expect(page).toHaveURL(/timeline\.html\?s=sh_/);
  const sh = (await stack.api("GET", "/api/shows")).shows.find(x => x.name === "New show");
  expect(sh.kind).toBe("timeline");
  await expect(page.locator(".tle-title")).toContainText("New show");
  // a second one gets the next name
  await page.goto("/shows.html");
  await page.getByRole("button", { name: "New show" }).first().click();
  await expect(page.locator(".tle-title")).toContainText("New show 2");
  for (const x of (await stack.api("GET", "/api/shows")).shows) if (x.name.startsWith("New show")) await stack.api("DELETE", `/api/shows/${x.id}`);
});

test("settings: rename, edit a start channel and LED count, warnings, save; cancel drops the changes", async ({ page, stack }) => {
  await page.goto("/shows.html");
  let d = await settings(page, "Carol of the Bells");
  const rows = d.locator(".show-out-row:not(.show-out-th)");
  // overlap the first controller's channels
  await rows.nth(1).locator('[data-k="channel"]').fill("4");
  await rows.nth(1).locator('[data-k="channel"]').press("Tab");
  await expect(d.locator(".show-warn")).toContainText("share channels");
  await expect(d.getByRole("button", { name: "Save" })).toBeEnabled();
  await d.locator(".dialog-foot").getByRole("button", { name: "Cancel" }).click();
  await expect(d).toHaveCount(0);
  d = await settings(page, "Carol of the Bells");
  await expect(d.locator(".show-warn")).toHaveCount(0);
  await expect(d.getByRole("button", { name: "Save" })).toBeDisabled();

  // fewer LEDs than the controller has: a chip offers its count
  const first = d.locator(".show-out-row:not(.show-out-th)").first();
  await first.locator('[data-k="leds"]').fill("100");
  await first.locator('[data-k="leds"]').press("Tab");
  await expect(first.locator("[data-fix]")).toHaveText(`has ${stack.ctl.roof.leds}`);
  await d.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".toast", { hasText: "Saved" })).toBeVisible();
  expect((await stack.api("GET", "/api/shows")).shows[0].outputs[0].leds).toBe(100);
  // fix it back
  await d.locator(".show-out-row [data-fix]").click();
  await d.getByRole("button", { name: "Save" }).click();
  await until(async () => (await stack.api("GET", "/api/shows")).shows[0].outputs[0].leds === stack.ctl.roof.leds, { message: "LED count saved" });

  // past the end of the sequence: a warning (not saved)
  const last = d.locator(".show-out-row:not(.show-out-th)").last();
  await last.locator('[data-k="channel"]').fill("90000");
  await last.locator('[data-k="channel"]').press("Tab");
  await expect(d.locator(".show-warn")).toContainText("past the sequence's last channel");
  await d.locator(".dialog-foot").getByRole("button", { name: "Cancel" }).click();
  expect((await stack.api("GET", "/api/shows")).shows[0].outputs.at(-1).channel).toBeLessThan(90000);

  // rename (Enter saves)
  d = await settings(page, "Carol of the Bells");
  await d.getByLabel("Name").fill("Carol");
  await d.getByLabel("Name").press("Enter");
  await expect(row(page, "Carol")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Carol" })).toBeVisible();
  await page.getByRole("dialog", { name: "Carol" }).getByLabel("Name").fill("Carol of the Bells");
  await page.getByRole("dialog", { name: "Carol" }).getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("dialog", { name: "Carol of the Bells" })).toBeVisible();
  expect((await stack.api("GET", "/api/shows")).shows[0].name).toBe("Carol of the Bells");
});

test("play: every controller gets its own channels; the dashboard says Live: DDP; stop hands them back", async ({ page, newPage, stack }) => {
  const show = (await stack.api("GET", "/api/shows")).shows[0];
  await page.goto("/shows.html");
  await playBtn(page, "Carol of the Bells").click();
  const now = page.locator("#now");
  await expect(now).toContainText("Carol of the Bells");
  await expect(now.getByRole("button", { name: "Stop" })).toBeVisible({ timeout: 30000 });    // outlets may boot first
  await expect(now).toContainText(`On ${controllers.map(x => x.name).join(", ")}`, { timeout: 30000 });
  await expect(stopBtn(page, "Carol of the Bells")).toBeVisible();
  await expect(row(page, "Carol of the Bells")).toHaveClass(/is-on/);

  for (const k of Object.keys(stack.ctl)) await until(async () => (await realtime(stack, k))?.frames > 10, { message: `frames on ${k}`, timeout: 30000 });
  // each controller has its own marker, and they're on (nearly) the same frame
  const got = {};
  for (const [k, cc] of Object.entries(stack.ctl)) {
    const i = show.outputs.findIndex(o => o.controllerId === cc.id);
    const px = pixels(await realtime(stack, k));
    expect(px.slice(1, 3), `${k} marker`).toEqual([40 + i * 60, 200]);
    expect(px.slice(-2), `${k} last LED`).toEqual([40 + i * 60, 200]);
    got[k] = px[0];
  }
  const frames = Object.values(got);
  expect(Math.max(...frames) - Math.min(...frames)).toBeLessThan(12);   // read one after another, ~25 ms per frame

  // the progress runs
  const pos = await page.locator("[data-pos]").textContent();
  await expect(page.locator("[data-pos]")).not.toHaveText(pos);
  expect(pos).toMatch(/0:0\d \/ 1:00/);

  // the dashboard shows that the controllers are streaming
  const dash = await newPage();
  await dash.goto("/");
  await expect(dash.locator(`.ctl-card[data-id="${stack.ctl.roof.id}"] .ctl-chips`)).toContainText("Live: DDP", { timeout: 15000 });

  await now.getByRole("button", { name: "Stop" }).click();
  await expect(now).toContainText("Nothing playing");
  await expect(now).toContainText("stopped");
  for (const k of Object.keys(stack.ctl)) await until(async () => !(await realtime(stack, k)), { message: `${k} back to its effect`, timeout: 5000 });
  await expect(dash.locator(`.ctl-card[data-id="${stack.ctl.roof.id}"] .ctl-chips`)).not.toContainText("Live: DDP", { timeout: 15000 });
  const log = (await stack.api("GET", "/api/log?limit=20")).entries.map(e => e.msg);
  expect(log.some(m => m.startsWith('Playing "Carol of the Bells"'))).toBe(true);
});

test("test outputs (from the row's menu): one rainbow across the controllers in channel order", async ({ page, stack }) => {
  await page.goto("/shows.html");
  await menu(page, "Carol of the Bells", "Test outputs");
  await expect(page.locator(".toast")).toContainText("rainbow");
  await expect(page.locator("#now")).toContainText("Test outputs");
  await expect(page.locator("#now [data-pos]")).toContainText("/ 0:10");
  for (const k of Object.keys(stack.ctl)) await until(async () => (await realtime(stack, k))?.frames > 3, { message: `test frames on ${k}`, timeout: 30000 });
  // a gradient: neighbouring LEDs have close colors, and it is lit
  const px = pixels(await realtime(stack, "roof"));
  expect(px.some(v => v > 100)).toBe(true);
  let jumps = 0;
  for (let i = 3; i < px.length; i += 3) if (Math.abs(px[i] - px[i - 3]) + Math.abs(px[i + 1] - px[i - 2]) + Math.abs(px[i + 2] - px[i - 1]) > 120) jumps++;
  expect(jumps).toBeLessThan(5);
  await menu(page, "Carol of the Bells", "Stop test");
  await expect(page.locator("#now")).toContainText("Nothing playing");
});

test("the song plays in the browser and follows the show", async ({ page, stack }) => {
  await page.goto("/shows.html");
  await page.getByLabel("Play the song here").check();
  await expect(page.getByLabel("Song delay in milliseconds")).toBeVisible();
  await playBtn(page, "Carol of the Bells").click();
  await expect(page.locator("#now [data-stop]")).toBeVisible({ timeout: 30000 });
  await sleep(4000);
  const s = await page.evaluate(() => ({ paused: __shows.audio.paused, t: __shows.audio.currentTime * 1000, pos: __shows.position(), src: __shows.audio.src }));
  expect(s.paused).toBe(false);
  expect(s.src).toContain("/audio");
  expect(Math.abs(s.t - s.pos), `song ${Math.round(s.t)} ms vs show ${Math.round(s.pos)} ms`).toBeLessThan(150);
  // the server agrees on where the show is
  const st = await stack.api("GET", "/api/player");
  expect(Math.abs(st.positionMs - s.pos)).toBeLessThan(1500);

  // a song delay shifts it
  await page.getByLabel("Song delay in milliseconds").fill("500");
  await page.getByLabel("Song delay in milliseconds").press("Tab");
  await sleep(600);
  const d = await page.evaluate(() => __shows.audio.currentTime * 1000 - __shows.position());
  expect(d).toBeGreaterThan(-650);
  expect(d).toBeLessThan(-350);
  await page.getByLabel("Song delay in milliseconds").fill("0");
  await page.getByLabel("Song delay in milliseconds").press("Tab");

  await page.locator("#now [data-stop]").click();
  await expect(page.locator("#now")).toContainText("Nothing playing");
  await until(() => page.evaluate(() => __shows.audio.paused), { message: "song paused" });
  await page.getByLabel("Play the song here").uncheck();
});

// the listen page (listen.html) on an idle evening: it asks every second until the state has settled, then every
// 5 s (hundreds of phones ask the same server); a request that hangs is given up and the page recovers
test("listen page: an idle phone settles to a poll every 5 s; a hung request is given up within seconds", async ({ newPage }) => {
  const p = await newPage();
  let n = 0, hang = false;
  const idle = { state: "idle", name: null, showId: null, positionMs: 0, durationMs: 0, song: false, songVersion: null, credit: null, next: null, until: null, upcoming: null, station: null };
  await p.route("**/api/listen", r => { n++; if (hang) return; r.fulfill({ json: { ...idle, at: Date.now() } }); });
  await p.goto("/listen.html");
  await expect(p.locator("[data-name]")).toHaveText("No show is scheduled right now");
  await until(() => p.evaluate(() => window.__listen.nextPoll() === 5000), { timeout: 12000, message: "the slow poll" });
  const before = n;
  await sleep(6500);
  expect(n - before, "polls in 6.5 s once settled").toBeLessThanOrEqual(2);
  // a request that never answers (a captive portal, the server restarting): offline within ~5 s, then trying again
  hang = true;
  await until(() => n > before + 1, { message: "the next poll" });
  await expect(p.locator("[data-name]")).toHaveText("Can't reach the show right now", { timeout: 7000 });
  await expect(p.getByRole("button", { name: "Listen here" })).toBeDisabled();
  hang = false;
  await expect(p.locator("[data-name]")).toHaveText("No show is scheduled right now", { timeout: 3000 });
  await expect(p.getByRole("button", { name: "Listen here" })).toBeEnabled();
});

test("listen page: a song that can't be loaded says so; a tap tries again", async ({ newPage, stack, guard }) => {
  guard.allowNetwork();   // the 404s below
  const p = await newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  let gone = true;
  await p.route("**/api/listen/audio/**", r => (gone ? r.fulfill({ status: 404, body: "gone" }) : r.continue()));
  await p.goto("/listen.html");
  const show = (await stack.api("GET", "/api/shows")).shows.find(s => s.name === "Carol of the Bells");
  await stack.api("POST", `/api/shows/${show.id}/play`, { startMs: 1000 });
  await expect(p.locator("[data-name]")).toHaveText("Carol of the Bells");
  await p.getByRole("button", { name: "Listen here" }).click();
  await expect(p.locator("[data-sub]")).toContainText("Couldn't load the song");
  await expect(p.getByRole("button", { name: "Try again" })).toBeEnabled();
  expect(await p.evaluate(() => window.__listen.song.audio.paused)).toBe(true);
  gone = false;
  await p.getByRole("button", { name: "Try again" }).click();
  await until(() => p.evaluate(() => !window.__listen.song.audio.paused), { message: "playing after the retry" });
  await expect(p.locator("[data-sub]")).toContainText("Playing with the lights");
  await expect(p.getByRole("button", { name: "Stop listening" })).toBeVisible();
  await stack.api("POST", "/api/player/stop", {});
  await until(() => p.evaluate(() => window.__listen.song.audio.paused), { message: "song paused" });
});

test("the dashboard: start a show, see it playing, stop it", async ({ page, stack }) => {
  await page.goto("/");
  const card = page.locator("#showsCard");
  await expect(card).toBeVisible();
  await expect(card.locator(".dsh-row", { hasText: "Carol of the Bells" })).toBeVisible();
  await card.getByRole("button", { name: "Play Carol of the Bells" }).click();
  await expect(card.locator(".dsh-now")).toContainText("Carol of the Bells", { timeout: 30000 });
  await until(async () => (await stack.api("GET", "/api/player")).state === "playing", { message: "playing" });
  await expect(card.locator("[data-time]")).toHaveText(/^\d+:\d\d \/ \d+:\d\d$/);
  await card.getByRole("button", { name: "Stop", exact: true }).click();
  await until(async () => (await stack.api("GET", "/api/player")).state === "idle", { message: "stopped" });
  await expect(card.locator(".dsh-now")).toHaveCount(0);
});

test("a short show plays to its end; reorder (menu and drag); Play all plays them in order", async ({ page, stack }) => {
  await page.goto("/shows.html");
  await importFile(page, { name: "Jingle.fseq", mimeType: "application/octet-stream", buffer: sequence(defaultOutputs(stack), 80) });
  const d = page.getByRole("dialog", { name: "Jingle" });
  await expect(d).toBeVisible();
  await expect(d).toContainText("80 frames");
  await d.getByRole("button", { name: "Close" }).last().click();
  await playBtn(page, "Jingle").click();
  await expect(page.locator("#now")).toContainText("Nothing playing", { timeout: 40000 });
  await expect(page.locator("#now")).toContainText("“Jingle” finished");

  // the playlist: Carol then Jingle; Move up puts Jingle first
  const names = async () => (await stack.api("GET", "/api/shows")).shows.map(s => s.name);
  expect(await names()).toEqual(["Carol of the Bells", "Jingle"]);
  await expect(page.locator(".pl-row .pl-name")).toHaveText(["Carol of the Bells", "Jingle"]);
  await menu(page, "Jingle", "Move up");
  await expect(page.locator(".pl-row .pl-name")).toHaveText(["Jingle", "Carol of the Bells"]);
  await until(async () => (await names())[0] === "Jingle", { message: "order saved" });
  // drag it back below Carol
  await row(page, "Jingle").locator(".pl-grip").dragTo(row(page, "Carol of the Bells"), { targetPosition: { x: 200, y: 50 } });
  await expect(page.locator(".pl-row .pl-name")).toHaveText(["Carol of the Bells", "Jingle"]);
  await until(async () => (await names())[0] === "Carol of the Bells", { message: "drag saved" });
  // another tab sees the new order
  await page.reload();
  await expect(page.locator(".pl-row .pl-name")).toHaveText(["Carol of the Bells", "Jingle"]);

  // Play all: the list, in order
  await expect(page.locator("[data-sum]")).toContainText("2 shows · 1:02");
  await page.getByRole("button", { name: "Play all" }).click();
  await expect(page.locator("#now [data-list]")).toHaveText("1 of 2", { timeout: 30000 });
  await expect(page.locator("#now")).toContainText("next: Jingle");
  const st = await stack.api("GET", "/api/player");
  expect(st.list.count).toBe(2);
  expect(st.showId).toBe((await stack.api("GET", "/api/shows")).shows[0].id);
  await page.getByRole("button", { name: "Stop all" }).click();
  await expect(page.locator("#now")).toContainText("Nothing playing");
  await expect(page.getByRole("button", { name: "Play all" })).toBeVisible();
});

test("find a song: search by title or artist (no suggestions); Commons, the Internet Archive; a hint on covers; the credit is kept", async ({ page, stack }) => {
  await page.goto("/shows.html");
  await page.evaluate(() => { localStorage.removeItem("glowsmith:musicSource"); localStorage.removeItem("glowsmith:musicField"); });
  const d = await settings(page, "Jingle");
  await d.getByRole("button", { name: "Find a song" }).click();
  const f = page.getByRole("dialog", { name: "Find a song" });
  const tab = name => f.getByRole("tab", { name });
  const find = async (words, by = "Search by: anything") => {
    await f.getByLabel("Search by").selectOption({ label: by });
    await f.getByLabel("Search songs").fill(words);
    await f.getByRole("button", { name: "Search", exact: true }).click();
  };
  // nothing suggested: Wikimedia Commons (no Plex connected), waiting for a search
  await expect(f.getByRole("tab")).toHaveText(["Your Plex", "Wikimedia Commons", "Internet Archive", "Community"]);
  await expect(tab("Wikimedia Commons")).toHaveAttribute("aria-selected", "true");
  await expect(f.locator(".pl-none")).toHaveText("Search for a song, an artist.");
  await expect(f).not.toContainText("Picked for Christmas");
  // by title: a cover of a song still under copyright is flagged and asks first
  await find("jingle bell", "By song title");
  await expect(f.locator(".pl-track", { hasText: "Jingle bell rock" }).locator(".pl-owned")).toContainText("still under copyright");
  await expect(f.locator(".pl-track", { hasText: "noncommercial" })).toHaveCount(0);
  await f.getByRole("button", { name: "Use Jingle bell rock (cover)" }).click();
  await page.getByRole("dialog", { name: "Still under copyright?" }).getByRole("button", { name: "Cancel" }).click();
  // the Internet Archive: the same search there, then an old 78 (public domain: recorded before 1926), and more by its artist
  await tab("Internet Archive").click();
  await find("silent");
  await expect(f.locator(".pl-track")).toHaveCount(1);
  await expect(f.locator(".pl-track")).toContainText("Elizabeth Spencer");
  await expect(f.locator(".pl-lic")).toHaveText("Public domain");
  await f.locator(".pl-track").getByRole("button", { name: "Elizabeth Spencer" }).click();
  await expect(f.getByLabel("Search songs")).toHaveValue("Elizabeth Spencer");
  await expect(f.getByLabel("Search by")).toHaveValue("artist");
  await expect(f.locator(".pl-track")).toHaveCount(1);
  // Your Plex, not connected yet: where to connect it
  await tab("Your Plex").click();
  await expect(f.getByRole("link", { name: /Settings/ }).first()).toHaveAttribute("href", "settings.html#music");
  await expect(f.locator("[data-note]")).toHaveAttribute("data-tip", /ASCAP/);
  // use one from Commons
  await tab("Wikimedia Commons").click();
  await find("Kevin MacLeod", "By artist");
  await f.getByRole("button", { name: "Use Jingle Bells (ISRC USUAN1100187)" }).click();
  await expect(page.locator(".toast", { hasText: "Song added: “Jingle Bells (ISRC USUAN1100187)” by Kevin MacLeod" })).toBeVisible();
  await expect(f).toHaveCount(0);
  await expect(d.locator("[data-song-name]")).toHaveText("Jingle Bells (ISRC USUAN1100187)");
  await expect(d).toContainText("CC BY 3.0");
  await expect(d.locator(".pl-credit")).toContainText("Kevin MacLeod, CC BY 3.0, via Wikimedia Commons");
  const show = (await stack.api("GET", "/api/shows")).shows.find(s => s.name === "Jingle");
  expect(show.audio.credit).toMatchObject({ source: "commons", license: "by", trackId: "commons:Jingle Bells (ISRC USUAN1100187).mp3" });
  const r = await fetch(`${stack.url}/api/shows/${show.id}/audio`);
  expect(r.status).toBe(200);
  expect((await r.arrayBuffer()).byteLength).toBe(44 + 8000 * 30);
  await d.getByRole("button", { name: "Close" }).last().click();
});

test("your Plex: connect it in Settings → Music, then pick a song you own", async ({ page, stack }) => {
  await page.goto("/settings.html#music");
  const form = page.locator("#plex-form");
  await expect(form).toContainText("Not connected");
  await form.getByLabel("Plex server URL").fill("http://plex.test:32400");
  await form.getByLabel("Plex token").fill("wrong-token");
  await form.getByRole("button", { name: "Test connection" }).click();
  await expect(form.locator("#plex-result")).toContainText("Couldn't connect");
  await form.getByLabel("Plex token").fill("plex-token");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.locator("#plex-result")).toContainText("Connected to Living Room (Plex 1.41.0). Music: Music.");
  await expect(form.locator("#plex-state")).toHaveText("Connected");
  const st = await stack.api("GET", "/api/settings");
  expect(st.music.plex).toEqual({ url: "http://plex.test:32400", tokenSet: true });
  // pick a song from it
  await page.goto("/shows.html");
  const d = await settings(page, "Jingle");
  await d.getByRole("button", { name: "Find a song" }).click();
  const f = page.getByRole("dialog", { name: "Find a song" });
  await expect(f.getByRole("tab", { name: "Your Plex" })).toHaveAttribute("aria-selected", "true");   // your own music first, once connected
  await expect(f.locator(".pl-track")).toHaveCount(0);      // nothing until you search
  await f.getByLabel("Search songs").fill("trans-siberian orchestra");
  await f.getByRole("button", { name: "Search", exact: true }).click();
  // an artist and an album to open
  await expect(f.getByRole("group", { name: "Artists" }).getByRole("button")).toHaveText(["Trans-Siberian Orchestra"]);
  await expect(f.getByRole("group", { name: "Albums" })).toContainText("Christmas Eve and Other Stories");
  await f.getByRole("group", { name: "Artists" }).getByRole("button", { name: "Trans-Siberian Orchestra" }).click();
  await expect(f.locator("[data-crumbs]")).toContainText("every song by this artist");
  await expect(f.locator(".pl-track .pl-track-main b")).toHaveText(["Christmas Eve / Sarajevo 12/24", "Wizards in Winter"]);
  await f.getByRole("button", { name: "Back" }).click();
  await expect(f.getByRole("group", { name: "Artists" })).toBeVisible();
  await f.getByRole("group", { name: "Albums" }).getByRole("button").first().click();
  await expect(f.locator(".pl-track")).toHaveCount(1);
  await expect(f.locator(".pl-track")).toContainText("Trans-Siberian Orchestra");
  await expect(f.locator(".pl-lic")).toHaveText("Your music");
  // listening goes through Glowsmith's server (the token stays there)
  const pre = await page.evaluate(async () => { const r = await fetch("/api/music/preview/plex:501", { headers: { Range: "bytes=0-9" } }); return [r.status, (await r.arrayBuffer()).byteLength]; });
  expect(pre).toEqual([206, 10]);
  await f.getByRole("button", { name: "Use Christmas Eve / Sarajevo 12/24" }).click();
  await expect(page.locator(".toast", { hasText: "Song added: “Christmas Eve / Sarajevo 12/24” by Trans-Siberian Orchestra" })).toBeVisible();
  const show = (await stack.api("GET", "/api/shows")).shows.find(s => s.name === "Jingle");
  expect(show.audio.credit).toMatchObject({ source: "plex", license: "own", creator: "Trans-Siberian Orchestra" });
  await d.getByRole("button", { name: "Close" }).last().click();
  // disconnect
  await page.goto("/settings.html#music");
  await page.locator("#plex-form").getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("dialog", { name: "Disconnect Plex?" }).getByRole("button", { name: "Disconnect" }).click();
  await expect(page.locator("#plex-state")).toHaveText("Not connected");
  expect((await stack.api("GET", "/api/settings")).music.plex).toBeNull();
});

test("delete (from the settings) removes the show and its files", async ({ page, stack }) => {
  await page.goto("/shows.html");
  const show = (await stack.api("GET", "/api/shows")).shows.find(s => s.name === "Jingle");
  const d = await settings(page, "Jingle");
  await d.getByRole("button", { name: "Delete show" }).click();
  await page.getByRole("dialog", { name: 'Delete "Jingle"?' }).getByRole("button", { name: "Delete" }).click();
  await expect(row(page, "Jingle")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Jingle" })).toHaveCount(0);
  const r = await fetch(`${stack.url}/api/shows/${show.id}`);
  expect(r.status).toBe(404);
});

test("phone: the page fits 360 px and the Shows tab is there", async ({ newPage }) => {
  const p = await newPage({ viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true });
  await p.goto("/shows.html");
  await expect(p.locator(".pl-row").first()).toBeVisible();
  await expect(p.locator('.tabbar .tab-link[aria-current="page"]')).toHaveText("Shows");
  const wide = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(wide).toBeLessThanOrEqual(0);
  // the player bar stays above the tab bar
  const bar = await p.locator("#now").boundingBox(), tabs = await p.locator(".tabbar").boundingBox();
  expect(bar.y + bar.height).toBeLessThanOrEqual(tabs.y);
  // the output fields are labelled on a phone
  const d = await settings(p, "Carol of the Bells");
  await expect(d.locator(".show-out-row:not(.show-out-th) [data-label='Start channel']").first()).toBeVisible();
});
