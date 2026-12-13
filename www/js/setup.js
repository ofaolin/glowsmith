// First-run setup wizard (setup.html): Welcome → Controllers → Smart outlets →
// Other lights & devices (Home Assistant, optional) → Location → Holidays → Teams → Done. Everything is saved on the server as you
// go (controllers, Home Assistant, location and settings.colorSets right away;
// the current step in settings.setupStep), so a reload carries on where it was.
// The last step sets settings.onboarded. ?step=<id> opens a step directly.
import { api } from "./api.js";
import { icon, esc, h, toast, withBusy, debounce, fmt, confirmDialog } from "./ui.js";
import { subscribe } from "./sse.js";
import { openControllerDialog } from "./controller-dialog.js";
import { openDeviceDialog, loadHaEntities, haCallout, entityLine } from "./device-dialog.js";
import { findGroups, deviceIcon, capIcons } from "./device-util.js";
import { holidayPicker, teamPicker, saveColorSets } from "./colorset-picker.js";
import { resolve, team, holidaysInOrder } from "./colorsets/index.js";
import { sunTimes } from "./sun.js";

const STEPS = [
  { id: "welcome", label: "Welcome" },
  { id: "controllers", label: "Controllers" },
  { id: "outlets", label: "Smart outlets" },
  { id: "devices", label: "Other devices" },
  { id: "location", label: "Location" },
  { id: "holidays", label: "Holidays" },
  { id: "teams", label: "Teams" },
  { id: "done", label: "Done" },
];
const idx = id => Math.max(0, STEPS.findIndex(s => s.id === id));

let settings = null, controllers = [], statuses = {}, cs = { holidays: [], teams: [] }, cur = 0, entities = null, found = null;
let devices = [], haList = null;

/* ------------------------------------------------------------ frame */
document.body.innerHTML = `
  <a class="skip-link" href="#setup-main">Skip to content</a>
  <header class="setup-head"><div class="setup-head-inner">
    <a class="brand" href="index.html" aria-label="Glowsmith for WLED, dashboard"><img class="brand-mark" src="anvil.svg" alt="" width="36" height="24">
      <span class="brand-word"><b><span>GLOW</span>SMITH</b><small>for WLED</small></span></a>
    <span class="px-label brand-tag">Setup</span><span class="spacer"></span>
    <a class="btn btn-sm btn-ghost" href="index.html" data-exit>${icon("x")}<span>Exit setup</span></a>
  </div></header>
  <main class="setup-main" id="setup-main" tabindex="-1">
    <ol class="setup-steps" aria-label="Setup steps" style="--steps:${STEPS.length}">${STEPS.map((s, i) => `<li class="setup-step" data-i="${i}">
      <button type="button" data-go="${i}"><span class="bar"></span><span class="lbl"><b>${i + 1}</b>${esc(s.label)}</span></button></li>`).join("")}</ol>
    <div class="setup-progress-sm" aria-hidden="true"><div class="row"><span data-sm-label></span><span data-sm-n></span></div><div class="pips">${STEPS.map(() => "<i></i>").join("")}</div></div>
    <section class="card setup-card" aria-live="off">
      <div class="setup-body" data-body><div class="sk-line lg" style="width:30%"></div><div class="sk-line" style="width:60%"></div><div class="sk-block"></div></div>
      <div class="setup-foot">
        <button class="btn btn-subtle" type="button" data-back>${icon("chevron-left")}<span>Back</span></button>
        <span class="spacer"></span><span class="saved" data-saved aria-live="polite"></span>
        <button class="btn btn-ghost" type="button" data-skip>Skip</button>
        <button class="btn btn-primary" type="button" data-next><span>Next</span>${icon("chevron-right")}</button>
      </div>
    </section>
  </main>`;
const $ = s => document.querySelector(s);
const body = $("[data-body]");

/* ------------------------------------------------------------ saving */
let savedTimer = 0;
function showSaved(state = "ok", text) {
  const el = $("[data-saved]"); clearTimeout(savedTimer);
  el.innerHTML = state === "saving" ? `<span class="spinner" style="width:10px;height:10px"></span>Saving…`
    : state === "error" ? `<span class="status-dot" data-state="error"></span>${esc(text || "Couldn't save")}`
    : `<span class="status-dot" data-state="online"></span>Saved`;
  if (state === "ok") savedTimer = setTimeout(() => { el.textContent = ""; }, 2500);
}
let csSaving = Promise.resolve();
const saveCsNow = () => (csSaving = csSaving.then(async () => {
  showSaved("saving");
  try { const r = await saveColorSets(cs); settings.colorSets = r.colorSets; showSaved(); }
  catch (e) { showSaved("error", "Couldn't save: " + e.message); }
}));
const saveCs = debounce(saveCsNow, 400);
const saveStep = id => api.settings.put({ setupStep: id }).then(r => { settings.setupStep = r.setupStep; }).catch(() => {});

/* ------------------------------------------------------------ navigation */
function go(i, { save = true, focus = true } = {}) {
  cur = Math.min(Math.max(0, i), STEPS.length - 1);
  const step = STEPS[cur];
  const u = new URL(location.href); u.searchParams.set("step", step.id); history.replaceState(null, "", u);
  if (save && step.id !== "done") saveStep(step.id);
  document.title = `${step.label} · Setup · Glowsmith`;
  document.querySelectorAll(".setup-step").forEach((li, k) => {
    li.dataset.state = k < cur ? "done" : k === cur ? "current" : "todo";
    li.querySelector("button").setAttribute("aria-current", k === cur ? "step" : "false");
    li.querySelector("button").setAttribute("aria-label", `Step ${k + 1}: ${STEPS[k].label}${k < cur ? " (done)" : ""}`);
  });
  document.querySelectorAll(".setup-progress-sm .pips i").forEach((p, k) => { p.className = k < cur ? "done" : k === cur ? "cur" : ""; });
  $("[data-sm-label]").innerHTML = `<b>${esc(step.label)}</b>`;
  $("[data-sm-n]").textContent = `Step ${cur + 1} of ${STEPS.length}`;
  RENDER[step.id]();
  if (focus) body.querySelector("h1")?.focus({ preventScroll: true });
  scrollTo({ top: 0 });
}
function foot({ back = cur > 0, skip = null, next = "Continue", nextDisabled = false, nextIcon = "chevron-right" } = {}) {
  $("[data-back]").hidden = !back;
  $("[data-skip]").hidden = !skip; if (skip) $("[data-skip]").textContent = skip;
  const n = $("[data-next]"); n.hidden = !next; n.disabled = !!nextDisabled;
  n.innerHTML = `<span>${esc(next || "")}</span>${nextIcon ? icon(nextIcon) : ""}`;
}
let onNext = null;
$("[data-back]").onclick = () => go(cur - 1);
$("[data-skip]").onclick = () => go(cur + 1);
$("[data-next]").onclick = async e => {
  if (onNext) { const ok = await withBusy(e.currentTarget, onNext()); if (ok === false) return; }
  go(cur + 1);
};
document.querySelector(".setup-steps").addEventListener("click", e => { const b = e.target.closest("[data-go]"); if (b) go(+b.dataset.go); });

const title = (eyebrow, t, lead) => `<div class="setup-title"><span class="px-label">${esc(eyebrow)}</span><h1 tabindex="-1">${esc(t)}</h1>${lead ? `<p>${lead}</p>` : ""}</div>`;
const eyebrow = () => `Step ${cur + 1} of ${STEPS.length}`;

/* ------------------------------------------------------------ steps */
const RENDER = {
  welcome() {
    onNext = null;
    body.innerHTML = `<div class="setup-hero">
      <div class="stack gap-5">
        ${title("Welcome", "Let's set up your lights", "A few quick steps and Glowsmith is ready: your controllers, the smart plugs that power them, where you live for sunset schedules, and the colors you want at hand for holidays and game days.")}
        <ul class="setup-list">
          <li><span class="ic">${icon("controller")}</span><div><b>Controllers</b><span>Find your WLED controllers or add them by address.</span></div></li>
          <li><span class="ic">${icon("plug")}</span><div><b>Smart outlets &amp; other lights</b><span>Optional: Home Assistant switches the power, and its Govee or Hue lights, plugs and fans join the dashboard.</span></div></li>
          <li><span class="ic">${icon("sunset")}</span><div><b>Location</b><span>So schedules can follow sunrise and sunset.</span></div></li>
          <li><span class="ic">${icon("palette")}</span><div><b>Holidays &amp; teams</b><span>Pick the color sets you want in the Forge.</span></div></li>
        </ul>
        <p class="small dim">Takes about three minutes. Everything is saved as you go, and you can change it all later in Settings.</p>
      </div>
      <div class="setup-hero-art" aria-hidden="true">${heroArt()}</div></div>`;
    foot({ back: false, next: "Get started" });
  },

  controllers() {
    onNext = null;
    body.innerHTML = `${title(eyebrow(), "Add your controllers", "Every WLED controller in the house: the roofline, the tree, the windows… You can add more any time.")}
      <div class="setup-two">
        <section class="setup-sec" aria-labelledby="sc-net">
          <div class="row" style="min-height:32px"><h2 id="sc-net" class="grow" style="font-size:var(--fs-lg)">On your network</h2>
            <button class="btn btn-sm btn-ghost" type="button" data-rescan>${icon("refresh")}<span>Search again</span></button></div>
          <div class="list" data-found aria-live="polite"></div>
          <button class="btn" type="button" data-add-addr>${icon("plus")}<span>Add by address</span></button>
        </section>
        <section class="setup-sec" aria-labelledby="sc-mine">
          <div class="row" style="min-height:32px"><h2 id="sc-mine" style="font-size:var(--fs-lg)">Your controllers <span class="badge" data-ctl-n></span></h2></div>
          <div data-mine></div>
        </section>
      </div>`;
    body.querySelector("[data-add-addr]").onclick = () => openControllerDialog({ onSaved: c => { added(c); } });
    body.querySelector("[data-rescan]").onclick = e => withBusy(e.currentTarget, scan(true));
    body.querySelector("[data-found]").addEventListener("click", e => {
      const b = e.target.closest("[data-pick]"); if (!b) return;
      openControllerDialog({ host: b.dataset.pick, name: b.dataset.name, onSaved: c => added(c) });
    });
    body.querySelector("[data-mine]").addEventListener("click", async e => {
      const row = e.target.closest("[data-id]"); if (!row) return;
      const c = controllers.find(x => x.id === row.dataset.id); if (!c) return;
      if (e.target.closest("[data-edit]")) openControllerDialog({ controller: c, onSaved: () => loadControllers().then(renderMine) });
      if (e.target.closest("[data-del]")) {
        if (!(await confirmDialog({ title: `Remove ${c.name}?`, message: "Glowsmith stops managing it. The controller itself is not changed.", confirmLabel: "Remove", danger: true }))) return;
        try { await api.controllers.remove(c.id); await loadControllers(); renderMine(); renderFound(); } catch (err) { toast(err.message, { kind: "error" }); }
      }
    });
    renderMine(); scan(false);
  },

  outlets() {
    onNext = null;
    const ha = settings.ha;
    body.innerHTML = `${title(eyebrow(), "Smart outlets", "If a controller is plugged into a smart plug in Home Assistant, Glowsmith can switch the plug on before it uses the lights and off after, so “off at 11 pm” really cuts the power. Optional.")}
      <section class="setup-sec" aria-labelledby="so-ha">
        <h2 id="so-ha">Home Assistant</h2>
        <form class="card card-pad stack gap-4" data-ha novalidate>
          <div class="form-grid">
            <div class="field"><label class="field-label" for="su-ha-url">URL</label><input id="su-ha-url" class="input" type="url" placeholder="http://homeassistant.local:8123" autocomplete="off" spellcheck="false" value="${esc(ha?.url || "")}"></div>
            <div class="field"><label class="field-label" for="su-ha-token">Long-lived access token</label>
              <input id="su-ha-token" class="input" type="password" autocomplete="new-password" spellcheck="false" placeholder="${ha?.tokenSet ? "•••••••• saved (type to replace)" : "Paste the token"}">
              <div class="field-hint">In Home Assistant: your profile → Security → Long-lived access tokens. It stays on your server.</div></div>
          </div>
          <div data-ha-result aria-live="polite"></div>
          <div class="row wrap"><button class="btn btn-primary" type="submit">${icon("link")}<span>Connect &amp; test</span></button></div>
        </form>
      </section>
      <section class="setup-sec" aria-labelledby="so-pick" data-pick-sec>
        <h2 id="so-pick">Which outlet powers each controller?</h2>
        <div data-outlets></div>
      </section>`;
    body.querySelector("[data-ha]").addEventListener("submit", async e => {
      e.preventDefault();
      const url = $("#su-ha-url").value.trim(), token = $("#su-ha-token").value.trim();
      const out = body.querySelector("[data-ha-result]");
      if (!/^https?:\/\/\S+$/.test(url)) { $("#su-ha-url").setAttribute("aria-invalid", "true"); out.innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>The URL should start with http:// or https://</div></div>`; return; }
      if (!token && !settings.ha?.tokenSet) { $("#su-ha-token").setAttribute("aria-invalid", "true"); out.innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>Paste a long-lived access token.</div></div>`; return; }
      $("#su-ha-url").removeAttribute("aria-invalid"); $("#su-ha-token").removeAttribute("aria-invalid");
      await withBusy(e.submitter, async () => {
        try {
          const haBody = { url }; if (token) haBody.token = token;
          settings = await api.settings.put({ ha: haBody });
          $("#su-ha-token").value = ""; $("#su-ha-token").placeholder = "•••••••• saved (type to replace)";
          await testHa();
        } catch (err) { out.innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>Couldn't save: ${esc(err.message)}</div></div>`; }
      });
    });
    renderOutlets();
    if (ha?.url && ha.tokenSet) testHa();
    foot({ skip: ha?.tokenSet ? null : "Skip", next: "Continue" });
  },

  devices() {
    onNext = null;
    body.innerHTML = `${title(eyebrow(), "Other lights & devices", "Govee or Hue lights, smart strips, plugs, fans: anything Home Assistant switches can sit on the dashboard next to your WLED lights and run on the same schedules. Optional.")}
      <div class="setup-two">
        <section class="setup-sec" aria-labelledby="sv-ha">
          <div class="row" style="min-height:32px"><h2 id="sv-ha" class="grow" style="font-size:var(--fs-lg)">In Home Assistant</h2>
            <button class="btn btn-sm btn-ghost" type="button" data-browse hidden>${icon("search")}<span>Browse all</span></button></div>
          <div data-ha-list aria-live="polite"><div class="list"><div class="list-item"><div class="sk-circle" style="width:28px;height:28px"></div><div class="list-item-main"><div class="sk-line" style="width:40%"></div><div class="sk-line" style="width:25%;margin-top:6px"></div></div></div></div></div>
        </section>
        <section class="setup-sec" aria-labelledby="sv-mine">
          <div class="row" style="min-height:32px"><h2 id="sv-mine" style="font-size:var(--fs-lg)">On your dashboard <span class="badge" data-dev-n></span></h2></div>
          <div data-dev-mine></div>
        </section>
      </div>`;
    const reload = () => loadDevicesStep().then(() => { if (STEPS[cur].id === "devices") { renderDevMine(); renderHaList(); } });
    const add = pre => openDeviceDialog({ entities: pre?.entities, name: pre?.name, haHref: "setup.html?step=outlets", onSaved: reload });
    body.querySelector("[data-browse]").onclick = () => add();
    body.querySelector("[data-ha-list]").addEventListener("click", e => {
      if (e.target.closest("[data-ha-link]")) { e.preventDefault(); go(idx("outlets")); return; }
      const b = e.target.closest("[data-add-ents]"); if (!b) return;
      add({ entities: b.dataset.addEnts.split(","), name: b.dataset.name });
    });
    body.querySelector("[data-dev-mine]").addEventListener("click", async e => {
      const row = e.target.closest("[data-id]"); if (!row) return;
      const d = devices.find(x => x.id === row.dataset.id); if (!d) return;
      if (e.target.closest("[data-edit]")) openDeviceDialog({ device: d, onSaved: reload });
      if (e.target.closest("[data-del]")) {
        if (!(await confirmDialog({ title: `Remove ${d.name}?`, message: "It leaves the dashboard. Nothing changes in Home Assistant.", confirmLabel: "Remove", danger: true }))) return;
        try { await api.devices.remove(d.id); reload(); } catch (err) { toast(err.message, { kind: "error" }); }
      }
    });
    renderDevMine(); reload();
    foot({ skip: "Skip", next: "Continue" });
  },

  location() {
    const loc = settings.location;
    body.innerHTML = `${title(eyebrow(), "Where are your lights?", "Schedules can turn the lights on at sunset and off at sunrise. For that Glowsmith needs your rough location. It stays on your server.")}
      <form class="card card-pad stack gap-4" data-loc novalidate>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="su-lat">Latitude</label><input id="su-lat" class="input" inputmode="decimal" placeholder="40.7608" value="${loc ? loc.lat : ""}"></div>
          <div class="field"><label class="field-label" for="su-lon">Longitude</label><input id="su-lon" class="input" inputmode="decimal" placeholder="-111.8910" value="${loc ? loc.lon : ""}"></div>
        </div>
        <div class="row wrap"><button class="btn" type="button" data-geo>${icon("pin")}<span>Use my location</span></button>
          <span class="small dim">or copy the coordinates from a map app.</span></div>
        <div data-sun></div>
        <p class="field-error" data-loc-err role="alert" hidden></p>
      </form>`;
    const readLoc = () => {
      const a = $("#su-lat").value.trim(), b = $("#su-lon").value.trim();
      if (!a && !b) return null;
      const lat = parseFloat(a), lon = parseFloat(b);
      if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return undefined;
      return { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4 };
    };
    const renderSun = () => {
      const l = readLoc(), box = body.querySelector("[data-sun]");
      if (!l) { box.innerHTML = l === null ? `<div class="callout">${icon("info")}<div>Without a location, schedules that follow sunrise or sunset won't run. Fixed-time schedules work either way.</div></div>` : ""; return; }
      const d = new Date(), t = sunTimes(d.getFullYear(), d.getMonth() + 1, d.getDate(), l.lat, l.lon);
      box.innerHTML = `<div class="sun-today">
        <div class="sun-box">${icon("sunrise", { size: 32 })}<div><span>Sunrise today</span><b>${t.sunrise ? esc(fmt.time(t.sunrise)) : "—"}</b></div></div>
        <div class="sun-box">${icon("sunset", { size: 32 })}<div><span>Sunset today</span><b>${t.sunset ? esc(fmt.time(t.sunset)) : "—"}</b></div></div></div>`;
    };
    ["#su-lat", "#su-lon"].forEach(s => $(s).addEventListener("input", () => { body.querySelector("[data-loc-err]").hidden = true; renderSun(); }));
    body.querySelector("[data-loc]").addEventListener("submit", e => { e.preventDefault(); $("[data-next]").click(); });
    body.querySelector("[data-geo]").onclick = e => {
      const b = e.currentTarget;
      if (!navigator.geolocation) return toast("This browser can't share its location", { kind: "error" });
      if (!isSecureContext) return toast("Browsers only share location over https or localhost. Type the coordinates instead (find them in a map app).", { kind: "warn", timeout: 9000 });
      b.setAttribute("aria-busy", "true"); b.disabled = true;
      navigator.geolocation.getCurrentPosition(p => {
        b.removeAttribute("aria-busy"); b.disabled = false;
        $("#su-lat").value = p.coords.latitude.toFixed(4); $("#su-lon").value = p.coords.longitude.toFixed(4); renderSun();
      }, err => {
        b.removeAttribute("aria-busy"); b.disabled = false;
        toast(err.code === 1 ? "Location permission was denied" : "Couldn't get your location: " + err.message, { kind: "error" });
      }, { timeout: 15000, maximumAge: 600000 });
    };
    renderSun();
    onNext = async () => {
      const l = readLoc(), err = body.querySelector("[data-loc-err]");
      if (l === undefined) { err.textContent = "Latitude must be between -90 and 90, longitude between -180 and 180."; err.hidden = false; return false; }
      const same = JSON.stringify(l) === JSON.stringify(settings.location ?? null);
      if (!same) {
        try { showSaved("saving"); settings = await api.settings.put({ location: l }); showSaved(); }
        catch (e) { err.textContent = "Couldn't save: " + e.message; err.hidden = false; showSaved("error"); return false; }
      }
      return true;
    };
    foot({ skip: loc ? null : "Skip", next: "Continue" });
  },

  holidays() {
    onNext = async () => { await saveCsNow(); return true; };
    body.innerHTML = `${title(eyebrow(), "Which holidays do you decorate for?", "Each one adds ready-made color sets to the Forge's pattern builder, listed with the next holiday first. The common US holidays are picked; add or remove whatever you like.")}<div data-picker></div>`;
    holidayPicker(body.querySelector("[data-picker]"), { selected: cs.holidays, onChange: ids => { cs.holidays = ids; saveCs(); } });
    foot({ next: "Continue" });
  },

  teams() {
    onNext = async () => { await saveCsNow(); return true; };
    body.innerHTML = `${title(eyebrow(), "Cheer for your teams", "Add your favorite teams and their colors show up in the Forge, ready for game day. Search by team, city or league: NFL, NBA, WNBA, MLB, NHL, MLS, NWSL, college and football clubs.")}<div data-picker></div>`;
    teamPicker(body.querySelector("[data-picker]"), { selected: cs.teams, onChange: ids => { cs.teams = ids; saveCs(); } });
    foot({ skip: cs.teams.length ? null : "Skip", next: "Continue" });
  },

  done() {
    onNext = null;
    finish();
    const outlets = controllers.filter(c => c.outlet).length;
    const hs = holidaysInOrder(cs.holidays, new Date()), ts = cs.teams.map(team).filter(Boolean);
    const first = controllers[0];
    const tile = (label, value, sub, ok) => `<div class="setup-sum ${ok ? "is-ok" : "is-skip"}"><span class="px-label">${esc(label)}</span><b>${value}</b><span>${sub}</span></div>`;
    body.innerHTML = `${title("All set", "Glowsmith is ready", "Here's what you set up. Change any of it later in Settings.")}
      <div class="setup-summary" data-summary>
        ${tile("Controllers", controllers.length, controllers.length ? esc(controllers.map(c => c.name).join(", ")) : "None yet: add one from the dashboard", controllers.length)}
        ${tile("Outlets", outlets, settings.ha?.tokenSet ? (outlets ? "Switched by Home Assistant" : "Home Assistant connected") : "Skipped", outlets)}
        ${tile("Devices", devices.length, devices.length ? esc(devices.slice(0, 3).map(d => d.name).join(", ")) + (devices.length > 3 ? ` +${devices.length - 3}` : "") : settings.ha?.tokenSet ? "None" : "Skipped", devices.length)}
        ${tile("Location", settings.location ? "Set" : "—", settings.location ? `${settings.location.lat}, ${settings.location.lon}` : "Sunset schedules won't run", !!settings.location)}
        ${tile("Holidays", hs.length, hs.length ? esc(hs.slice(0, 3).map(x => x.name).join(", ")) + (hs.length > 3 ? ` +${hs.length - 3}` : "") : "None", hs.length)}
        ${tile("Teams", ts.length, ts.length ? esc(ts.slice(0, 3).map(t => t.full).join(", ")) + (ts.length > 3 ? ` +${ts.length - 3}` : "") : "None", ts.length)}
      </div>
      <section class="setup-sec" aria-labelledby="sd-next"><h2 id="sd-next">What's next</h2>
        <div class="setup-next">
          ${first ? `<a href="studio.html?c=${encodeURIComponent(first.id)}" data-link="studio"><span class="ic">${icon("palette", { size: 24 })}</span><span><b>Open the Forge</b><span>Build a scene for ${esc(first.name)}</span></span></a>`
            : `<a href="index.html" data-link="dashboard-add"><span class="ic">${icon("controller", { size: 24 })}</span><span><b>Add a controller</b><span>From the dashboard</span></span></a>`}
          <a href="layout.html" data-link="layouts"><span class="ic">${icon("layout", { size: 24 })}</span><span><b>Draw your layout</b><span>Trace the roofline over a photo</span></span></a>
          <a href="schedules.html" data-link="schedules"><span class="ic">${icon("clock", { size: 24 })}</span><span><b>Make a schedule</b><span>On at sunset, off at bedtime</span></span></a>
        </div></section>`;
    foot({ next: "Go to the dashboard", nextIcon: "house" });
    onNext = async () => { await finishing; location.href = "index.html"; return false; };
  },
};

let finishing = Promise.resolve();
function finish() {
  finishing = (async () => {
    try {
      await csSaving;
      settings = await api.settings.put({ onboarded: true, setupStep: null, colorSets: { holidays: cs.holidays, teams: cs.teams } });
      showSaved();
    } catch (e) { showSaved("error", "Couldn't save: " + e.message); }
  })();
  return finishing;
}

/* ------------------------------------------------------------ controllers step */
async function loadControllers() {
  const [c, s] = await Promise.all([api.controllers.list(), api.status().catch(() => ({}))]);
  controllers = c.controllers.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); statuses = s || {};
}
function added(c) { loadControllers().then(() => { if (STEPS[cur].id === "controllers") { renderMine(); renderFound(); } }); }
function ctlState(c) {
  const s = statuses[c.id];
  if (!s) return `<span class="status-dot" data-state="unknown"></span>Checking…`;
  if (s.online) return `<span class="status-dot" data-state="online"></span>Online${s.info?.leds?.count ? ` · ${s.info.leds.count} LEDs` : ""}`;
  return `<span class="status-dot" data-state="offline"></span>Not answering`;
}
function renderMine() {
  const box = body.querySelector("[data-mine]"); if (!box) return;
  body.querySelector("[data-ctl-n]").textContent = controllers.length;
  box.innerHTML = controllers.length ? `<div class="list">${controllers.map(c => `<div class="setup-ctl" data-id="${esc(c.id)}">
      <span class="swatch" style="background:${esc(c.color)}"></span>
      <div class="setup-ctl-main"><b>${esc(c.name)}</b><span><span class="mono">${esc(c.host)}</span><span class="faint">·</span>${ctlState(c)}</span></div>
      <button class="icon-btn icon-btn-sm ghost" type="button" data-edit aria-label="Edit ${esc(c.name)}">${icon("edit")}</button>
      <button class="icon-btn icon-btn-sm ghost btn-danger" type="button" data-del aria-label="Remove ${esc(c.name)}">${icon("trash")}</button></div>`).join("")}</div>`
    : `<div class="empty compact"><div class="empty-art">${icon("controller", { size: 48 })}</div><div class="empty-text">No controllers yet. Pick one found on your network, or add it by its address.</div></div>`;
  foot(controllers.length ? { next: "Continue" } : { skip: "Skip for now", next: "Continue", nextDisabled: true });
}
async function scan(force) {
  const box = body.querySelector("[data-found]"); if (!box) return;
  if (found && !force) return renderFound();
  box.innerHTML = `<div class="list-item"><div class="sk-circle" style="width:28px;height:28px"></div><div class="list-item-main"><div class="sk-line" style="width:40%"></div><div class="sk-line" style="width:25%;margin-top:6px"></div></div></div>
    <div class="list-item dim small"><span class="spinner"></span><span>Looking for WLED controllers…</span></div>`;
  try { found = (await api.discover()).found; } catch (e) { found = null; box.innerHTML = `<div class="list-item small"><span class="bad">${icon("warning")}</span><span class="grow">Couldn't search: ${esc(e.message)}</span></div>`; return; }
  renderFound();
}
function renderFound() {
  const box = body.querySelector("[data-found]"); if (!box || !found) return;
  const known = new Set(controllers.map(c => c.host)), fresh = found.filter(f => !known.has(f.host));
  box.innerHTML = fresh.map(f => `<button type="button" class="list-item" data-pick="${esc(f.host)}" data-name="${esc(f.name || "")}">
      <span class="center" style="width:28px;height:28px;border-radius:6px;background:var(--panel-3);color:var(--accent)">${icon("chip")}</span>
      <span class="list-item-main"><span class="list-item-title">${esc(f.name || "WLED")}</span><span class="list-item-sub mono">${esc(f.host)}</span></span>
      <span class="list-item-end btn btn-sm">${icon("plus")}<span>Add</span></span></button>`).join("")
    || `<div class="list-item dim small">${icon("info")}<span>${found.length ? "Every controller found is already added." : "None found. Finding controllers needs the server on the same network (Docker: host networking). Add them by address instead."}</span></div>`;
}

/* ------------------------------------------------------------ outlets step */
async function testHa() {
  const out = body.querySelector("[data-ha-result]"); if (!out) return;
  out.innerHTML = `<div class="callout"><span class="spinner"></span><div>Testing the connection…</div></div>`;
  let r;
  try { r = await api.ha.test(); } catch (e) { r = { ok: false, error: e.message }; }
  if (STEPS[cur].id !== "outlets") return;
  if (settings.ha) settings.ha.ok = !!r.ok;
  out.innerHTML = r.ok ? `<div class="callout callout-good">${icon("check")}<div><b>Connected</b> to Home Assistant${r.version ? " " + esc(r.version) : ""}.</div></div>`
    : `<div class="callout callout-bad">${icon("warning")}<div><b>Couldn't connect.</b> ${esc(r.error || "No answer")}</div></div>`;
  entities = null;
  if (r.ok) { try { entities = (await api.ha.entities()).entities; } catch (e) { entities = { error: e.message }; } }
  renderOutlets();
  foot({ skip: null, next: "Continue" });
}
function renderOutlets() {
  const box = body.querySelector("[data-outlets]"); if (!box) return;
  if (!controllers.length) { box.innerHTML = `<p class="small dim">Add a controller first; you can pick its outlet later in Settings.</p>`; return; }
  if (!settings.ha?.tokenSet || settings.ha.ok === false || !entities) {
    box.innerHTML = `<div class="list" aria-disabled="true">${controllers.map(c => `<div class="setup-ctl"><span class="swatch" style="background:${esc(c.color)}"></span>
      <div class="setup-ctl-main"><b>${esc(c.name)}</b><span>${c.outlet ? `${icon("plug")} ${esc(c.outlet.entity_id)}` : "No outlet"}</span></div></div>`).join("")}</div>
      <p class="small dim" style="margin-top:8px">Connect Home Assistant above to choose outlets.</p>`;
    return;
  }
  if (entities.error) { box.innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>Couldn't load entities: ${esc(entities.error)}</div></div>`; return; }
  box.innerHTML = `<div class="list">${controllers.map(c => {
    const cur = c.outlet?.entity_id || "";
    return `<div class="setup-ctl" data-id="${esc(c.id)}"><span class="swatch" style="background:${esc(c.color)}"></span>
      <div class="setup-ctl-main"><b>${esc(c.name)}</b><span class="mono">${esc(c.host)}</span></div>
      <label class="sr-only" for="out-${esc(c.id)}">Outlet for ${esc(c.name)}</label>
      <select class="select" id="out-${esc(c.id)}" data-outlet="${esc(c.id)}"><option value="">No outlet</option>
        ${entities.map(e => `<option value="${esc(e.entity_id)}"${e.entity_id === cur ? " selected" : ""}>${esc(e.name || e.entity_id)} (${esc(e.entity_id)})</option>`).join("")}
        ${cur && !entities.some(e => e.entity_id === cur) ? `<option value="${esc(cur)}" selected>${esc(cur)} (not found)</option>` : ""}</select></div>`;
  }).join("")}</div>
  <p class="small dim" style="margin-top:8px">Glowsmith waits up to 30 s for a controller to boot after switching its outlet on; change that per controller in Settings.</p>`;
  box.querySelectorAll("[data-outlet]").forEach(sel => sel.addEventListener("change", async () => {
    const c = controllers.find(x => x.id === sel.dataset.outlet);
    const outlet = sel.value ? { entity_id: sel.value, bootWaitSec: c.outlet?.bootWaitSec ?? 30, offDelaySec: c.outlet?.offDelaySec ?? 5 } : null;
    showSaved("saving");
    try { const u = await api.controllers.update(c.id, { outlet }); Object.assign(c, u); showSaved(); }
    catch (e) { showSaved("error"); toast(`${c.name}: ${e.message}`, { kind: "error" }); }
  }));
}

/* ------------------------------------------------------------ devices step */
async function loadDevicesStep() {
  const [r, d] = await Promise.all([loadHaEntities(), api.devices.list().catch(() => ({ devices }))]);
  haList = r; devices = d.devices.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}
function renderDevMine() {
  const box = body.querySelector("[data-dev-mine]"); if (!box) return;
  body.querySelector("[data-dev-n]").textContent = devices.length;
  box.innerHTML = devices.length ? `<div class="list">${devices.map(d => `<div class="setup-ctl" data-id="${esc(d.id)}">
      <span class="swatch" style="background:${esc(d.color)}"></span>
      <div class="setup-ctl-main"><b>${esc(d.name)}</b><span>${icon(deviceIcon(d))}<span class="mono">${esc(d.entities.length === 1 ? d.entities[0] : d.entities.length + " parts")}</span></span></div>
      <button class="icon-btn icon-btn-sm ghost" type="button" data-edit aria-label="Edit ${esc(d.name)}">${icon("edit")}</button>
      <button class="icon-btn icon-btn-sm ghost btn-danger" type="button" data-del aria-label="Remove ${esc(d.name)}">${icon("trash")}</button></div>`).join("")}</div>`
    : `<div class="empty compact"><div class="empty-art">${icon("bulb", { size: 48 })}</div><div class="empty-text">Nothing added yet. Pick lights, plugs or fans from Home Assistant, or skip this step.</div></div>`;
  if (STEPS[cur].id === "devices") foot({ skip: devices.length ? null : "Skip", next: "Continue" });
}
function renderHaList() {
  const box = body.querySelector("[data-ha-list]"); if (!box || !haList) return;
  body.querySelector("[data-browse]").hidden = haList.state !== "ok";
  if (haList.state !== "ok") { box.innerHTML = haCallout(haList, "setup.html?step=outlets"); box.querySelector("[data-ha-retry]")?.addEventListener("click", e => withBusy(e.currentTarget, loadDevicesStep().then(renderHaList))); return; }
  // suggestions: groups of parts first (one device each), then single entities; leave out what's
  // already on the dashboard and the outlets that power controllers
  const outlets = new Set(controllers.map(c => c.outlet?.entity_id).filter(Boolean));
  const free = haList.entities.filter(e => !e.usedBy.length && !outlets.has(e.entity_id));
  const groups = findGroups(free), grouped = new Set(groups.flatMap(g => g.entities.map(e => e.entity_id)));
  const rows = [
    ...groups.map(g => `<div class="list-item setup-ent"><span class="ent-ic" aria-hidden="true">${icon("layers")}</span>
        <span class="ent-main"><span class="ent-name">${esc(g.name)}</span><span class="ent-id">${g.entities.length} parts, added as one device</span></span>
        <span class="ent-end">${capIcons(g.entities[0])}</span>
        <button class="btn btn-sm" type="button" data-add-ents="${esc(g.entities.map(e => e.entity_id).join(","))}" data-name="${esc(g.name)}" aria-label="Add ${esc(g.name)} (${g.entities.length} parts)">${icon("plus")}<span>Add</span></button></div>`),
    ...free.filter(e => !grouped.has(e.entity_id)).map(e => `<div class="list-item setup-ent">${entityLine(e)}
        <button class="btn btn-sm" type="button" data-add-ents="${esc(e.entity_id)}" data-name="${esc(e.name || "")}" aria-label="Add ${esc(e.name || e.entity_id)}">${icon("plus")}<span>Add</span></button></div>`),
  ];
  box.innerHTML = rows.length ? `<div class="list setup-ent-list">${rows.join("")}</div>`
    : `<div class="list"><div class="list-item dim small">${icon("info")}<span>${haList.entities.length ? "Everything Home Assistant has is already added." : "Home Assistant has no lights, switches, toggles or fans."}</span></div></div>`;
}

/* ------------------------------------------------------------ art */
function heroArt() {
  // a pixel house with lights along the roof and a little tree, drawn on an 8 px grid
  const roof = [], tree = [];
  const pal = ["#ff3030", "#30ff60", "#ffd040", "#3080ff", "#ff40c0"];
  for (let i = 0; i <= 12; i++) roof.push([28 + i * 4, 64 - i * 2.67]);
  for (let i = 1; i <= 12; i++) roof.push([76 + i * 4, 32 + i * 2.67]);
  for (let r = 0; r < 6; r++) for (let k = 0; k <= r; k++) tree.push([146 - r * 3 + k * 6, 42 + r * 8]);
  const px = ([x, y], i, s = 3) => `<rect class="hero-led" x="${(x - s / 2).toFixed(1)}" y="${(y - s / 2).toFixed(1)}" width="${s}" height="${s}" fill="${pal[i % pal.length]}" style="animation-delay:${(i * 0.37) % 2.4}s;filter:drop-shadow(0 0 2px ${pal[i % pal.length]})"/>`;
  return `<svg viewBox="0 0 180 120" shape-rendering="crispEdges" preserveAspectRatio="xMidYMid meet">
    <rect x="0" y="96" width="180" height="24" fill="#0b0e14"/><rect x="0" y="96" width="180" height="1" fill="#232936"/>
    <path d="M32 64 L76 34 L120 64 Z" fill="#141924"/><rect x="36" y="64" width="80" height="32" fill="#121620"/>
    <rect x="46" y="72" width="12" height="10" fill="#f0b44c" opacity=".55"/><rect x="94" y="72" width="12" height="10" fill="#f0b44c" opacity=".55"/>
    <rect x="70" y="76" width="12" height="20" fill="#1c212b"/>
    <rect x="144" y="88" width="4" height="8" fill="#3a2a1a"/>
    ${roof.map((p, i) => px(p, i)).join("")}${tree.map((p, i) => px(p, i + 2, 2.6)).join("")}
    <rect class="hero-led" x="145" y="35" width="2" height="2" fill="#ffe680" style="filter:drop-shadow(0 0 3px #ffe680)"/>
  </svg>`;
}

/* ------------------------------------------------------------ start */
(async function start() {
  try {
    [settings] = await Promise.all([api.settings.get(), loadControllers(), api.devices.list().then(d => { devices = d.devices; }).catch(() => {})]);
  } catch (e) {
    body.innerHTML = `<div class="empty"><div class="empty-art">${icon("wifi-off", { size: 64 })}</div><div class="empty-title">Can't reach the Glowsmith server</div>
      <p class="empty-text">${esc(e.message)}</p><div class="empty-actions"><button class="btn" type="button" onclick="location.reload()">${icon("refresh")}<span>Try again</span></button></div></div>`;
    document.querySelector(".setup-foot").hidden = true;
    return;
  }
  cs = resolve(settings.colorSets);
  const q = new URLSearchParams(location.search).get("step");
  const start = q && STEPS.some(s => s.id === q) ? q : !settings.onboarded && settings.setupStep && STEPS.some(s => s.id === settings.setupStep) ? settings.setupStep : "welcome";
  go(idx(start), { save: start !== settings.setupStep, focus: false });
  subscribe("status", s => { if (s?.id && statuses[s.id]?.online !== s.online) { statuses[s.id] = s; if (STEPS[cur].id === "controllers") renderMine(); } else if (s?.id) statuses[s.id] = s; });
})();
