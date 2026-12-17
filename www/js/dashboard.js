// Dashboard: a card per controller (status, outlet, power, brightness, live
// strip, quick presets), Home Assistant devices below them (device-card.js),
// all on/off, what's coming up next.
import { mountShell, setPageActions } from "./shell.js";
import { api, wled } from "./api.js";
import { subscribe } from "./sse.js";
import { icon, esc, h, toast, fmt, withBusy, sliderFill, rafThrottle } from "./ui.js";
import { drawStrip } from "./live.js";
import { watchLive } from "./live-hub.js";
import { createLayoutView } from "./layout-view.js";
import { presetList, cachedPresets } from "./presets.js";
import { triggerText, actionText, actionIcon, triggerIcon } from "./schedule-util.js";
import { openControllerDialog } from "./controller-dialog.js";
import { makeDeviceCard } from "./device-card.js";
import { openDeviceDialog } from "./device-dialog.js";
import { liveSender } from "./device-util.js";
import { studioGroups } from "./colorsets/index.js";
import { showsCard } from "./dashboard-shows.js";

const main = mountShell({ page: "dashboard", title: "Dashboard", subtitle: "Every controller in the house, at a glance." });

const allOn = h("button", { class: "btn btn-subtle", type: "button" }); allOn.innerHTML = `${icon("power")}<span>All on</span>`;
const allOff = h("button", { class: "btn btn-subtle", type: "button" }); allOff.innerHTML = `${icon("moon")}<span>All off</span>`;
// adding controllers lives in Settings, the empty state and the setup wizard
setPageActions([allOn, allOff]);

main.insertAdjacentHTML("beforeend", `
  <section class="lv" id="layoutView" hidden></section>
  <div class="dash">
    <section class="dash-main" aria-labelledby="ctl-h">
      <h2 id="ctl-h" class="sr-only">Controllers</h2>
      <div class="card-grid" id="cards" aria-busy="true"></div>
      <section class="dev-sec" id="dev-sec" aria-labelledby="dev-h" hidden>
        <div class="dev-sec-head"><h2 id="dev-h" class="px-label">Home Assistant</h2><span class="dev-sec-sub" id="dev-sub"></span><span class="spacer"></span>
          <button class="btn btn-sm btn-ghost" type="button" data-add-dev>${icon("plus")}<span>Add device</span></button></div>
        <div class="dev-grid" id="dev-cards"></div>
      </section>
    </section>
    <aside class="dash-side" aria-label="Shows, schedules and activity">
      <section class="card side-card" id="showsCard" aria-labelledby="shows-h" hidden>
        <div class="card-head"><span class="px-label" id="shows-h">Shows</span><span class="spacer"></span><a class="btn btn-xs btn-ghost" href="shows.html">All shows ${icon("chevron-right")}</a></div>
        <div class="card-body"></div>
      </section>
      <section class="card side-card">
        <div class="card-head"><span class="px-label">Coming up</span><span class="spacer"></span><a class="btn btn-xs btn-ghost" href="schedules.html">All schedules ${icon("chevron-right")}</a></div>
        <div class="card-body" id="upcoming"><div class="sk-line" style="width:70%"></div><div class="sk-line" style="width:50%;margin-top:10px"></div><div class="sk-line" style="width:60%;margin-top:10px"></div></div>
      </section>
      <section class="card side-card">
        <div class="card-head"><span class="px-label">Recent activity</span></div>
        <div class="card-body" id="activity"><div class="sk-line" style="width:80%"></div><div class="sk-line" style="width:55%;margin-top:10px"></div></div>
      </section>
    </aside>
  </div>`);

const cardsEl = main.querySelector("#cards");
let controllers = [], statuses = {}, schedules = [], loaded = false;
let devices = [], devStatus = {}, settings = null, colorSetList = [];
const cards = new Map();          // id → card api
const devCards = new Map();       // device id → card api
const layoutView = createLayoutView(main.querySelector("#layoutView"), { controllers: () => controllers, status: id => statuses[id] });
// start a show from here (the same player as the Shows page)
const showsBox = showsCard(main.querySelector("#showsCard"), { soundFromServer: () => settings?.shows?.sound === "server" });

/* ---------------------------------------------------------- data */
async function loadAll() {
  try {
    const [c, s, st, dv, ds] = await Promise.all([api.controllers.list(), api.status().catch(() => ({})), api.settings.get().catch(() => null),
      api.devices.list().catch(() => null), api.devices.status().catch(() => ({}))]);
    controllers = c.controllers.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    statuses = s || {};
    if (dv) devices = sortDevices(dv.devices);
    devStatus = ds || {};
    settings = st; colorSetList = colorSetsFrom(st?.colorSets); showsBox.render();
    // a fresh install (no controllers, setup never started) goes to the setup wizard
    if (st && !st.onboarded && !st.setupStep && !controllers.length && !devices.length && !loaded) { location.replace("setup.html"); return; }
    if (st) setupBanner(st);
    loaded = true;
    try { localStorage.setItem(SK_KEY, String(controllers.length)); } catch {}
    renderCards(); renderDevices();
  } catch (e) {
    cardsEl.setAttribute("aria-busy", "false");
    cardsEl.innerHTML = `<div class="empty" style="grid-column:1/-1"><div class="empty-art">${icon("wifi-off", { size: 64 })}</div>
      <div class="empty-title">Can't reach the Glowsmith server</div><p class="empty-text">${esc(e.message)}</p>
      <div class="empty-actions"><button class="btn" type="button" data-retry>${icon("refresh")}<span>Try again</span></button></div></div>`;
    cardsEl.querySelector("[data-retry]").onclick = e2 => withBusy(e2.currentTarget, loadAll());
  }
  loadSide();
}
async function loadSide() {
  const up = main.querySelector("#upcoming"), act = main.querySelector("#activity");
  try {
    const [{ schedules: sc }, { next }] = await Promise.all([api.schedules.list(), api.schedules.upcoming(7)]);
    schedules = sc;
    const items = next.slice(0, 6).map(n => ({ ...n, s: sc.find(x => x.id === n.scheduleId) })).filter(x => x.s);
    up.innerHTML = items.length ? `<ol class="timeline">${items.map(({ at, s }) => `
        <li><span class="tl-time"><b>${esc(fmt.time(at))}</b><span>${esc(fmt.day(at))}</span></span>
          <span class="tl-ic">${icon(actionIcon(s.action))}</span>
          <span class="tl-main"><span class="truncate tl-name">${esc(s.name)}</span>
            <span class="tl-sub">${esc(actionText(s.action, ps => nameFor(s.controllers[0], ps)))} · ${(s.controllers || []).map(id => dotFor(id)).join("")}${(s.devices || []).map(id => devDotFor(id)).join("")}</span></span></li>`).join("")}</ol>`
      : `<div class="empty compact"><div class="empty-text">Nothing scheduled this week.</div><a class="btn btn-sm" href="schedules.html#new">${icon("plus")}<span>New schedule</span></a></div>`;
  } catch (e) { up.innerHTML = `<p class="small bad">Couldn't load schedules: ${esc(e.message)}</p>`; }
  try {
    const { entries } = await api.log(6);
    act.innerHTML = entries.length ? `<ul class="activity">${entries.map(en => `<li><span class="status-dot" data-state="${en.ok ? "online" : "error"}" title="${esc(en.deviceId ? devices.find(d => d.id === en.deviceId)?.name || "" : en.controllerId ? controllers.find(c => c.id === en.controllerId)?.name || "" : "")}"></span>
        <span class="grow"><span class="act-msg">${esc(en.msg)}</span><span class="act-at">${esc(fmt.relTime(en.at))}</span></span></li>`).join("")}</ul>`
      : `<p class="small dim">No activity yet.</p>`;
  } catch (e) { act.innerHTML = `<p class="small bad">Couldn't load activity: ${esc(e.message)}</p>`; }
}
const nameFor = (cid, ps) => cachedPresets(cid)?.list?.find(p => p.id === ps)?.name;
const dotFor = id => { const c = controllers.find(x => x.id === id); return c ? `<span class="mini-dot" style="background:${esc(c.color)}" title="${esc(c.name)}"></span>` : ""; };
const devDotFor = id => { const d = devices.find(x => x.id === id); return d ? `<span class="mini-dot is-dev" style="background:${esc(d.color)}" title="${esc(d.name)}"></span>` : ""; };

/* ------------------------------------------------- setup banner */
// Not set up yet but already in use (an upgrade from before the setup wizard, or setup
// left half way): a one-time banner. Dismissing it counts as set up.
function setupBanner(st) {
  let el = main.querySelector("#setup-banner");
  if (st.onboarded) { el?.remove(); return; }
  if (el) return;
  const resume = !!st.setupStep;
  el = h("section", { class: "card setup-banner", id: "setup-banner", "aria-labelledby": "setup-banner-t" });
  const sw = ["#ff3030", "#30ff60", "#ffd040", "#3080ff", "#ff40c0"];
  el.innerHTML = `<span class="setup-banner-art csp-strip" aria-hidden="true">${sw.map(c => `<i style="--c:${c}"></i>`).join("")}</span>
    <div class="setup-banner-text"><b id="setup-banner-t">${resume ? "Finish setting up" : "Choose your holidays and teams"}</b>
      <span>${resume ? "Pick up the setup where you left it." : "Pick which holidays and sports teams get ready-made color sets in the Forge."}</span></div>
    <div class="setup-banner-actions"><a class="btn btn-sm btn-primary" href="${resume ? "setup.html" : "setup.html?step=holidays"}">${resume ? "Continue setup" : "Choose"}</a>
      <button class="icon-btn icon-btn-sm ghost" type="button" data-dismiss aria-label="Dismiss">${icon("x")}</button></div>`;
  el.querySelector("[data-dismiss]").onclick = async () => {
    el.remove();
    try { await api.settings.put({ onboarded: true, setupStep: null }); } catch (e) { toast("Couldn't save: " + e.message, { kind: "error" }); }
  };
  main.querySelector("#layoutView").before(el);
}

/* --------------------------------------------------------- cards */
function renderCards() {
  cardsEl.setAttribute("aria-busy", "false");
  allOn.disabled = allOff.disabled = !controllers.length && !devices.length;
  if (!controllers.length && devices.length) {
    // only Home Assistant devices so far: a slim invitation instead of the big empty state
    for (const c of cards.values()) c.destroy(); cards.clear();
    cardsEl.innerHTML = `<div class="card house-invite dash-ctl-invite" style="grid-column:1/-1"><span class="house-invite-art">${icon("controller", { size: 24 })}</span>
      <div class="house-invite-text"><b>No WLED controllers yet</b><span>Add your WLED lights to see them here with live previews and scenes.</span></div>
      <div class="house-invite-actions"><button class="btn btn-sm btn-primary" type="button" data-add>${icon("plus")}<span>Add controller</span></button></div></div>`;
    cardsEl.querySelector("[data-add]").onclick = () => openControllerDialog({ onSaved: () => loadAll() });
    return;
  }
  if (!controllers.length) {
    for (const c of cards.values()) c.destroy(); cards.clear();
    cardsEl.innerHTML = `<div class="empty dash-empty" style="grid-column:1/-1">
      <div class="empty-art">${icon("controller", { size: 64 })}</div>
      <div class="empty-title">Add your first WLED controller</div>
      <p class="empty-text">Glowsmith can find controllers on your network, or you can type an address. Add as many as you like: roofline, tree, windows…</p>
      <div class="empty-actions"><button class="btn btn-primary" type="button" data-add>${icon("search")}<span>Find controllers</span></button>
        <a class="btn btn-ghost" href="settings.html#controllers">${icon("settings")}<span>Settings</span></a></div></div>`;
    cardsEl.querySelector("[data-add]").onclick = () => openControllerDialog({ onSaved: () => loadAll() });
    return;
  }
  cardsEl.querySelectorAll(".empty, .is-skeleton").forEach(x => x.remove());
  const ids = new Set(controllers.map(c => c.id));
  for (const [id, c] of cards) if (!ids.has(id)) { c.destroy(); cards.delete(id); }
  controllers.forEach((c, i) => {
    let card = cards.get(c.id);
    if (!card) { card = makeCard(c); cards.set(c.id, card); }
    card.setController(c);
    card.setStatus(statuses[c.id]);
    if (cardsEl.children[i] !== card.el) cardsEl.insertBefore(card.el, cardsEl.children[i] || null);
  });
  layoutView.refresh();
}
// as many placeholders as there were controllers last time (1–6), never left behind (renderCards / the error replace them)
const SK_KEY = "glowsmith:dashCount";
const skCount = (() => { try { const n = +localStorage.getItem(SK_KEY); return n > 0 ? Math.min(6, n) : 3; } catch { return 3; } })();
if (!loaded) cardsEl.innerHTML = Array.from({ length: skCount }, (_, i) => i).map(() => `<div class="card ctl-card is-skeleton" aria-hidden="true">
  <div class="ctl-head"><div class="sk-line lg" style="width:45%"></div><div class="sk-block" style="width:52px;height:30px;border-radius:999px"></div></div>
  <div class="sk-block" style="height:12px;margin:14px 16px 0"></div><div class="card-body stack"><div class="sk-line" style="width:60%"></div><div class="sk-line" style="width:90%"></div></div></div>`).join("");

// write markup only when it changed: status and live-state updates arrive often, and
// rewriting identical HTML costs layout, drops focus/hover and restarts transitions
const setHTML = (box, html) => { if (box._html !== html) { box._html = html; box.innerHTML = html; } };
const setText = (box, t) => { if (box.textContent !== t) box.textContent = t; };

const visible = new IntersectionObserver(es => { for (const e of es) e.target._card?.setVisible(e.isIntersecting); }, { rootMargin: "80px" });

function makeCard(ctl) {
  let briHeld = false, briAt = 0;
  let c = ctl, st = null, pending = null, liveMode = "idle", frame = null, presets = cachedPresets(ctl.id)?.list || null, isVisible = false, presetsLoaded = false, presetsError = null;
  const el = h("article", { class: "card ctl-card", "data-id": ctl.id, "aria-labelledby": "cn-" + ctl.id });
  el._card = null;
  el.innerHTML = `
    <div class="ctl-head">
      <div class="ctl-ident">
        <h3 class="ctl-name truncate" id="cn-${esc(ctl.id)}"></h3>
        <div class="ctl-sub"><span class="status-dot"></span><span class="ctl-state"></span></div>
      </div>
      <label class="ctl-power"><span class="sr-only">Power</span><input type="checkbox" class="switch switch-lg switch-good" role="switch"></label>
    </div>
    <div class="ctl-strip">
      <canvas class="led-strip" aria-hidden="true"></canvas>
      <div class="ctl-strip-note" hidden></div>
    </div>
    <div class="ctl-body">
      <div class="ctl-chips"></div>
      <div class="ctl-bri">
        <span class="dim" aria-hidden="true">${icon("sun")}</span>
        <input type="range" class="slider" min="1" max="255" value="128" aria-label="Brightness">
        <output class="tnum small dim">—</output>
      </div>
      <div class="ctl-presets" aria-label="Quick presets"></div>
      <div class="ctl-offline" hidden></div>
    </div>
    <div class="card-foot">
      <a class="btn btn-sm btn-primary" data-studio>${icon("anvil")}<span>Open the Forge</span></a>
      <a class="btn btn-sm btn-ghost" data-wled target="_blank" rel="noopener">${icon("external")}<span>WLED UI</span></a>
      <span class="spacer"></span>
      <button class="icon-btn icon-btn-sm ghost" type="button" data-edit aria-label="Edit controller">${icon("edit")}</button>
    </div>`;
  const q = s => el.querySelector(s);
  const sw = q(".switch"), bri = q(".slider"), out = q("output"), cv = q("canvas"), note = q(".ctl-strip-note"), stateEl = q(".ctl-state"), nameEl = q(".ctl-name");
  const paint = rafThrottle(() => drawStrip(cv, frame));
  // shared with the layout view: one websocket per controller (live-hub.js)
  const link = watchLive(ctl.id, {
    onFrame: f => { if (link.wanted) { frame = f; paint(); } },
    onState: s => { if (!pending) { st = { ...(st || {}), state: { ...(st?.state || {}), on: s.on, bri: s.bri, ps: s.ps, pl: s.pl } }; render(); } },
    onMode: m => { liveMode = m; renderNote(); },
  });

  function setVisible(v) { isVisible = v; syncLive(); if (v) maybeLoadPresets(); }
  function online() { return !!st?.online; }
  function syncLive() {
    const want = isVisible && !document.hidden && online() && st?.state?.on !== false;
    link.want(want);
    if (!want) { frame = null; paint(); }
    renderNote();
  }
  function renderNote() {
    const msg = !st ? "" : !online() ? "" : st.state?.on === false ? "Lights are off" :
      liveMode === "elsewhere" ? "Live view is open on another device" : liveMode === "error" ? "Live view unavailable" :
      liveMode === "connecting" && !frame ? "Connecting…" : "";
    note.hidden = !msg;
    setHTML(note, msg ? `<span>${esc(msg)}</span>${liveMode === "elsewhere" ? `<button class="btn btn-xs btn-subtle" type="button" data-take>Watch here</button>` : ""}` : "");
  }
  note.addEventListener("click", e => { if (e.target.closest("[data-take]")) link.take(); });
  async function maybeLoadPresets() {
    if (presetsLoaded || !online()) return;
    presetsLoaded = true; presetsError = null;
    try { presets = await presetList(ctl.id, { maxAgeMs: 60000 }); }
    catch (e) { presetsLoaded = false; presetsError = e; }
    renderPresets(); renderChips();
  }
  function renderPresets() {
    const box = q(".ctl-presets");
    box.hidden = !!st && !online();
    if (!online() || !presets) {
      // never a skeleton that hangs around: loading, an error with a retry, or nothing
      setHTML(box, !online() ? "" : presetsError ? `<span class="small dim">Couldn't load scenes.</span> <button type="button" class="btn btn-xs btn-ghost" data-reload>${icon("refresh")}<span>Retry</span></button>`
        : presetsLoaded ? `<span class="sk-line" style="width:60%"></span>` : "");
      return;
    }
    // quick-load presets first (WLED's own "ql" labels), then playlists, then scenes
    const list = presets.slice().sort((a, b) => (!!b.ql - !!a.ql) || (b.playlist - a.playlist)).slice(0, 6);
    const cur = st?.state?.pl > 0 ? st.state.pl : st?.state?.ps;
    setHTML(box, list.map(p => `<button type="button" class="chip" data-ps="${p.id}" aria-pressed="${p.id === cur}" title="${esc(p.playlist ? "Playlist: " : "Scene: ")}${esc(p.name)}">${p.playlist ? icon("list") : ""}<span>${esc(p.name)}</span></button>`).join("")
      + (presets.length > 6 ? `<a class="chip" href="studio.html?c=${encodeURIComponent(ctl.id)}" title="All scenes and playlists in the Forge">+${presets.length - 6}</a>` : "")
      || `<span class="small dim">No scenes yet: build one in the Forge.</span>`);
  }
  // an offline card says why and what to do, instead of an empty body
  function renderOffline(state) {
    const box = q(".ctl-offline"), s = st;
    const show = !!s && !s.online && !pending && (state === "offline" || state === "off");
    box.hidden = !show;
    if (!show) { box.innerHTML = ""; return; }
    const outletOff = c.outlet && s.outlet?.state === "off";
    const text = outletOff ? "Its outlet is switched off. Turn it on with the switch above; it takes a few seconds to boot."
      : `Can't reach it at ${c.host}. Check that it's plugged in and on the Wi-Fi.`;
    if (box.dataset.text === text) return;
    box.dataset.text = text;
    box.innerHTML = `<span class="ctl-off-ic" aria-hidden="true">${icon(outletOff ? "plug" : "wifi-off", { size: 24 })}</span>
      <span class="ctl-off-text">${esc(text)}</span>
      ${outletOff ? "" : `<button class="btn btn-xs btn-subtle" type="button" data-recheck>${icon("refresh")}<span>Check again</span></button>`}`;
    box.querySelector("[data-recheck]")?.addEventListener("click", e => withBusy(e.currentTarget, api.controllers.status(c.id, { refresh: true })
      .then(x => { if (x?.id) api_.setStatus(x); if (!x?.online) toast(`${c.name} still isn't answering`, { kind: "error" }); })
      .catch(err => toast(`${c.name}: ${err.message}`, { kind: "error" }))));
  }
  function renderChips() {
    const box = q(".ctl-chips"), s = st, chips = [];
    if (c.outlet) {
      const os = s?.outlet?.state || "unknown";
      chips.push(`<span class="chip ${os === "on" ? "chip-good" : os === "unavailable" ? "chip-bad" : ""}" title="Smart outlet ${esc(c.outlet.entity_id)}">${icon("plug")}<span>Outlet ${esc(os)}</span></span>`);
    }
    if (s?.online && s.live) {
      // realtime: a show (or another app) is streaming pixels; WLED shows them even when it is off
      chips.push(`<a class="chip chip-accent" href="shows.html" title="Showing ${esc(s.live.mode)} frames${s.live.source ? ` from ${esc(s.live.source)}` : ""} instead of its own effect">${icon("music")}<span>Live: ${esc(s.live.mode)}</span></a>`);
    } else if (s?.online && s.state?.on) {
      const id = s.state.pl > 0 ? s.state.pl : s.state.ps;
      const name = id > 0 ? (presets?.find(p => p.id === id)?.name || `Preset ${id}`) : null;
      if (name) chips.push(`<span class="chip chip-accent" title="Playing now">${icon(s.state.pl > 0 ? "list" : "play")}<span>${esc(name)}</span></span>`);
      else chips.push(`<span class="chip" title="Showing a look that isn't saved as a preset">${icon("sparkle")}<span>Custom look</span></span>`);
    }
    setHTML(box, chips.join(""));
    box.hidden = !chips.length;
  }
  function render() {
    const s = st, power = pending?.power || s?.power || "unknown", on = pending ? pending.on : !!(s?.online && s.state?.on);
    if (el.style.getPropertyValue("--ctl") !== (c.color || "#6aa8ff")) el.style.setProperty("--ctl", c.color || "#6aa8ff");
    setText(nameEl, c.name);
    const [state, label] = !s ? ["unknown", "Checking…"]
      : power === "booting" ? ["booting", pending ? "Turning on…" : "Booting…"]
      : power === "shutting-down" ? ["booting", "Turning off…"]
      : pending ? ["booting", pending.on ? "Turning on…" : "Turning off…"]
      : s.online ? (s.state?.on ? ["online", "On"] : ["off", "Off"])
      : c.outlet && s.outlet?.state === "off" ? ["off", "Powered off"]
      : ["offline", "Offline"];
    q(".status-dot").dataset.state = state;
    const extra = s?.online ? [s.info?.leds?.count && `${s.info.leds.count} LEDs`, s.latencyMs != null && `${s.latencyMs} ms`].filter(Boolean).join(" · ")
      : state === "offline" ? (s?.lastSeen ? `last seen ${fmt.relTime(s.lastSeen)}` : (s?.error || "")) : "";
    setHTML(stateEl, `<b>${esc(label)}</b>${extra ? `<span class="dim"> · ${esc(extra)}</span>` : ""}`);
    el.classList.toggle("is-offline", state === "offline");
    el.classList.toggle("is-off", !on);
    // power switch: works when online, or offline-with-outlet (it powers the outlet first)
    const canPower = !!s && (s.online || !!c.outlet) && !pending && power !== "booting" && power !== "shutting-down";
    sw.checked = on || power === "booting";
    sw.disabled = !canPower;
    sw.toggleAttribute("aria-busy", !!pending || power === "booting" || power === "shutting-down");
    sw.setAttribute("aria-label", `Power ${c.name}`);
    sw.title = !s ? "" : !s.online && !c.outlet ? `${c.name} isn't answering` : on ? "Turn off" : "Turn on";
    // brightness
    const b = s?.state?.bri;
    if (b != null && !briHeld && Date.now() - briAt > 800 && +bri.value !== b) { bri.value = b; sliderFill(bri); }
    setText(out, b != null ? fmt.pct(+bri.value) : "—");
    bri.disabled = !(s?.online && on);
    q("[data-studio]").href = "studio.html?c=" + encodeURIComponent(c.id);
    q("[data-wled]").href = "http://" + c.host + "/";
    q(".ctl-bri").hidden = !s?.online;
    q(".ctl-strip").hidden = !!s && !s.online && !pending && power !== "booting";
    renderOffline(state);
    renderChips(); renderPresets(); renderNote();
  }
  // power, optimistic
  sw.addEventListener("change", async () => {
    const on = sw.checked;
    pending = { on, power: on && c.outlet && !st?.online ? "booting" : null }; render();
    try {
      const s = await api.controllers.power(c.id, on);
      pending = null; if (s && s.id) st = s; else if (st?.state) st.state.on = on;
      render(); syncLive(); if (on) maybeLoadPresets();
    } catch (e) {
      pending = null; render();
      toast(`${c.name}: ${e.message}`, { kind: "error", action: { label: "Retry", onClick: () => { sw.checked = on; sw.dispatchEvent(new Event("change")); } } });
    }
  });
  // while dragging, the lights follow (one request at a time); echoes don't move the thumb
  const sendBri = liveSender(async v => {
    try { await wled(c.id).setState({ bri: v }); }
    catch (e) { toast(`${c.name}: couldn't set brightness (${e.message})`, { kind: "error" }); }
  }, 150);
  bri.addEventListener("pointerdown", () => { briHeld = true; });
  for (const ev of ["pointerup", "pointercancel", "change", "blur"]) bri.addEventListener(ev, () => { briHeld = false; briAt = Date.now(); });
  bri.addEventListener("input", () => { sliderFill(bri); setText(out, fmt.pct(+bri.value)); briAt = Date.now(); if (st?.state) st.state.bri = +bri.value; sendBri(+bri.value); });
  q(".ctl-presets").addEventListener("click", async e => {
    if (e.target.closest("[data-reload]")) { maybeLoadPresets(); return; }
    const b = e.target.closest("[data-ps]"); if (!b) return;
    const ps = +b.dataset.ps;
    const box = q(".ctl-presets");
    box.querySelectorAll("[data-ps]").forEach(x => x.setAttribute("aria-pressed", x === b));
    box._html = null;   // patched by hand: the next render rewrites it
    try {
      await withBusy(b, wled(c.id).setState({ ps, on: true }));
      if (st?.state) { const p = presets?.find(x => x.id === ps); st.state.on = true; st.state.ps = ps; st.state.pl = p?.playlist ? ps : -1; }
      render();
    } catch (err) { toast(`${c.name}: ${err.message}`, { kind: "error" }); render(); }
  });
  q("[data-edit]").onclick = () => openControllerDialog({ controller: c, onSaved: () => loadAll() });

  const api_ = {
    el,
    setController(x) { c = x; render(); },
    setStatus(s) { if (!s) return; st = s; if (pending && s.power !== "booting" && s.power !== "shutting-down" && s.online && !!s.state?.on === pending.on) pending = null; render(); syncLive(); if (isVisible) maybeLoadPresets(); },
    setVisible, syncLive,
    destroy() { link.close(); visible.unobserve(el); el.remove(); },
  };
  el._card = api_;
  visible.observe(el);
  render();
  return api_;
}

/* ------------------------------------------- Home Assistant devices */
const devSec = main.querySelector("#dev-sec"), devEl = main.querySelector("#dev-cards");
const sortDevices = l => l.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
// the user's color sets for light cards: the next holiday's first two sets and the first team's colors
function colorSetsFrom(cs) {
  try {
    const groups = studioGroups(cs, new Date()), out = [];
    const hol = groups.find(g => g[0] !== "Teams"), teams = groups.find(g => g[0] === "Teams");
    if (hol) Object.entries(hol[1]).slice(0, 2).forEach(([n, c]) => out.push({ name: `${hol[0]} · ${n}`, colors: c.slice(0, 6) }));
    if (teams) Object.entries(teams[1]).slice(0, 1).forEach(([n, c]) => out.push({ name: n, colors: c.slice(0, 6) }));
    return out;
  } catch { return []; }
}
const editDevice = d => openDeviceDialog({ device: d, onSaved: () => loadAll() });
const addDevice = () => openDeviceDialog({ onSaved: () => loadAll() });
function renderDevices() {
  const haOn = !!(settings?.ha?.url && settings?.ha?.tokenSet);
  devSec.hidden = !devices.length && !haOn;
  const ids = new Set(devices.map(d => d.id));
  for (const [id, c] of devCards) if (!ids.has(id)) { c.destroy(); devCards.delete(id); }
  main.querySelector("#dev-sub").textContent = devices.length ? fmt.plural(devices.length, "device") : "";
  if (!devices.length) {
    devEl.innerHTML = `<div class="card house-invite dev-invite"><span class="house-invite-art">${icon("bulb", { size: 24 })}</span>
      <div class="house-invite-text"><b>Other lights &amp; plugs</b><span>Govee and Hue lights, smart plugs, fans: anything Home Assistant switches can sit here and in schedules.</span></div>
      <div class="house-invite-actions"><button class="btn btn-sm btn-primary" type="button" data-add-dev>${icon("plus")}<span>Add device</span></button></div></div>`;
    return;
  }
  devEl.querySelector(".dev-invite")?.remove();
  devices.forEach((d, i) => {
    let card = devCards.get(d.id);
    if (!card) { card = makeDeviceCard(d, { onEdit: editDevice, colorSets: () => colorSetList }); devCards.set(d.id, card); }
    else card.setDevice(d);
    card.setStatus(devStatus[d.id]);
    if (devEl.children[i] !== card.el) devEl.insertBefore(card.el, devEl.children[i] || null);
  });
}
devSec.addEventListener("click", e => { if (e.target.closest("[data-add-dev]")) addDevice(); });

/* ---------------------------------------------------- all on/off */
async function powerAll(on, btn) {
  await withBusy(btn, async () => {
    const devs = [...devCards.values()];
    const [res, dres] = await Promise.all([
      Promise.allSettled(controllers.map(c => api.controllers.power(c.id, on))),
      Promise.all(devs.map(c => c.power(on))),
    ]);
    const bad = res.map((r, i) => r.status === "rejected" ? controllers[i].name : null).filter(Boolean)
      .concat(dres.map((ok, i) => ok === false ? devs[i].device.name : null).filter(Boolean));
    res.forEach((r, i) => { if (r.status === "fulfilled" && r.value?.id) { statuses[r.value.id] = r.value; cards.get(r.value.id)?.setStatus(r.value); } });
    layoutView.refresh();
    const what = !devs.length ? "All controllers" : !controllers.length ? "All devices" : "Everything";
    if (bad.length) toast(`Couldn't turn ${on ? "on" : "off"}: ${bad.join(", ")}`, { kind: "error" });
    else toast(`${what} ${on ? "on" : "off"}`, { kind: "success" });
  });
}
allOn.onclick = () => powerAll(true, allOn);
allOff.onclick = () => powerAll(false, allOff);

/* ---------------------------------------------------- live updates */
subscribe("status", s => { if (!s?.id) return; statuses[s.id] = s; cards.get(s.id)?.setStatus(s); layoutView.refresh(); });
subscribe("controllers", d => { controllers = (Array.isArray(d) ? d : d?.controllers || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); if (loaded) renderCards(); });
subscribe("device", s => { if (!s?.id) return; devStatus[s.id] = s; devCards.get(s.id)?.setStatus(s); });
subscribe("devices", async d => {
  const l = Array.isArray(d) ? d : d?.devices; if (!l) return;
  devices = sortDevices(l);
  if (devices.some(x => !devStatus[x.id])) Object.assign(devStatus, await api.devices.status().catch(() => ({})));
  if (loaded) { renderDevices(); renderCards(); }
});
subscribe("schedules", () => loadSide());
subscribe("log", () => loadSide());
let hellos = 0;   // the first hello is this page's own connect; later ones are reconnects: catch up
subscribe("hello", () => { if (hellos++ && loaded) loadAll(); });
document.addEventListener("visibilitychange", () => { for (const c of cards.values()) c.syncLive(); });
setInterval(() => { if (!document.hidden) loadSide(); }, 60000);

loadAll();
