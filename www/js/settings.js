// Settings: controllers, Home Assistant, Home Assistant devices, location, color sets (holidays + teams), about.
import { mountShell, openCoffee } from "./shell.js";
import { api } from "./api.js";
import { subscribe } from "./sse.js";
import { icon, esc, h, toast, fmt, withBusy, confirmDialog, debounce } from "./ui.js";
import { openControllerDialog } from "./controller-dialog.js";
import { openDeviceDialog } from "./device-dialog.js";
import { deviceIcon, statusLabel } from "./device-util.js";
import { sunTimes } from "./sun.js";
import { holidayPicker, teamPicker, saveColorSets } from "./colorset-picker.js";
import { resolve } from "./colorsets/index.js";
import { THEMES, getTheme, setTheme, isCollapsed, setCollapsed, getAnimatePreviews, setAnimatePreviews } from "./theme.js";

const setupAgain = h("a", { class: "btn btn-subtle", href: "setup.html?step=welcome", "data-setup-again": "" }); setupAgain.innerHTML = `${icon("sparkle")}<span>Run setup again</span>`;
const main = mountShell({ page: "settings", title: "Settings", subtitle: "Controllers, Home Assistant, your location, color sets and appearance.", actions: [setupAgain] });
const SECTIONS = [["controllers", "Controllers", "controller"], ["ha", "Home Assistant", "hub"], ["devices", "Devices", "bulb"], ["music", "Music", "music"], ["location", "Location", "pin"], ["colorsets", "Color sets", "palette"], ["appearance", "Appearance", "contrast"], ["about", "About", "info"]];
main.insertAdjacentHTML("beforeend", `
  <div class="settings">
    <nav class="settings-nav" aria-label="Settings sections">${SECTIONS.map(([id, n, ic]) => `<a href="#${id}" data-sec="${id}">${icon(ic)}<span>${n}</span></a>`).join("")}</nav>
    <div class="settings-sections">
      <section class="settings-sec" id="controllers" aria-labelledby="h-ctl">
        <div class="sec-head"><div><h2 id="h-ctl">Controllers</h2><p class="sec-sub">Every WLED controller Glowsmith manages. Drag to reorder.</p></div>
          <button class="btn btn-primary" type="button" data-add>${icon("plus")}<span>Add controller</span></button></div>
        <div class="list" id="ctl-list" aria-busy="true">${[0, 1].map(() => `<div class="ctl-row"><span></span><span class="sk-block" style="height:28px"></span><div><div class="sk-line" style="width:40%"></div><div class="sk-line" style="width:60%;margin-top:8px"></div></div></div>`).join("")}</div>
      </section>
      <section class="settings-sec" id="ha" aria-labelledby="h-ha">
        <div class="sec-head"><div><h2 id="h-ha">Home Assistant</h2><p class="sec-sub">Lets Glowsmith switch smart outlets that power your controllers.</p></div></div>
        <form class="card card-pad stack gap-4" id="ha-form" novalidate>
          <div class="form-grid">
            <div class="field"><label class="field-label" for="ha-url">URL</label><input id="ha-url" class="input" type="url" placeholder="http://homeassistant.local:8123" autocomplete="off" spellcheck="false"></div>
            <div class="field"><label class="field-label" for="ha-token">Long-lived access token</label>
              <input id="ha-token" class="input" type="password" autocomplete="new-password" spellcheck="false">
              <div class="field-hint" id="ha-token-hint">Create one in Home Assistant: your profile → Security → Long-lived access tokens.</div></div>
          </div>
          <div id="ha-result" aria-live="polite"></div>
          <div class="row wrap"><button class="btn btn-primary" type="submit" data-ha-save>Save</button><button class="btn" type="button" data-ha-test>${icon("refresh")}<span>Test connection</span></button>
            <span class="spacer"></span><span class="small dim" id="ha-state"></span></div>
        </form>
      </section>
      <section class="settings-sec" id="devices" aria-labelledby="h-dev">
        <div class="sec-head"><div><h2 id="h-dev">Home Assistant devices</h2><p class="sec-sub">Lights, plugs, toggles and fans switched through Home Assistant. They show on the dashboard and in schedules.</p></div>
          <button class="btn btn-primary" type="button" data-add-dev>${icon("plus")}<span>Add device</span></button></div>
        <div class="list" id="dev-list" aria-busy="true"><div class="ctl-row"><span></span><span class="sk-block" style="height:12px"></span><div><div class="sk-line" style="width:40%"></div><div class="sk-line" style="width:60%;margin-top:8px"></div></div></div></div>
      </section>
      <section class="settings-sec" id="music" aria-labelledby="h-music">
        <div class="sec-head"><div><h2 id="h-music">Music</h2><p class="sec-sub">Connect your Plex Media Server to pick songs you own for your shows (Shows → a show → Find a song → Your Plex).</p></div></div>
        <form class="card card-pad stack gap-4" id="plex-form" novalidate>
          <div class="form-grid">
            <div class="field"><label class="field-label" for="plex-url">Plex server URL</label><input id="plex-url" class="input" type="url" placeholder="http://192.168.1.20:32400" autocomplete="off" spellcheck="false">
              <div class="field-hint">Its address on your network, port 32400. Glowsmith's server talks to it; browsers don't.</div></div>
            <div class="field"><label class="field-label" for="plex-token">Plex token</label>
              <input id="plex-token" class="input" type="password" autocomplete="new-password" spellcheck="false">
              <div class="field-hint" id="plex-token-hint">In Plex Web, open any song → ⋯ → Get Info → View XML: the address ends with <code>X-Plex-Token=…</code>; copy what follows.</div></div>
          </div>
          <div id="plex-result" aria-live="polite"></div>
          <div class="row wrap"><button class="btn btn-primary" type="submit" data-plex-save>Save</button><button class="btn" type="button" data-plex-test>${icon("refresh")}<span>Test connection</span></button>
            <button class="btn btn-ghost" type="button" data-plex-off hidden>Disconnect</button>
            <span class="spacer"></span><span class="small dim" id="plex-state"></span></div>
        </form>
      </section>
      <section class="settings-sec" id="location" aria-labelledby="h-loc">
        <div class="sec-head"><div><h2 id="h-loc">Location</h2><p class="sec-sub">Used for sunrise and sunset schedules. Stays on your server.</p></div></div>
        <form class="card card-pad stack gap-4" id="loc-form" novalidate>
          <div class="form-grid">
            <div class="field"><label class="field-label" for="lat">Latitude</label><input id="lat" class="input" inputmode="decimal" placeholder="40.7608"></div>
            <div class="field"><label class="field-label" for="lon">Longitude</label><input id="lon" class="input" inputmode="decimal" placeholder="-111.8910"></div>
          </div>
          <div id="sun-today"></div>
          <p class="field-error" id="loc-err" role="alert" hidden></p>
          <div class="row wrap"><button class="btn btn-primary" type="submit">Save</button><button class="btn" type="button" data-geo>${icon("pin")}<span>Use my location</span></button>
            <button class="btn btn-ghost" type="button" data-clear>Clear</button></div>
        </form>
      </section>
      <section class="settings-sec" id="colorsets" aria-labelledby="h-cs">
        <div class="sec-head"><div><h2 id="h-cs">Color sets</h2><p class="sec-sub">The holidays and teams whose colors the Forge's pattern builder offers. Changes save right away.</p></div>
          <span class="small dim" id="cs-state" aria-live="polite"></span></div>
        <div class="tabs" role="tablist" aria-label="Color sets">
          <button class="tab" role="tab" id="cs-tab-h" aria-controls="cs-holidays" aria-selected="true" data-cstab="holidays">${icon("calendar")}<span>Holidays</span> <span class="badge" id="cs-nh"></span></button>
          <button class="tab" role="tab" id="cs-tab-t" aria-controls="cs-teams" aria-selected="false" tabindex="-1" data-cstab="teams">${icon("star")}<span>Teams</span> <span class="badge" id="cs-nt"></span></button>
        </div>
        <div class="card card-pad cs-panel" id="cs-holidays" role="tabpanel" aria-labelledby="cs-tab-h"><div class="sk-line" style="width:40%"></div></div>
        <div class="card card-pad cs-panel" id="cs-teams" role="tabpanel" aria-labelledby="cs-tab-t" hidden></div>
      </section>
      <section class="settings-sec" id="appearance" aria-labelledby="h-app">
        <div class="sec-head"><div><h2 id="h-app">Appearance</h2><p class="sec-sub">How Glowsmith looks in this browser. LED strips and layouts stay on dark in every theme, so the lights read true.</p></div></div>
        <div class="card card-pad stack gap-4">
          <div class="theme-grid" role="radiogroup" aria-labelledby="h-app-theme"><span class="sr-only" id="h-app-theme">Theme</span>
            ${THEMES.map(t => `<label class="theme-card">
              <input type="radio" class="sr-only" name="theme" value="${t.id}" data-theme-pick>
              <span class="theme-preview" data-theme="${t.id}" aria-hidden="true">
                <span class="tp-side"><i class="tp-logo"></i><i class="tp-nav on"></i><i class="tp-nav"></i><i class="tp-nav"></i></span>
                <span class="tp-main"><i class="tp-title"></i>
                  <span class="tp-card"><span class="tp-strip">${["#ff3030", "#ff9a1a", "#ffe14a", "#2bff6a", "#2bd4ff", "#4d6bff", "#c04dff", "#ff40c0"].map(c => `<i style="--c:${c}"></i>`).join("")}</span>
                    <span class="tp-row"><i class="tp-btn"></i><i class="tp-line"></i><i class="tp-dot"></i></span></span></span>
              </span>
              <span class="theme-meta"><span class="theme-name">${t.name}${t.id === "ember" ? ` <span class="badge badge-outline">Default</span>` : ""}</span><span class="theme-note">${t.note}</span></span>
              <span class="theme-check">${icon("check")}</span>
            </label>`).join("")}
          </div>
          <div class="form-row"><div class="form-row-text"><label class="form-row-title" for="sb-compact">Compact sidebar</label><div class="form-row-sub">Show the sidebar as a rail of icons. <kbd>Ctrl</kbd> + <kbd>\\</kbd> switches it on any page.</div></div>
            <input type="checkbox" class="switch" role="switch" id="sb-compact"></div>
          <div class="form-row"><div class="form-row-text"><label class="form-row-title" for="anim-prev">Animate effect previews</label><div class="form-row-sub">Play effects in the Forge's drawing and in the effect picker, the way they run on the lights. Turn off to save battery on phones and tablets.</div></div>
            <input type="checkbox" class="switch" role="switch" id="anim-prev"></div>
        </div>
      </section>
      <section class="settings-sec" id="about" aria-labelledby="h-about">
        <div class="sec-head"><div><h2 id="h-about">About</h2></div></div>
        <div class="card card-pad row gap-4 wrap">
          <img class="about-logo" src="icon.svg" alt="" width="64" height="64">
          <div class="grow stack gap-2">
            <div><b>Glowsmith</b> <span class="dim">for WLED</span> <span class="badge badge-outline" id="ver">…</span></div>
            <p class="small dim">Scenes, schedules and layouts for every WLED controller in the house. Effects previews use WLED's own effect code (EUPL-1.2); Glowsmith is MIT licensed.</p>
            <dl class="kv" id="about-kv"></dl>
            <div class="row wrap small"><a href="https://github.com/ofaolin/glowsmith" target="_blank" rel="noopener">${icon("github")} Source code ${icon("external")}</a><span class="faint">·</span>
              <button class="btn btn-xs btn-subtle" type="button" data-coffee>${icon("coffee")} Buy me a coffee</button><span class="faint">·</span>
              <a href="https://kno.wled.ge" target="_blank" rel="noopener">WLED docs ${icon("external")}</a><span class="faint">·</span><a href="fonts/Silkscreen-OFL.txt">Font license</a></div>
          </div>
        </div>
      </section>
    </div>
  </div>`);
const $ = s => main.querySelector(s);
let controllers = [], statuses = {}, settings = null, devices = [], devStatus = {}, schedules = [], devLoaded = false;

/* ------------------------------------------- section nav highlight */
const navLinks = [...main.querySelectorAll("[data-sec]")];
const secObs = new IntersectionObserver(es => {
  const vis = es.filter(e => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
  if (vis) navLinks.forEach(a => a.setAttribute("aria-current", String(a.dataset.sec === vis.target.id)));
}, { rootMargin: "-20% 0px -60% 0px" });
main.querySelectorAll(".settings-sec").forEach(s => secObs.observe(s));
navLinks[0].setAttribute("aria-current", "true");

/* ------------------------------------------- appearance */
const syncAppearance = () => {
  for (const r of main.querySelectorAll("[data-theme-pick]")) r.checked = r.value === getTheme();
  $("#sb-compact").checked = isCollapsed();
  $("#anim-prev").checked = getAnimatePreviews();
};
syncAppearance();
main.addEventListener("change", e => {
  if (e.target.matches("[data-theme-pick]")) setTheme(e.target.value);
  if (e.target.id === "sb-compact") setCollapsed(e.target.checked);
  if (e.target.id === "anim-prev") { setAnimatePreviews(e.target.checked); toast(e.target.checked ? "Effect previews will animate" : "Effect previews stay still", { kind: "success" }); }
});
document.addEventListener("themechange", syncAppearance);
document.addEventListener("sidebarchange", syncAppearance);

/* ------------------------------------------- controllers */
async function loadControllers() {
  try {
    const [c, s] = await Promise.all([api.controllers.list(), api.status().catch(() => ({}))]);
    controllers = c.controllers.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); statuses = s || {};
    renderControllers();
  } catch (e) {
    const box = $("#ctl-list"); box.setAttribute("aria-busy", "false");
    box.innerHTML = `<div class="list-item"><span class="bad">${icon("warning")}</span><span class="grow">Couldn't load controllers: ${esc(e.message)}</span><button class="btn btn-sm" data-retry>Retry</button></div>`;
    box.querySelector("[data-retry]").onclick = ev => withBusy(ev.currentTarget, loadControllers());
  }
}
function statusText(c) { return `<span class="ctl-st">${statusInner(c)}</span>`; }
function statusInner(c) {
  const s = statuses[c.id];
  if (!s) return `<span class="status-dot" data-state="unknown"></span>Not checked yet`;
  if (s.online) return `<span class="status-dot" data-state="online"></span>Online${s.info?.ver ? " · WLED " + esc(s.info.ver) : ""}${s.info?.leds?.count ? " · " + s.info.leds.count + " LEDs" : ""}`;
  if (s.power === "booting") return `<span class="status-dot" data-state="booting"></span>Booting…`;
  if (c.outlet && s.outlet?.state === "off") return `<span class="status-dot" data-state="off"></span>Powered off (outlet)`;
  return `<span class="status-dot" data-state="offline"></span>Offline${s.error ? " · " + esc(s.error) : ""}`;
}
function renderControllers() {
  renderAbout();
  const box = $("#ctl-list"); box.setAttribute("aria-busy", "false");
  if (!controllers.length) {
    box.outerHTML = `<div id="ctl-list" class="empty compact"><div class="empty-art">${icon("controller", { size: 64 })}</div><div class="empty-title">No controllers yet</div>
      <p class="empty-text">Add your WLED controllers to manage them here.</p><div class="empty-actions"><button class="btn btn-primary" type="button" data-add>${icon("search")}<span>Find controllers</span></button></div></div>`;
    $("#ctl-list [data-add]").onclick = add;
    return;
  }
  if (!box.classList.contains("list")) { box.className = "list"; }
  box.innerHTML = controllers.map((c, i) => `<div class="ctl-row" data-id="${esc(c.id)}" draggable="true">
      <span class="drag-handle" aria-hidden="true" title="Drag to reorder">${icon("drag")}</span>
      <span class="swatch" style="background:${esc(c.color)}"></span>
      <div class="list-item-main"><span class="list-item-title">${esc(c.name)}</span>
        <span class="list-item-sub"><span class="mono">${esc(c.host)}</span><span class="faint">·</span>${statusText(c)}${c.outlet ? `<span class="faint">·</span><span title="Smart outlet">${icon("plug")} ${esc(c.outlet.entity_id)}</span>` : ""}</span></div>
      <div class="row-actions">
        <button class="icon-btn icon-btn-sm ghost" type="button" data-up aria-label="Move ${esc(c.name)} up" ${i === 0 ? "disabled" : ""}>${icon("chevron-up")}</button>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-down aria-label="Move ${esc(c.name)} down" ${i === controllers.length - 1 ? "disabled" : ""}>${icon("chevron-down")}</button>
        <button class="btn btn-sm btn-ghost" type="button" data-probe>Check</button>
        <a class="btn btn-sm btn-ghost" href="studio.html?c=${encodeURIComponent(c.id)}">Studio</a>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-edit aria-label="Edit ${esc(c.name)}">${icon("edit")}</button>
        <button class="icon-btn icon-btn-sm ghost btn-danger" type="button" data-del aria-label="Remove ${esc(c.name)}">${icon("trash")}</button>
      </div></div>`).join("");
}
async function reorder(ids) {
  const before = controllers.slice();
  controllers = ids.map(id => controllers.find(c => c.id === id)); renderControllers();
  try { await api.controllers.reorder(ids); } catch (e) { controllers = before; renderControllers(); toast("Couldn't reorder: " + e.message, { kind: "error" }); }
}
$("#ctl-list").addEventListener("click", async e => {
  const row = e.target.closest("[data-id]"); if (!row) return;
  const c = controllers.find(x => x.id === row.dataset.id), i = controllers.indexOf(c);
  const ids = controllers.map(x => x.id);
  if (e.target.closest("[data-up]") && i > 0) { [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]; await reorder(ids); main.querySelector(`[data-id="${CSS.escape(c.id)}"] [data-up]`)?.focus(); }
  if (e.target.closest("[data-down]") && i < ids.length - 1) { [ids[i + 1], ids[i]] = [ids[i], ids[i + 1]]; await reorder(ids); main.querySelector(`[data-id="${CSS.escape(c.id)}"] [data-down]`)?.focus(); }
  if (e.target.closest("[data-edit]")) openControllerDialog({ controller: c, onSaved: loadControllers });
  const pb = e.target.closest("[data-probe]");
  if (pb) {
    try { const r = await withBusy(pb, api.probe(c.host)); r.ok ? toast(`${c.name} answered · WLED ${r.info?.ver || "?"}`, { kind: "success" }) : toast(`${c.name}: ${r.error || "no answer"}`, { kind: "error" }); }
    catch (err) { toast(`${c.name}: ${err.message}`, { kind: "error" }); }
    api.controllers.status(c.id).then(s => { statuses[c.id] = s; renderControllers(); }).catch(() => {});
  }
  if (e.target.closest("[data-del]")) {
    if (!(await confirmDialog({ title: `Remove ${c.name}?`, message: "Glowsmith stops managing it. The controller itself, its presets and settings are not changed. Schedules that use it will skip it.", confirmLabel: "Remove", danger: true }))) return;
    try { await api.controllers.remove(c.id); toast(`Removed ${c.name}`); loadControllers(); } catch (err) { toast(err.message, { kind: "error" }); }
  }
});
// drag to reorder (pointer devices; the arrow buttons cover keyboard and touch)
let dragId = null;
$("#ctl-list").addEventListener("dragstart", e => { const r = e.target.closest("[data-id]"); if (!r) return; dragId = r.dataset.id; r.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragId); });
$("#ctl-list").addEventListener("dragover", e => {
  const r = e.target.closest("[data-id]"); if (!r || !dragId) return; e.preventDefault();
  const after = e.clientY > r.getBoundingClientRect().top + r.offsetHeight / 2;
  main.querySelectorAll(".drop-before,.drop-after").forEach(x => x.classList.remove("drop-before", "drop-after"));
  r.classList.add(after ? "drop-after" : "drop-before");
});
$("#ctl-list").addEventListener("drop", e => {
  const r = e.target.closest("[data-id]"); if (!r || !dragId) return; e.preventDefault();
  const after = r.classList.contains("drop-after"), ids = controllers.map(c => c.id).filter(id => id !== dragId);
  let at = ids.indexOf(r.dataset.id); if (after) at++;
  ids.splice(at, 0, dragId); dragId = null; reorder(ids);
});
$("#ctl-list").addEventListener("dragend", () => { dragId = null; main.querySelectorAll(".dragging,.drop-before,.drop-after").forEach(x => x.classList.remove("dragging", "drop-before", "drop-after")); });
const add = () => openControllerDialog({ onSaved: loadControllers });
main.querySelector(".sec-head [data-add]").onclick = add;

/* ------------------------------------------- Home Assistant devices */
const devBox = () => $("#dev-list");
async function loadDevices() {
  try {
    const [d, s, sc] = await Promise.all([api.devices.list(), api.devices.status().catch(() => ({})), api.schedules.list().catch(() => ({ schedules: [] }))]);
    devices = d.devices.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); devStatus = s || {}; schedules = sc.schedules; devLoaded = true;
    renderDevices();
  } catch (e) {
    const box = devBox(); box.className = "list"; box.setAttribute("aria-busy", "false");
    box.innerHTML = `<div class="list-item"><span class="bad">${icon("warning")}</span><span class="grow">Couldn't load devices: ${esc(e.message)}</span><button class="btn btn-sm" data-retry>Retry</button></div>`;
    box.querySelector("[data-retry]").onclick = ev => withBusy(ev.currentTarget, loadDevices());
  }
}
function devState(d) {
  const [state, label] = statusLabel(devStatus[d.id]);
  return `<span class="ctl-st"><span class="status-dot" data-state="${state}"></span>${esc(state === "offline" ? "Unavailable in Home Assistant" : label)}</span>`;
}
function renderDevices() {
  const box = devBox(); box.setAttribute("aria-busy", "false");
  if (!devices.length) {
    const ha = settings?.ha?.url && settings?.ha?.tokenSet;
    box.className = "empty compact card";
    box.innerHTML = `<div class="empty-art">${icon("bulb", { size: 48 })}</div><div class="empty-title">No devices yet</div>
      <p class="empty-text">${ha ? "Add Govee or Hue lights, smart strips, plugs and fans from Home Assistant." : "Connect Home Assistant above, then add its lights, plugs and fans here."}</p>
      ${ha ? `<div class="empty-actions"><button class="btn btn-primary" type="button" data-add-dev>${icon("plus")}<span>Add device</span></button></div>` : ""}`;
    return;
  }
  box.className = "list";
  box.innerHTML = devices.map((d, i) => {
    const n = d.entities.length, used = schedules.filter(s => s.devices?.includes(d.id)).length;
    return `<div class="ctl-row dev-row" data-id="${esc(d.id)}" draggable="true">
      <span class="drag-handle" aria-hidden="true" title="Drag to reorder">${icon("drag")}</span>
      <span class="swatch" style="background:${esc(d.color)}"></span>
      <div class="list-item-main"><span class="list-item-title"><span class="dev-row-ic">${icon(deviceIcon(d))}</span> ${esc(d.name)}</span>
        <span class="list-item-sub">${devState(d)}<span class="faint">·</span><span class="mono" title="${esc(d.entities.join(", "))}">${esc(n === 1 ? d.entities[0] : `${n} entities`)}</span>${used ? `<span class="faint">·</span><span>${icon("clock")} ${fmt.plural(used, "schedule")}</span>` : ""}</span></div>
      <div class="row-actions">
        <button class="icon-btn icon-btn-sm ghost" type="button" data-up aria-label="Move ${esc(d.name)} up" ${i === 0 ? "disabled" : ""}>${icon("chevron-up")}</button>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-down aria-label="Move ${esc(d.name)} down" ${i === devices.length - 1 ? "disabled" : ""}>${icon("chevron-down")}</button>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-edit aria-label="Edit ${esc(d.name)}">${icon("edit")}</button>
        <button class="icon-btn icon-btn-sm ghost btn-danger" type="button" data-del aria-label="Remove ${esc(d.name)}">${icon("trash")}</button>
      </div></div>`;
  }).join("");
}
async function reorderDevices(ids) {
  const before = devices.slice();
  devices = ids.map(id => devices.find(d => d.id === id)); renderDevices();
  try { await api.devices.reorder(ids); } catch (e) { devices = before; renderDevices(); toast("Couldn't reorder: " + e.message, { kind: "error" }); }
}
const addDev = () => openDeviceDialog({ onSaved: loadDevices });
main.querySelector("#devices").addEventListener("click", async e => {
  if (e.target.closest("[data-add-dev]")) return addDev();
  const row = e.target.closest(".dev-row[data-id]"); if (!row) return;
  const d = devices.find(x => x.id === row.dataset.id), i = devices.indexOf(d), ids = devices.map(x => x.id);
  if (e.target.closest("[data-up]") && i > 0) { [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]; await reorderDevices(ids); main.querySelector(`.dev-row[data-id="${CSS.escape(d.id)}"] [data-up]`)?.focus(); }
  if (e.target.closest("[data-down]") && i < ids.length - 1) { [ids[i + 1], ids[i]] = [ids[i], ids[i + 1]]; await reorderDevices(ids); main.querySelector(`.dev-row[data-id="${CSS.escape(d.id)}"] [data-down]`)?.focus(); }
  if (e.target.closest("[data-edit]")) openDeviceDialog({ device: d, onSaved: loadDevices });
  if (e.target.closest("[data-del]")) {
    const used = schedules.filter(s => s.devices?.includes(d.id));
    const names = used.slice(0, 3).map(s => `“${s.name}”`).join(", ") + (used.length > 3 ? ` and ${used.length - 3} more` : "");
    const message = "It leaves the dashboard. Nothing changes in Home Assistant." + (used.length ? ` It's also taken out of ${fmt.plural(used.length, "schedule")}: ${names}.` : "");
    if (!(await confirmDialog({ title: `Remove ${d.name}?`, message, confirmLabel: "Remove", danger: true }))) return;
    try { await api.devices.remove(d.id); toast(`Removed ${d.name}`); loadDevices(); } catch (err) { toast(err.message, { kind: "error" }); }
  }
});
{
  let dragDev = null;
  const box = () => devBox();
  main.querySelector("#devices").addEventListener("dragstart", e => { const r = e.target.closest(".dev-row[data-id]"); if (!r) return; dragDev = r.dataset.id; r.classList.add("dragging"); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragDev); });
  main.querySelector("#devices").addEventListener("dragover", e => {
    const r = e.target.closest(".dev-row[data-id]"); if (!r || !dragDev) return; e.preventDefault();
    const after = e.clientY > r.getBoundingClientRect().top + r.offsetHeight / 2;
    box().querySelectorAll(".drop-before,.drop-after").forEach(x => x.classList.remove("drop-before", "drop-after"));
    r.classList.add(after ? "drop-after" : "drop-before");
  });
  main.querySelector("#devices").addEventListener("drop", e => {
    const r = e.target.closest(".dev-row[data-id]"); if (!r || !dragDev) return; e.preventDefault();
    const after = r.classList.contains("drop-after"), ids = devices.map(d => d.id).filter(id => id !== dragDev);
    let at = ids.indexOf(r.dataset.id); if (after) at++;
    ids.splice(at, 0, dragDev); dragDev = null; reorderDevices(ids);
  });
  main.querySelector("#devices").addEventListener("dragend", () => { dragDev = null; box().querySelectorAll(".dragging,.drop-before,.drop-after").forEach(x => x.classList.remove("dragging", "drop-before", "drop-after")); });
}

/* ------------------------------------------- settings: HA + location */
async function loadSettings() {
  try {
    settings = await api.settings.get();
    $("#ha-url").value = settings.ha?.url || "";
    renderHaState();
    $("#plex-url").value = settings.music?.plex?.url || "";
    renderPlexState();
    if (devLoaded && !devices.length) renderDevices();
    $("#lat").value = settings.location?.lat ?? ""; $("#lon").value = settings.location?.lon ?? "";
    renderSun();
    initColorSets();
  } catch (e) { toast("Couldn't load settings: " + e.message, { kind: "error" }); }
}
function renderHaState() {
  const t = settings?.ha?.tokenSet;
  $("#ha-token").placeholder = t ? "•••••••• saved (type to replace)" : "Paste the token";
  $("#ha-token-hint").textContent = t ? "A token is saved on the server. It's never sent back to the browser." : "Create one in Home Assistant: your profile → Security → Long-lived access tokens.";
  $("#ha-state").innerHTML = !settings?.ha?.url ? "Not connected" : settings.ha.ok === false ? `<span class="bad">Last check failed</span>` : settings.ha.ok ? `<span class="good">Connected</span>` : "";
}
$("#ha-form").addEventListener("submit", async e => {
  e.preventDefault();
  const url = $("#ha-url").value.trim(), token = $("#ha-token").value.trim();
  if (url && !/^https?:\/\/\S+$/.test(url)) { $("#ha-url").setAttribute("aria-invalid", "true"); $("#ha-result").innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>The URL should start with http:// or https://</div></div>`; return; }
  $("#ha-url").removeAttribute("aria-invalid");
  haSeq++; $("#ha-result").innerHTML = "";          // a result for the old URL no longer applies
  await withBusy(e.submitter || $("[data-ha-save]"), async () => {
    try {
      const ha = { url }; if (token) ha.token = token;
      await api.settings.put({ ha });
      $("#ha-token").value = ""; toast("Home Assistant settings saved", { kind: "success" });
      await loadSettings();
      if (url) testHa();
    } catch (err) { $("#ha-result").innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>Couldn't save: ${esc(err.message)}</div></div>`; }
  });
});
let haSeq = 0;
$("#ha-url").addEventListener("input", () => { haSeq++; $("#ha-result").innerHTML = ""; });
async function testHa() {
  const out = $("#ha-result"), b = $("[data-ha-test]"), seq = ++haSeq;
  out.innerHTML = `<div class="callout"><span class="spinner"></span><div>Testing the connection…</div></div>`;
  try {
    const r = await withBusy(b, api.ha.test());
    if (seq !== haSeq) return;                         // the URL changed meanwhile
    if (settings?.ha) settings.ha.ok = !!r.ok; renderHaState();
    out.innerHTML = r.ok ? `<div class="callout callout-good">${icon("check")}<div><b>Connected</b> to Home Assistant${r.version ? " " + esc(r.version) : ""}.</div></div>`
      : `<div class="callout callout-bad">${icon("warning")}<div><b>Couldn't connect.</b> ${esc(r.error || "No answer")}</div></div>`;
  } catch (e) { if (seq === haSeq) out.innerHTML = `<div class="callout callout-bad">${icon("warning")}<div><b>Couldn't connect.</b> ${esc(e.message)}</div></div>`; }
}
$("[data-ha-test]").onclick = testHa;

/* ------------------------------------------- settings: music (your Plex server) */
function renderPlexState() {
  const p = settings?.music?.plex;
  $("#plex-token").placeholder = p?.tokenSet ? "•••••••• saved (type to replace)" : "Paste the token";
  $("[data-plex-off]").hidden = !p;
  $("#plex-state").innerHTML = !p ? "Not connected" : plexOk === false ? `<span class="bad">Last check failed</span>` : plexOk ? `<span class="good">Connected</span>` : "";
}
let plexOk = null, plexSeq = 0;
$("#plex-form").addEventListener("submit", async e => {
  e.preventDefault();
  const url = $("#plex-url").value.trim(), token = $("#plex-token").value.trim();
  if (!/^https?:\/\/\S+$/.test(url)) { $("#plex-url").setAttribute("aria-invalid", "true"); $("#plex-result").innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>The URL should start with http:// or https://, like http://192.168.1.20:32400</div></div>`; return; }
  $("#plex-url").removeAttribute("aria-invalid");
  plexSeq++; $("#plex-result").innerHTML = "";
  await withBusy(e.submitter || $("[data-plex-save]"), async () => {
    try {
      const plex = { url }; if (token) plex.token = token;
      settings = await api.settings.put({ music: { plex } });
      $("#plex-token").value = ""; plexOk = null; renderPlexState();
      toast("Plex settings saved", { kind: "success" });
      testPlex();
    } catch (err) { $("#plex-result").innerHTML = `<div class="callout callout-bad">${icon("warning")}<div>Couldn't save: ${esc(err.message)}</div></div>`; }
  });
});
$("#plex-url").addEventListener("input", () => { plexSeq++; $("#plex-result").innerHTML = ""; });
async function testPlex() {
  const out = $("#plex-result"), seq = ++plexSeq;
  const url = $("#plex-url").value.trim(), token = $("#plex-token").value.trim();
  out.innerHTML = `<div class="callout"><span class="spinner"></span><div>Testing the connection…</div></div>`;
  try {
    const r = await withBusy($("[data-plex-test]"), api.music.plexTest({ ...(url ? { url } : {}), ...(token ? { token } : {}) }));
    if (seq !== plexSeq) return;
    if (settings?.music?.plex && (!url || url.replace(/\/+$/, "") === settings.music.plex.url)) { plexOk = !!r.ok; renderPlexState(); }
    out.innerHTML = r.ok ? `<div class="callout callout-good">${icon("check")}<div><b>Connected</b> to ${esc(r.name || "Plex")}${r.version ? ` (Plex ${esc(r.version)})` : ""}. ${r.libraries?.length ? `Music: ${esc(r.libraries.join(", "))}.` : `<span class="warn">No music library on it.</span>`}</div></div>`
      : `<div class="callout callout-bad">${icon("warning")}<div><b>Couldn't connect.</b> ${esc(r.error || "No answer")}</div></div>`;
  } catch (e) { if (seq === plexSeq) out.innerHTML = `<div class="callout callout-bad">${icon("warning")}<div><b>Couldn't connect.</b> ${esc(e.message)}</div></div>`; }
}
$("[data-plex-test]").onclick = testPlex;
$("[data-plex-off]").onclick = ev => withBusy(ev.currentTarget, (async () => {
  if (!await confirmDialog({ title: "Disconnect Plex?", message: "Songs you already added to shows stay. The token is deleted from this server.", confirmLabel: "Disconnect" })) return;
  try { settings = await api.settings.put({ music: { plex: null } }); $("#plex-url").value = ""; plexOk = null; renderPlexState(); $("#plex-result").innerHTML = ""; toast("Plex disconnected"); }
  catch (e) { toast(e.message, { kind: "error" }); }
})());

function readLoc() {
  const lat = parseFloat($("#lat").value), lon = parseFloat($("#lon").value);
  if ($("#lat").value.trim() === "" && $("#lon").value.trim() === "") return null;
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return undefined;
  return { lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4 };
}
function renderSun() {
  const loc = readLoc(), box = $("#sun-today");
  if (!loc) { box.innerHTML = `<div class="callout">${icon("info")}<div>No location set: schedules that follow sunrise or sunset won't run.</div></div>`; return; }
  const d = new Date(), t = sunTimes(d.getFullYear(), d.getMonth() + 1, d.getDate(), loc.lat, loc.lon);
  box.innerHTML = `<div class="sun-today">
    <div class="sun-box">${icon("sunrise", { size: 32 })}<div><span>Sunrise today</span><b>${t.sunrise ? esc(fmt.time(t.sunrise)) : "—"}</b></div></div>
    <div class="sun-box">${icon("sunset", { size: 32 })}<div><span>Sunset today</span><b>${t.sunset ? esc(fmt.time(t.sunset)) : "—"}</b></div></div></div>`;
}
["#lat", "#lon"].forEach(s => $(s).addEventListener("input", () => { $("#loc-err").hidden = true; if (readLoc() !== undefined) renderSun(); }));
$("#loc-form").addEventListener("submit", async e => {
  e.preventDefault();
  const loc = readLoc();
  if (loc === undefined) { $("#loc-err").textContent = "Latitude must be between -90 and 90, longitude between -180 and 180."; $("#loc-err").hidden = false; return; }
  await withBusy(e.submitter, async () => {
    try { await api.settings.put({ location: loc }); toast(loc ? "Location saved" : "Location cleared", { kind: "success" }); loadSettings(); }
    catch (err) { toast("Couldn't save: " + err.message, { kind: "error" }); }
  });
});
$("[data-clear]").onclick = () => { $("#lat").value = ""; $("#lon").value = ""; renderSun(); };
$("[data-geo]").onclick = e => {
  const b = e.currentTarget;
  if (!navigator.geolocation) return toast("This browser can't share its location", { kind: "error" });
  if (!isSecureContext) return toast("Browsers only share location over https or localhost. Type the coordinates instead (find them on a map app).", { kind: "warn", timeout: 9000 });
  b.setAttribute("aria-busy", "true"); b.disabled = true;
  navigator.geolocation.getCurrentPosition(p => {
    b.removeAttribute("aria-busy"); b.disabled = false;
    $("#lat").value = p.coords.latitude.toFixed(4); $("#lon").value = p.coords.longitude.toFixed(4); renderSun();
    toast("Got your location. Press Save to keep it");
  }, err => {
    b.removeAttribute("aria-busy"); b.disabled = false;
    toast(err.code === 1 ? "Location permission was denied" : "Couldn't get your location: " + err.message, { kind: "error" });
  }, { timeout: 15000, maximumAge: 600000 });
};

/* ------------------------------------------- color sets */
let cs = null, csSeq = 0;
function initColorSets() {
  if (cs) return;
  cs = resolve(settings.colorSets);
  const counts = () => { $("#cs-nh").textContent = cs.holidays.length; $("#cs-nt").textContent = cs.teams.length; };
  const save = debounce(async () => {
    const seq = ++csSeq; $("#cs-state").textContent = "Saving…";
    try { await saveColorSets(cs); if (seq === csSeq) $("#cs-state").innerHTML = `<span class="good">${icon("check")} Saved</span>`; }
    catch (e) { if (seq === csSeq) $("#cs-state").innerHTML = `<span class="bad">Couldn't save: ${esc(e.message)}</span>`; }
  }, 400);
  holidayPicker($("#cs-holidays"), { selected: cs.holidays, onChange: ids => { cs.holidays = ids; counts(); save(); } });
  teamPicker($("#cs-teams"), { selected: cs.teams, onChange: ids => { cs.teams = ids; counts(); save(); } });
  counts();
}
const csTabs = [...main.querySelectorAll("[data-cstab]")];
const pickTab = (b, focus) => {
  csTabs.forEach(t => { const on = t === b; t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; $("#cs-" + t.dataset.cstab).hidden = !on; });
  if (focus) b.focus();
};
csTabs.forEach((b, i) => {
  b.onclick = () => pickTab(b);
  b.onkeydown = e => { if (e.key === "ArrowRight" || e.key === "ArrowLeft") { e.preventDefault(); pickTab(csTabs[(i + (e.key === "ArrowRight" ? 1 : csTabs.length - 1)) % csTabs.length], true); } };
});

/* ------------------------------------------- about */
// Versions: the studio's own, the WLED release its effect previews run, and what each controller runs
let health = null;
function renderAbout() {
  if (!health) return;
  const byVer = new Map();
  for (const c of controllers) { const v = statuses[c.id]?.info?.ver; if (v) byVer.set(v, [...(byVer.get(v) || []), c.name]); }
  const ctl = [...byVer].map(([v, names]) => `WLED ${esc(v)} <span class="dim">· ${esc(names.join(", "))}</span>`).join("<br>");
  const html = `<dt>Studio</dt><dd>v${esc(health.version || "?")}</dd>` +
    (health.engine ? `<dt>Effect previews</dt><dd title="WLED's own effect code, compiled for the browser (commit ${esc(health.engine.commit)})">WLED ${esc(health.engine.wled)}</dd>` : "") +
    (ctl ? `<dt>Controllers</dt><dd>${ctl}</dd>` : "") +
    `<dt>Server</dt><dd>running ${esc(fmt.duration((health.uptime || 0) * 1000))}${health.node ? ` <span class="dim">· Node ${esc(health.node)}</span>` : ""}</dd>`;
  const kv = $("#about-kv"); if (kv.__html !== html) { kv.__html = html; kv.innerHTML = html; }
}
main.querySelector("[data-coffee]")?.addEventListener("click", openCoffee);
api.health().then(r => {
  health = r;
  $("#ver").textContent = "v" + (r.version || "?");
  renderAbout();
}).catch(() => { $("#ver").textContent = "offline"; });

subscribe("status", s => { if (s?.id) { statuses[s.id] = s; if (!document.querySelector(".dragging")) renderControllers(); } });
subscribe("controllers", () => loadControllers());
subscribe("devices", () => loadDevices());
subscribe("schedules", () => { if (devices.length) loadDevices(); });
subscribe("device", s => { if (s?.id && devices.some(d => d.id === s.id)) { devStatus[s.id] = s; if (!document.querySelector(".dev-row.dragging")) renderDevices(); } });
loadControllers(); loadSettings(); loadDevices();
if (location.hash) setTimeout(() => document.getElementById(location.hash.slice(1))?.scrollIntoView(), 50);
