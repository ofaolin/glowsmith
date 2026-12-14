// Glowsmith — studio page: core: requests queue, cache, cross-device lock, studio file, effect metadata
// Ported from the v1 single-page app (www/index.html). Classic script: the
// studio files share one global scope and load in order (see studio.html).
"use strict";
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const hex = c => "#" + c.map(v => (v | 0).toString(16).padStart(2, "0")).join("");
const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// v2: the studio server proxies each controller at /c/<id> (studio.html?c=<id>).
// ?host=192.168.x.y still talks to a controller directly, without the server (v1's direct mode).
const QS = new URLSearchParams(location.search);
const qhost = QS.get("host");
const CID = qhost ? null : QS.get("c");
const BASE = qhost ? (/^https?:\/\//.test(qhost) ? qhost.replace(/\/$/, "") : "http://" + qhost) : CID ? "/c/" + encodeURIComponent(CID) : "";
const WS_URL = /^https?:/.test(BASE) ? BASE.replace(/^http/, "ws") + "/ws" : (location.protocol === "https:" ? "wss://" : "ws://") + location.host + BASE + "/ws";
const SERVER_MODE = !qhost;
if (qhost) $("#wledui").href = BASE + "/";

let FX = [], FXM = [], PAL = [], COUNT = 0, MAXSEG = 32, presets = {};
let L = [];                 // the build: layers in paint order (index 0 = bottom); see model.js / docs/STUDIO-V3.md
let selIds = new Set();     // selected layers (ids)
let focusId = null;         // the primary selected layer (the editor shows it)
let LIGHTS = null;          // this controller's runs and sections from every layout (GET /api/controllers/:id/lights); null in direct mode / until loaded
let focus = 0;              // deprecated: index of the focus layer in L (kept in sync for older code)
const checked = new Set();  // deprecated (v2 multi-select by index); use selIds
let devSegs = 0;            // segments on the controller, so removed layers get cleared on send
let dirty = false, autoSend = false, power = true;
let frame = null;           // latest live LED colors from the controller (RGB bytes)
let hist = [], redoHist = [], lastMark = 0;
let editPl = null;

// ---------- API: one request at a time (the ESP32 503s when it's busy) ----------
let apiQ = Promise.resolve();
function queued(run) { const p = apiQ.then(run, run); apiQ = p.catch(() => {}); return p; }
// Every request has a timeout: requests run one at a time, so a request that
// never finishes (common on phones after sleeping or switching networks) would
// otherwise hold up everything behind it.
function timedFetch(url, opt = {}, ms = 10000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  return fetch(url, { ...opt, signal: ac.signal }).finally(() => clearTimeout(t));
}
// v2: true while the controller's outlet is off (server status / a 503 {power:"off"}): calls fail
// fast instead of queueing up behind a controller that can't answer (see setPoweredOff in main.js)
let studioPoweredOff = false;
const poweredOffError = () => { const e = new Error("the controller is powered off"); e.poweredOff = true; return e; };
function api(path, body, timeout = 10000) {
  if (studioPoweredOff) return Promise.reject(poweredOffError());
  return queued(async () => {
    if (studioPoweredOff) throw poweredOffError();
    const opt = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    for (let t = 0; ; t++) {
      let r;
      try { r = await timedFetch(BASE + path, opt, timeout); }
      catch (e) {
        if (body === undefined && t < 1) { await sleep(400); continue; }       // reads are safe to retry once
        throw new Error(path + (e.name === "AbortError" ? " timed out" : " failed (" + e.message + ")"));
      }
      if (r.status === 503) {
        // the server answers for a controller whose outlet is off: don't retry, say so
        let d = null; try { d = await r.clone().json(); } catch {}
        if (d && d.power === "off") { if (typeof setPoweredOff === "function") setPoweredOff(true); throw poweredOffError(); }
        if (t < 5) { await sleep(150 * (t + 1)); continue; }
      }
      if (!r.ok) throw new Error(path + " → HTTP " + r.status);
      return r.json();
    }
  });
}

// ---------- per-browser cache ----------
// Effect/palette data only change with WLED's firmware, so they're kept here
// keyed by its version; scenes and the studio file are kept so the page can
// show them instantly and refresh in the background.
const CACHE_KEY = "glowsmithCache:" + (CID ? "c:" + CID : BASE || location.host);   // one cache per controller
const cache = (() => { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); } catch { return {}; } })();
let cacheT = 0;
// The unsent draft changes with every edit, so it has its own key: writing it doesn't
// re-serialize the rest of the cache (presets, effect metadata: often 100+ KB).
const DRAFT_KEY = CACHE_KEY + ":draft";
try { const d = localStorage.getItem(DRAFT_KEY); if (d) cache.draft = JSON.parse(d); } catch {}
let draftCacheT = 0, cacheDirty = false;
function cacheFlush() {
  clearTimeout(cacheT); cacheT = 0;
  if (cacheDirty) { cacheDirty = false; try { const { draft, ...rest } = cache; localStorage.setItem(CACHE_KEY, JSON.stringify(rest)); } catch {} }
  if (draftCacheT) { clearTimeout(draftCacheT); draftCacheT = 0; try { localStorage.setItem(DRAFT_KEY, JSON.stringify(cache.draft ?? null)); } catch {} }
}
function cacheSet(k, v) {
  cache[k] = v;
  if (k === "draft") { clearTimeout(draftCacheT); draftCacheT = setTimeout(() => { draftCacheT = 0; try { localStorage.setItem(DRAFT_KEY, JSON.stringify(cache.draft ?? null)); } catch {} }, 300); return; }
  cacheDirty = true; clearTimeout(cacheT); cacheT = setTimeout(cacheFlush, 300);
}
// a reload right after a change (e.g. just after saving a scene) must not bring back an older draft
addEventListener("pagehide", () => { if (cacheT || draftCacheT) { cacheDirty = cacheDirty || !!cacheT; cacheFlush(); } });

// ---------- one writer at a time, across every device ----------
// Studio writes (presets, the settings file) are read-change-write cycles, so
// two devices saving at once could undo each other's change. Every write takes
// a short lock first: a small file on the controller naming its holder. A
// device claims it by writing its id, waits, and reads it back; whoever's id is
// there owns it. Locks expire, so a closed tab can't hold one forever. (The
// container also passes requests to the controller one at a time, so two
// devices' uploads can't interleave.)
const ME = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const LOCK_FILE = "/glowsmith.lock", LOCK_LEASE = 60000;
async function uploadFile(path, text) {
  const fd = new FormData();
  fd.append("data", new Blob([text], { type: "application/json" }), path);
  const r = await queued(() => timedFetch(BASE + "/upload", { method: "POST", body: fd }, 30000));
  if (!r.ok) throw new Error("upload of " + path + " → HTTP " + r.status);
}
// A busy controller answers 503: retry a few times, like api() does
async function fetchRetry503(url) {
  for (let t = 0; ; t++) {
    const r = await queued(() => timedFetch(url, { cache: "no-store" }));
    if (r.status !== 503 || t >= 4) return r;
    if ((await r.clone().json().catch(() => ({}))).power === "off") return r;   // powered off: no point retrying
    await sleep(150 * (t + 1));
  }
}
async function readLock() {
  const r = await fetchRetry503(BASE + LOCK_FILE);
  if (r.status === 404) return {};
  if (!r.ok) throw new Error("lock → HTTP " + r.status);
  try { return await r.json(); } catch { return {}; }
}
let lockDepth = 0, lockChain = Promise.resolve();
// Operations on this page also line up behind each other, so this page never
// runs two of them at once (e.g. a settings write and a delete).
function withLock(what, fn) {
  const run = () => lockedRun(what, fn);
  const p = lockChain.then(run, run); lockChain = p.catch(() => {});
  return p;
}
async function lockedRun(what, fn) {
  const t0 = Date.now();
  for (;;) {
    const l = await readLock();
    if (!l.id || l.id === ME || !(l.until > Date.now())) {
      await uploadFile(LOCK_FILE, JSON.stringify({ id: ME, until: Date.now() + LOCK_LEASE, what }));
      await sleep(1500);                              // let a device that claimed it at the same moment land its write
      if ((await readLock()).id === ME) break;
    } else status(`Waiting for another device to finish ${l.what || "saving"}…`);
    if (Date.now() - t0 > 60000) throw new Error("another device has been saving for over a minute. Try again shortly");
    await sleep(700 + Math.random() * 900);
  }
  lockDepth++;
  // call check() right before the actual write: makes sure the lock is still ours
  const check = async () => { if ((await readLock()).id !== ME) throw new Error("another device took over while saving. Try again"); };
  try { return await fn(check); }
  finally {
    lockDepth--;
    try { if ((await readLock()).id === ME) await uploadFile(LOCK_FILE, "{}"); } catch {}
  }
}

// ---------- shared studio settings (a file on the controller) ----------
// Favorites, your own color sets and scene/playlist folders are kept in
// /glowsmith.json on the WLED controller (written through WLED's /upload),
// so every phone and computer sees the same ones. Changes apply locally right
// away; the file is then re-read and the same change applied to the fresh
// copy before uploading, so two devices don't wipe out each other's edits.
// Change functions must therefore be "set" operations, safe to apply twice.
const STORE_FILE = "/glowsmith.json";
// Before the rename to Glowsmith the file was /wled-studio.json: read once when there's no
// /glowsmith.json yet; the next save writes the new name.
const LEGACY_STORE_FILE = "/wled-studio.json";
function normStore(d) {
  d = d && typeof d === "object" ? d : {};
  const arr = v => Array.isArray(v) ? v : [], obj = v => v && typeof v === "object" && !Array.isArray(v) ? v : {};
  return { v: 1, favFx: arr(d.favFx), favColors: arr(d.favColors), mySets: arr(d.mySets),
    folders: { scenes: arr(d.folders?.scenes), playlists: arr(d.folders?.playlists) },
    inFolder: { scenes: obj(d.inFolder?.scenes), playlists: obj(d.inFolder?.playlists) },
    effects: arr(d.effects).filter(e => e && e.pl && Array.isArray(e.frames)) };
}
let store = normStore({});
// null = couldn't read it (so nothing may be written over it); {} = there's no file yet
const fetchJson404 = path => fetchRetry503(BASE + path).then(r => r.ok ? r.json() : r.status === 404 ? undefined : null);
const fetchStore = () => fetchJson404(STORE_FILE).then(d => d !== undefined ? d : fetchJson404(LEGACY_STORE_FILE).then(o => o === undefined ? {} : o)).catch(() => null);
async function loadStore() { const d = await fetchStore(); if (d) { store = normStore(d); storePending.forEach(f => f(store)); cacheSet("store", store); } return !!d; }
// Changes show (and are cached in this browser) immediately; they're queued
// and written in batches: under the lock, onto a fresh copy of the file, so
// changes made on other devices meanwhile are kept. Change functions must be
// "set" operations, safe to apply to a newer copy.
let storePending = [], storeFlushing = null;
function updateStore(fn) {
  fn(store); cacheSet("store", store); renderStoreViews();
  storePending.push(fn);
  if (!storeFlushing) storeFlushing = flushStore().finally(() => { storeFlushing = null; });
  return storeFlushing;
}
async function flushStore() {
  await sleep(250);                                    // gather quick successive changes into one write
  for (let tries = 0; storePending.length; ) {
    const fns = storePending.splice(0);
    try {
      await withLock("saving settings", async check => {
        const fresh = await fetchStore();
        if (!fresh) throw new Error("couldn't read the settings file");
        const st = normStore(fresh); fns.forEach(f => f(st));
        await check();
        await uploadFile(STORE_FILE, JSON.stringify(st));
        store = st; storePending.forEach(f => f(store));  // changes made while this was writing still show
        cacheSet("store", store); renderStoreViews();
      });
      tries = 0;
    } catch (e) {
      storePending.unshift(...fns);
      if (++tries > 4) { status("Couldn't save settings to the controller (" + e.message + "). They're kept here and will be saved with your next change", true); return; }
      status("Saving settings: " + e.message + ". Retrying…", true); await sleep(2000 * tries);
    }
  }
}
const setMember = (arr, v, on) => { const i = arr.indexOf(v); if (on && i < 0) arr.push(v); if (!on && i >= 0) arr.splice(i, 1); };
// Re-render everything that shows the studio file (favorites, folders, effects…).
// Each part belongs to another studio file and may not exist (yet): call only what's defined.
// (editor.js may define its own renderStoreViews; a later function declaration replaces this one.)
const callIf = (name, ...a) => { const f = globalThis[name]; if (typeof f === "function") { try { return f(...a); } catch (e) { console.warn(name, e); } } };
function renderStoreViews() {
  for (const n of ["renderFxChips", "renderEdFavs", "renderPatFavs", "renderSetGroups", "renderSetList", "renderScenes", "renderPlaylists", "renderFolderSelects", "renderPlRows", "renderEffects"]) callIf(n);
  const fx = typeof focusLayer === "function" ? focusLayer()?.fx : undefined, on = store.favFx.includes(fx);
  document.querySelectorAll('[data-act="favfx"]').forEach(star => { star.classList.toggle("on", on); star.textContent = on ? "★" : "☆"; star.title = on ? "Remove from favorite effects" : "Add to favorite effects"; });
  if ($("#fxdlg")?.open) callIf("renderFxDialog");
}
// Per-browser conveniences (where you were in a list); fine to lose.
const ui = (() => { let d = {}; try { d = JSON.parse(localStorage.getItem("glowsmithUI") || "{}"); } catch {} return d; })();
function saveUi() { try { localStorage.setItem("glowsmithUI", JSON.stringify(ui)); } catch {} }
// Animated previews: on by default; Settings → Appearance (and the studio's Animate boxes) set it
// for this browser. Same key as js/theme.js getAnimatePreviews().
function animPref() { let v = null; try { v = localStorage.getItem("glowsmith:animate"); } catch {} return v === "on" ? true : v === "off" ? false : !matchMedia("(prefers-reduced-motion: reduce)").matches; }
function setAnimPref(on) { try { localStorage.setItem("glowsmith:animate", on ? "on" : "off"); } catch {} }

// ---------- how the lights really show colors ----------
// WLED gamma-corrects colors before driving the LEDs (cfg light.gc.col, 2.8
// here), and its live view shows that corrected output — so the build strip
// applies the same curve, or e.g. orange would look far more yellow here than
// on the lights. Color pickers keep the raw values WLED stores.
let gLut = null;
function setGamma(g) { gLut = g > 1 ? Array.from({ length: 256 }, (_, v) => Math.round(Math.pow(v / 255, g) * 255)) : null; }
const gam = c => !c || !gLut ? c : [gLut[clamp(Math.round(c[0]), 0, 255)], gLut[clamp(Math.round(c[1]), 0, 255)], gLut[clamp(Math.round(c[2]), 0, 255)]];
function renderPowerChip(info) {
  const l = info && info.leds; if (!l) return;
  $("#pwrchip").hidden = !(l.maxpwr > 0 && l.pwr >= l.maxpwr * 0.95);
  $("#pwrchip").title = `The controller's power limiter (${(l.maxpwr / 1000).toFixed(1)} A) is dimming the lights to stay under budget (drawing ${(l.pwr / 1000).toFixed(1)} A). Bright, white-heavy builds look dimmer on the real lights than on these strips.`;
}
function status(msg, err) {
  const s = $("#status"); s.textContent = msg; s.classList.toggle("err", !!err); s.title = msg;
  if (err && window.studioToast) window.studioToast(msg, { kind: "error" });   // errors also pop up (shell toasts)
}

// ---------- effect metadata (WLED's fxdata strings) ----------
const DEF_SL = ["Speed", "Intensity", "Custom 1", "Custom 2", "Custom 3"], SL_KEYS = ["sx", "ix", "c1", "c2", "c3"];
const DEF_OP = ["Option 1", "Option 2", "Option 3"], DEF_COL = ["Primary", "Background", "Third"];
function meta(fx) {
  const s = FXM[fx] ?? "";
  if (s === "") return { sliders: [], opts: [], colors: ["Color"], pal: false };
  const p = s.split(";"), sl = (p[0] || "").split(",");
  const sliders = [], opts = [], colors = [];
  for (let k = 0; k < 5; k++) if (sl[k]) sliders.push({ key: SL_KEYS[k], label: sl[k] === "!" ? DEF_SL[k] : sl[k], max: k === 4 ? 31 : 255 });
  for (let k = 5; k < 8; k++) if (sl[k]) opts.push({ key: "o" + (k - 4), label: sl[k] === "!" ? DEF_OP[k - 5] : sl[k] });
  const cp = p[1] === undefined ? "!,!,!" : p[1];
  cp.split(",").forEach((c, i) => { if (c && i < 3) colors[i] = c === "!" ? DEF_COL[i] : c; });
  return { sliders, opts, colors, pal: p[2] === undefined ? true : p[2] !== "" };
}
const fxName = i => FX[i] ?? "Effect " + i;
// Where an effect gets its colors, from WLED's fxdata (colors ; palette parts):
//   "yours"   uses the layer's color pickers
//   "palette" ignores the pickers and draws from the palette — with Default
//             that's WLED's rainbow-ish Party palette. The "* Color 1" /
//             "* Colors 1&2" / "* Colors Only" palettes are made from the
//             layer's colors, so the studio switches to one of those.
//   "fixed"   has built-in colors that can't be changed
function colorMode(fx) {
  const s = FXM[fx]; if (s === undefined || s === "") return "yours";
  const p = s.split(";"), cols = p.length > 1 ? p[1] : "!,!,!", palp = p.length > 2 ? p[2] : "!";
  if (cols.replace(/,/g, "").trim()) return "yours";
  return palp ? "palette" : "fixed";
}
const MODE_TAG = { fixed: "🔒" };   // effect picker marker for effects that ignore your colors (tooltip explains)
// The colors built-in-color effects actually use (from WLED's effect code):
// most cycle through every hue; a few use fire or aurora colors.
const RAINBOW_CSS = "linear-gradient(90deg,#f00,#ff8000,#ff0,#0f0,#0ff,#00f,#8000ff,#f0f,#f00)";
const FIXED_CSS = {
  "Noisefire": "linear-gradient(90deg,#000,#a00000,#ff3000,#ffa000,#ffff80)",
  "Sun Radiation": "linear-gradient(90deg,#a00000,#ff3000,#ffa000,#ffff80,#fff)",
  "Polar Lights": "linear-gradient(90deg,#002010,#00ff60,#00c0a0,#4000ff,#a000ff)",
};
const fixedCss = fx => FIXED_CSS[fxName(fx)] || RAINBOW_CSS;
const MODE_TIP = {
  yours: "Uses the colors you pick",
  palette: "Draws its colors from a palette, not your color pickers. The Forge sets it to a palette made from your colors; you can switch back to the effect's own colors",
  fixed: "Has its own built-in colors; your colors aren't used",
};
const palId = name => PAL.indexOf(name);
const MYPALS = () => ["* Color 1", "* Colors 1&2", "* Color Gradient", "* Colors Only"].map(palId).filter(i => i > 0);
const isBlack = c => !c || (c[0] | c[1] | c[2]) === 0;
// The palette that makes a "palette colors" effect use this layer's colors
function myColorsPal(s) {
  if (s.kind === "pattern") return palId("* Color 1");      // a pattern: each color on its own
  const n = isBlack(s.col[2]) ? (isBlack(s.col[1]) ? 1 : 2) : 3;
  return palId(n === 1 ? "* Color 1" : n === 2 ? "* Colors 1&2" : "* Colors Only");
}
// The palette WLED's own UI would give the effect (fxdata default, e.g. Pacifica → Ocean)
function fxDefaultPal(fx) { const m = /(?:^|,)pal=(\d+)/.exec((FXM[fx] || "").split(";")[4] || ""); return m ? +m[1] : 0; }
// How WLED's effects treat a pattern (each pattern color runs the effect on its own; measured
// with the WLED engine, a 3-color pattern, every 1D effect). Most keep each color as it is.
// These keep them only with a palette of that one color (with Default they bring in other colors):
const PAT_ONE_PAL = new Set(["Blink Rainbow", "Chase Rainbow", "Dancing Shadows", "Dissolve Rnd", "Glitter", "PS 1D Balance", "PS Chase",
  "PS Dancing Shadows", "PS DripDrop", "PS Fire 1D", "PS Pinball", "PS Spray 1D", "Ripple", "Sinelon Rainbow", "Theater Rainbow", "Twinklecat", "Twinklefox"]);
// These can't show a pattern: they bring their own colors, or their only motion is a change of color
// (with the pattern's colors they stand still):
const PAT_NO = new Set(["Aurora", "Chase Flash Rnd", "Chase Random", "Colorful", "Colorloop", "Copy Segment", "Dynamic", "Fill Noise", "Fire 2012", "Fireworks 1D",
  "Fireworks Starburst", "Flow", "Flow Stripe", "Image", "Noise 1", "Noise 4", "Noise Pal", "PacMan", "Palette", "Pride 2015", "PS Fireworks 1D", "PS Hourglass", "PS Sparkler",
  "PS Starburst", "Rainbow", "Rainbow Runner", "Random Colors", "Slow Transition", "Stream", "Stream 2", "Strobe Rainbow", "Sunrise", "Sweep Random", "Traffic Light",
  "TV Simulator", "Washing Machine", "Wipe Random"]);
const patternNo = fx => colorMode(fx) === "fixed" || PAT_NO.has(fxName(fx)) || is2D(fx);
// After an effect change: keep the layer in its own colors where the effect allows it.
function adaptColors(s) {
  if (s.kind === "pattern") {          // a pattern: each color on its own
    const one = palId("* Color 1"), mine = s.pal === 0 || MYPALS().includes(s.pal);
    if (colorMode(s.fx) === "palette" ? mine : PAT_ONE_PAL.has(fxName(s.fx))) { if (one > 0) s.pal = one; }
    else if (MYPALS().includes(s.pal)) s.pal = 0;      // Default: the effect draws its background from it (dark)
    return;
  }
  if (colorMode(s.fx) === "palette" && s.pal === 0) { const p = myColorsPal(s); if (p > 0) s.pal = p; }
}
let EFFECTS = [];   // [name, id], Solid first then A–Z
// Effect groups for the picker. 2D and music-reactive come from WLED's own
// fxdata flags; the rest are sorted by name.
const FX_CATS = [
  ["fav", "★ Favorites"], ["all", "All effects"], ["static", "Still & solid"], ["twinkle", "Twinkle & sparkle"],
  ["chase", "Chase & running"], ["rainbow", "Rainbow & color cycles"], ["pulse", "Blink, pulse & fade"],
  ["wipe", "Wipes, scans & sweeps"], ["fire", "Fire, water & nature"], ["burst", "Fireworks & bursts"],
  ["noise", "Noise & plasma"], ["other", "Other"], ["audio", "Music-reactive (needs a mic)"], ["2d", "2D (matrix panels)"],
];
const CAT_RULES = [
  ["burst", /firework|starburst|ripple|lightning|rain\b|drip|bouncing|popcorn|exploding/],
  ["twinkle", /twinkle|sparkle|glitter|fairy|dissolve|colortwinkle|spots|pixels|matripix|halloween eyes/],
  ["fire", /fire|candle|lava|lake|pacifica|aurora|ocean|sunrise|sun radiation|polar/],
  ["rainbow", /rainbow|colorloop|pride|palette|colorwaves|colorful|blends|flow|phased|bpm|juggle|stream|dynamic/],
  ["chase", /chase|running|theater|railway|tetrix|loading|comet|meteor|lighthouse|two dots|traffic|android|dancing|chunchun|ghost|washing|crazy|spaceship|oscillate|sinelon|icu|rolling|saw/],
  ["wipe", /wipe|sweep|scan|gradient|percent/],
  ["pulse", /blink|strobe|breathe|fade|heartbeat|random colors|tv simulator/],
  ["noise", /noise|plasma|perlin|blobs|lissajous|drift|soap|octopus|distortion|waving|metaballs|plasmoid|swirl|julia|tartan|sine/],
  ["static", /^solid/],
];
// Effects made only for 2D matrix panels (WLED's fxdata flags have "2" but not "1"):
// on a plain strip they show one row of the 2D picture, or nothing much.
function is2D(i) { const flags = (FXM[i] || "").split(";")[3] || ""; return flags.includes("2") && !flags.includes("1"); }
const TAG_2D = `<span class="tag d2" title="2D only: made for matrix panels. On a strip of lights it shows just one line of the picture">2D</span>`;
function fxCat(i) {
  const n = (FX[i] || "").toLowerCase(), flags = (FXM[i] || "").split(";")[3] || "";
  if (is2D(i)) return "2d";
  if (/[vf]/.test(flags)) return "audio";
  for (const [c, re] of CAT_RULES) if (re.test(n)) return c;
  return "other";
}

