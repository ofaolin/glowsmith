// Schedules: list (grouped by time of day), enable toggles, editor sheet,
// run now, the next 7 days, recent log.
import { mountShell, setPageActions } from "./shell.js";
import { api } from "./api.js";
import { subscribe } from "./sse.js";
import { icon, esc, h, toast, fmt, withBusy, confirmDialog, openDialog, DAYS, DAYS_LONG, sliderFill } from "./ui.js";
import { daysText, triggerText, actionText, actionIcon, triggerIcon, seasonText, targetsText } from "./schedule-util.js";
import { kindOf, deviceIcon, view, QUICK_COLORS, rgbToHex, hexToRgb, kelvinGradient, WARM_WHITE_K } from "./device-util.js";
import { presetList, cachedPresets } from "./presets.js";

const main = mountShell({ page: "schedules", title: "Schedules", subtitle: "Run on the server, so they work with every browser closed." });
const newBtn = h("button", { class: "btn btn-primary", type: "button" }); newBtn.innerHTML = `${icon("plus")}<span>New schedule</span>`;
setPageActions([newBtn]);

main.insertAdjacentHTML("beforeend", `
  <div id="locwarn"></div>
  <div class="sched">
    <section aria-labelledby="sl-h"><h2 id="sl-h" class="sr-only">Your schedules</h2><div id="list" aria-busy="true"></div></section>
    <aside class="sched-side" aria-label="Upcoming and recent">
      <section class="card">
        <div class="card-head"><span class="px-label">Next 7 days</span></div>
        <div class="card-body" id="week"><div class="sk-block"></div></div>
      </section>
      <section class="card">
        <div class="card-head"><span class="px-label">Recent runs</span></div>
        <div class="card-body" id="log"><div class="sk-line" style="width:80%"></div></div>
      </section>
    </aside>
  </div>`);
const $ = s => main.querySelector(s);
let schedules = [], controllers = [], devices = [], devStatus = {}, settings = null, upcoming = [], sun = null, loaded = false, shows = [];
const showName = id => shows.find(x => x.id === id)?.name;
const isShowAction = a => a?.type === "show" || a?.type === "show-stop";

async function load() {
  try {
    const [s, c, st, dv, ds, sh] = await Promise.all([api.schedules.list(), api.controllers.list(), api.settings.get().catch(() => null),
      api.devices.list().catch(() => ({ devices: [] })), api.devices.status().catch(() => ({})), api.shows.list().catch(() => ({ shows: [] }))]);
    shows = sh.shows || [];
    schedules = s.schedules; controllers = c.controllers.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); settings = st;
    devices = dv.devices.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); devStatus = ds || {};
    loaded = true; renderList(); renderWarn();
    // names for preset actions (cached per controller; one controller at a time)
    const need = [...new Set(schedules.filter(x => x.action?.type === "preset").flatMap(x => x.controllers || []))];
    Promise.allSettled(need.map(id => presetList(id, { maxAgeMs: 300000 }))).then(() => { renderList(); renderWeek(); });
  } catch (e) {
    $("#list").setAttribute("aria-busy", "false");
    $("#list").innerHTML = `<div class="empty"><div class="empty-art">${icon("wifi-off", { size: 64 })}</div><div class="empty-title">Couldn't load schedules</div>
      <p class="empty-text">${esc(e.message)}</p><div class="empty-actions"><button class="btn" data-retry>${icon("refresh")}<span>Try again</span></button></div></div>`;
    $("#list [data-retry]").onclick = ev => withBusy(ev.currentTarget, load());
  }
  loadSide();
}
async function loadSide() {
  try { const r = await api.schedules.upcoming(7); upcoming = r.next; renderWeek(); } catch (e) { $("#week").innerHTML = `<p class="small bad">${esc(e.message)}</p>`; }
  try {
    const { entries } = await api.log(30);
    const runs = entries.filter(e => e.kind === "schedule" || e.scheduleId);
    const who = e => e.deviceId ? devices.find(d => d.id === e.deviceId) : e.controllerId ? controllers.find(c => c.id === e.controllerId) : null;
    $("#log").innerHTML = runs.length ? `<ul class="log-list">${runs.slice(0, 15).map(e => { const t = who(e); return `<li><span class="status-dot" data-state="${e.ok ? "online" : "error"}"></span>
      <span class="grow"><span class="act-msg">${esc(e.msg)}</span><span class="act-at" style="display:block">${t && !e.msg.includes(t.name) ? `<span class="mini-dot${e.deviceId ? " is-dev" : ""}" style="background:${esc(t.color)}"></span> ${esc(t.name)} · ` : ""}${esc(fmt.dateTime(e.at))}</span></span></li>`; }).join("")}</ul>` : `<p class="small dim">Nothing has run yet.</p>`;
  } catch (e) { $("#log").innerHTML = `<p class="small bad">${esc(e.message)}</p>`; }
}
function renderWarn() {
  const needs = schedules.some(s => s.trigger?.type === "sun") && !settings?.location;
  $("#locwarn").innerHTML = needs ? `<div class="callout callout-warn" style="margin-bottom:var(--s5)">${icon("warning")}<div><b>Sunrise and sunset need your location.</b>
    Schedules that follow the sun won't run until it's set. <div class="callout-actions"><a class="btn btn-sm" href="settings.html#location">${icon("pin")}<span>Set location</span></a></div></div></div>` : "";
}

/* ---------------------------------------------------- list */
const minutesOf = s => {
  const t = s.trigger || {};
  if (t.type === "sun") return (t.event === "sunrise" ? 7 * 60 : 17 * 60) + (+t.offsetMin || 0);
  const [hh, mm] = String(t.time || "0:0").split(":").map(Number); return hh * 60 + mm;
};
const GROUPS = [["Morning", 300, 720], ["Afternoon", 720, 1020], ["Evening", 1020, 1320], ["Night", 1320, 1740]];
const groupOf = m => { const x = m < 300 ? m + 1440 : m; return GROUPS.find(([, a, b]) => x >= a && x < b)?.[0] || "Night"; };
const ctlName = id => controllers.find(c => c.id === id)?.name || "Removed controller";
const devName = id => devices.find(d => d.id === id)?.name || "Removed device";
const ctlDots = ids => ids.map(id => { const c = controllers.find(x => x.id === id); return `<span class="mini-dot" style="background:${esc(c?.color || "#5d6574")}"></span>`; }).join("");
const devDots = ids => (ids || []).map(id => { const d = devices.find(x => x.id === id); return `<span class="mini-dot is-dev" style="background:${esc(d?.color || "#5d6574")}"></span>`; }).join("");
const presetNameFor = s => ps => (s.controllers || []).map(id => cachedPresets(id)?.list?.find(p => p.id === ps)?.name).find(Boolean);
const allTargets = s => [...(s.controllers || []).map(ctlName), ...(s.devices || []).map(devName)].join(", ");

function renderList() {
  const box = $("#list"); box.setAttribute("aria-busy", "false");
  if (!schedules.length) {
    box.innerHTML = `<div class="empty"><div class="empty-art">${icon("calendar", { size: 64 })}</div>
      <div class="empty-title">No schedules yet</div><p class="empty-text">Turn the lights on at sunset, play a scene on weekends, switch everything off at bedtime: the server does it even with every browser closed.</p>
      <div class="empty-actions"><button class="btn btn-primary" data-new>${icon("plus")}<span>New schedule</span></button></div></div>`;
    box.querySelector("[data-new]").onclick = () => openEditor();
    return;
  }
  const sorted = schedules.slice().sort((a, b) => minutesOf(a) - minutesOf(b));
  box.innerHTML = GROUPS.map(([g]) => {
    const items = sorted.filter(s => groupOf(minutesOf(s)) === g);
    if (!items.length) return "";
    return `<div class="sched-group"><span class="px-label">${g}</span><div class="list">${items.map(itemHtml).join("")}</div></div>`;
  }).join("");
}
function itemHtml(s) {
  const next = upcoming.find(u => u.scheduleId === s.id);
  const last = s.lastRun;
  return `<div class="sched-item${s.enabled ? "" : " is-disabled"}" data-id="${esc(s.id)}">
    <span class="sched-when" aria-hidden="true">${icon(triggerIcon(s.trigger))}</span>
    <div class="sched-text">
      <div class="sched-title"><b>${esc(s.name || "Untitled")}</b>${s.season ? `<span class="badge badge-outline" title="Only between these dates">${icon("calendar", { size: 16 })}${esc(seasonText(s.season))}</span>` : ""}</div>
      <div class="sched-meta">
        <span><b class="text-2" style="font-weight:600">${esc(triggerText(s.trigger))}</b> · ${esc(daysText(s.trigger?.days))}</span>
        <span>${icon(actionIcon(s.action))} ${esc(actionText(s.action, presetNameFor(s), showName))}</span>
        ${isShowAction(s.action) ? "" : `<span title="${esc(allTargets(s))}">${ctlDots(s.controllers || [])}${devDots(s.devices)} ${esc(targetsText(s, ctlName, devName))}</span>`}
      </div>
      <div class="sched-meta">
        ${s.enabled && next ? `<span>Next ${esc(fmt.dateTime(next.at))}</span>` : !s.enabled ? `<span>Paused</span>` : ""}
        ${last ? `<span class="sched-last ${last.ok ? "" : "bad"}" title="${esc(last.detail || "")}">${last.ok ? "Last ran" : "Failed"} ${esc(fmt.relTime(last.at))}${last.ok ? "" : ": " + esc(last.detail || "")}</span>` : ""}
      </div>
    </div>
    <div class="sched-end">
      <label class="sw-wrap"><input type="checkbox" class="switch" role="switch" data-toggle ${s.enabled ? "checked" : ""} aria-label="${esc((s.enabled ? "Pause " : "Enable ") + (s.name || "schedule"))}"></label>
      <button class="btn btn-sm btn-subtle" type="button" data-run>${icon("play")}<span>Run now</span></button>
      <button class="icon-btn icon-btn-sm ghost" type="button" data-edit aria-label="Edit ${esc(s.name)}">${icon("edit")}</button>
    </div></div>`;
}
$("#list").addEventListener("click", async e => {
  const row = e.target.closest("[data-id]"); if (!row) return;
  const s = schedules.find(x => x.id === row.dataset.id); if (!s) return;
  if (e.target.closest("[data-edit]")) return openEditor(s);
  const run = e.target.closest("[data-run]");
  if (run) {
    try { await withBusy(run, api.schedules.run(s.id)); toast(`Ran “${s.name}”`, { kind: "success" }); load(); }
    catch (err) { toast(`“${s.name}” failed: ${err.message}`, { kind: "error" }); }
  }
});
$("#list").addEventListener("change", async e => {
  const t = e.target.closest("[data-toggle]"); if (!t) return;
  const s = schedules.find(x => x.id === t.closest("[data-id]").dataset.id);
  const on = t.checked; s.enabled = on; t.setAttribute("aria-busy", "true"); t.disabled = true;
  t.closest(".sched-item").classList.toggle("is-disabled", !on);
  try { await api.schedules.update(s.id, { enabled: on }); toast(on ? `“${s.name}” is on` : `“${s.name}” paused`); loadSide(); }
  catch (err) { s.enabled = !on; t.checked = !on; t.closest(".sched-item").classList.toggle("is-disabled", on); toast(err.message, { kind: "error" }); }
  finally { t.removeAttribute("aria-busy"); t.disabled = false; }
});

/* ---------------------------------------------------- 7 days */
function renderWeek() {
  const days = [...Array(7)].map((_, i) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + i); return d; });
  $("#week").innerHTML = `<div class="week">${days.map(d => {
    const evs = upcoming.filter(u => new Date(u.at).toDateString() === d.toDateString());
    return `<div class="week-day"><span class="wd">${d.toDateString() === new Date().toDateString() ? "<b>Today</b>" : `<b>${DAYS[d.getDay()]}</b>${d.getDate()}`}</span>
      <div class="week-track">${evs.map(u => {
        const s = schedules.find(x => x.id === u.scheduleId); if (!s) return "";
        const t = new Date(u.at), pct = (t.getHours() * 60 + t.getMinutes()) / 1440 * 100;
        const label = `${s.name}: ${actionText(s.action, presetNameFor(s), showName)} at ${fmt.time(t)}`;
        return `<span class="week-ev" tabindex="0" role="img" data-kind="${s.action?.type === "power" && !s.action.on ? "off" : "on"}" style="left:${pct.toFixed(2)}%" title="${esc(label)}" aria-label="${esc(label)}">${icon(actionIcon(s.action))}</span>`;
      }).join("")}</div></div>`;
  }).join("")}
  <div class="week-ticks"><span></span><div><span>12a</span><span>6a</span><span>12p</span><span>6p</span><span>12a</span></div></div></div>
  ${upcoming.length ? "" : `<p class="small dim" style="margin-top:8px">Nothing scheduled in the next 7 days.</p>`}`;
  if (loaded) renderList();
}

/* ---------------------------------------------------- editor */
function blank() {
  return { name: "", enabled: true, controllers: controllers.slice(0, 1).map(c => c.id), devices: controllers.length ? [] : devices.slice(0, 1).map(d => d.id), trigger: { type: "sun", event: "sunset", offsetMin: 0, days: [0, 1, 2, 3, 4, 5, 6] }, season: null, action: { type: "power", on: true } };
}
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function openEditor(orig) {
  const s = structuredClone(orig || blank());
  if (!s.trigger.days) s.trigger.days = [0, 1, 2, 3, 4, 5, 6];
  s.controllers ||= []; s.devices ||= [];
  // the light action keeps what was set for each kind of change, so switching back and forth doesn't lose it
  const la = s.action.type === "light" ? s.action : {};
  const light = { mode: la.effect ? "effect" : la.kelvin ? "white" : "color", rgb: la.rgb || [255, 110, 0], kelvin: la.kelvin || WARM_WHITE_K, effect: la.effect || "", bri: la.bri ?? null };
  const d = h("dialog", { class: "dialog sheet", "aria-labelledby": "se-t" });
  const mSel = (name, val) => `<select class="select" data-${name}-m aria-label="Month">${MONTHS.map((m, i) => `<option value="${i + 1}"${+val === i + 1 ? " selected" : ""}>${m}</option>`).join("")}</select>`;
  const [fm, fd] = (s.season?.from || "11-15").split("-"), [tm, td] = (s.season?.to || "01-10").split("-");
  d.innerHTML = `
    <div class="dialog-head"><h2 id="se-t">${orig ? "Edit schedule" : "New schedule"}</h2><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body stack gap-5">
      <div class="field"><label class="field-label" for="se-name">Name</label><input id="se-name" class="input" maxlength="60" placeholder="Evening lights" value="${esc(s.name)}"></div>
      <div class="field" data-lights-f><span class="field-label" id="se-ctl-l">Lights</span>
        ${devices.length ? `<span class="pick-group-l" id="se-ctl-wl">WLED controllers</span>` : ""}
        <div class="ctl-pick" role="group" aria-labelledby="se-ctl-l${devices.length ? " se-ctl-wl" : ""}">${controllers.map(c => `<button type="button" class="chip" data-ctl="${esc(c.id)}" aria-pressed="${s.controllers.includes(c.id)}"><span class="swatch" style="background:${esc(c.color)}"></span><span>${esc(c.name)}</span></button>`).join("") || `<span class="small dim">${devices.length ? "None yet." : "Add a controller first."}</span>`}</div>
        ${devices.length ? `<span class="pick-group-l" id="se-dev-l">Home Assistant devices</span>
        <div class="ctl-pick dev-pick" role="group" aria-labelledby="se-ctl-l se-dev-l">${devices.map(dv => `<button type="button" class="chip" data-dev="${esc(dv.id)}" aria-pressed="${s.devices.includes(dv.id)}"><span class="swatch" style="background:${esc(dv.color)}"></span>${icon(deviceIcon(dv))}<span>${esc(dv.name)}</span></button>`).join("")}</div>` : ""}</div>
      <div class="field"><span class="field-label" id="se-when-l">When</span>
        <div class="segmented" role="group" aria-labelledby="se-when-l" data-trig>
          <button type="button" data-v="time">${icon("clock")}Time</button><button type="button" data-v="sunrise">${icon("sunrise")}Sunrise</button><button type="button" data-v="sunset">${icon("sunset")}Sunset</button></div>
        <div data-time-f class="row wrap" style="margin-top:8px"><input type="time" class="input" style="max-width:160px" data-time value="${esc(s.trigger.time || "18:00")}" aria-label="Time"></div>
        <div data-sun-f class="row wrap" style="margin-top:8px">
          <div class="input-group" style="max-width:150px"><input type="number" class="input" min="0" max="240" step="5" data-off value="${Math.abs(+s.trigger.offsetMin || 0)}" aria-label="Offset in minutes"><span class="input-addon">min</span></div>
          <select class="select" style="max-width:200px" data-offdir aria-label="Before or after"><option value="-1"${(+s.trigger.offsetMin || 0) < 0 ? " selected" : ""}>before</option><option value="1"${(+s.trigger.offsetMin || 0) >= 0 ? " selected" : ""}>after</option></select>
          <span class="small dim" data-sun-name></span></div>
        <div data-sun-warn></div>
      </div>
      <div class="field"><span class="field-label" id="se-days-l">Days</span>
        <div class="day-chips" role="group" aria-labelledby="se-days-l">${[1, 2, 3, 4, 5, 6, 0].map(i => `<button type="button" class="chip" data-day="${i}" aria-label="${DAYS_LONG[i]}">${DAYS[i]}</button>`).join("")}</div>
        <div class="row wrap" style="margin-top:6px"><button type="button" class="btn btn-xs btn-ghost" data-days="0123456">Every day</button><button type="button" class="btn btn-xs btn-ghost" data-days="12345">Weekdays</button><button type="button" class="btn btn-xs btn-ghost" data-days="06">Weekends</button></div></div>
      <div class="field">
        <div class="form-row" style="min-height:0"><div class="form-row-text"><div class="form-row-title">Only part of the year</div><div class="form-row-sub">For a holiday season, e.g. Nov 15 – Jan 10.</div></div>
          <input type="checkbox" class="switch" role="switch" data-season-on aria-label="Only part of the year" ${s.season ? "checked" : ""}></div>
        <div class="form-grid" data-season-f ${s.season ? "" : "hidden"}>
          <div class="field"><span class="field-label">From</span><div class="row">${mSel("from", fm)}<input type="number" class="input" style="width:76px;flex:none" min="1" max="31" data-from-d value="${+fd}" aria-label="Day"></div></div>
          <div class="field"><span class="field-label">To</span><div class="row">${mSel("to", tm)}<input type="number" class="input" style="width:76px;flex:none" min="1" max="31" data-to-d value="${+td}" aria-label="Day"></div></div>
        </div></div>
      <div class="field"><span class="field-label" id="se-act-l">Do</span>
        <div class="segmented act-seg" role="group" aria-labelledby="se-act-l" data-act>
          <button type="button" data-v="on">${icon("power")}Turn on</button><button type="button" data-v="off">${icon("moon")}Turn off</button><button type="button" data-v="preset">${icon("play")}Preset</button><button type="button" data-v="brightness">${icon("sun")}Brightness</button>${devices.some(dv => kindOf(dv.entities) === "light") ? `<button type="button" data-v="light">${icon("bulb")}Color / scene</button>` : ""}<button type="button" data-v="show">${icon("music")}Show</button></div>
        <div data-show-f class="stack gap-3" style="margin-top:8px" hidden>
          <div class="segmented" role="group" aria-label="Play or stop" data-showmode><button type="button" data-m="play">${icon("play")}Play shows</button><button type="button" data-m="stop">${icon("stop")}Stop the show</button></div>
          <div data-show-play class="stack gap-3">
            ${shows.length ? `<div class="ctl-pick" role="group" aria-label="Shows, in the order they play" data-show-pick>${shows.map(x => `<button type="button" class="chip" data-show="${esc(x.id)}" aria-pressed="false">${icon("music")}<span>${esc(x.name)}</span><b class="sched-order" aria-hidden="true"></b></button>`).join("")}</div>
              <div class="field-hint">They play in the order you pick them.</div>` : `<p class="small dim">No shows yet. <a href="shows.html">Make one on the Shows page</a>.</p>`}
            <label class="check"><input type="checkbox" data-show-loop> Start over after the last one</label>
            <div class="row wrap"><label class="check"><input type="checkbox" data-until-on> Stop at</label><input type="time" class="input" style="max-width:150px" data-until aria-label="Stop the shows at"></div>
          </div>
        </div>
        <div data-preset-f style="margin-top:8px"></div>
        <div data-bri-f class="row" style="margin-top:8px"><input type="range" class="slider" min="1" max="255" data-bri value="${s.action.bri ?? 128}" aria-label="Brightness"><output class="tnum small dim" style="width:40px;text-align:right"></output></div>
        <div data-light-f class="light-act" hidden>
          <div class="segmented" role="group" aria-label="Light color, white or scene" data-lmode>
            <button type="button" data-m="color">${icon("palette")}Color</button><button type="button" data-m="white">${icon("thermo")}White</button><button type="button" data-m="effect">${icon("sparkle")}Scene</button></div>
          <div data-lm="color" class="light-colors">
            <div class="dev-colors" role="group" aria-label="Color">${QUICK_COLORS.map(([n, rgb]) => `<button type="button" class="dev-swatch" data-rgb="${rgb.join(",")}" style="--c:${rgbToHex(rgb)}" aria-label="${n}" title="${n}"></button>`).join("")}
              <label class="dev-swatch dev-swatch-pick" title="Pick any color">${icon("palette")}<input type="color" class="sr-only" data-lpick aria-label="Pick any color"></label></div>
          </div>
          <div data-lm="white" class="row"><span class="dim" aria-hidden="true">${icon("thermo")}</span><input type="range" class="slider slider-kelvin" step="50" data-lk aria-label="White temperature"><output class="tnum small dim" style="width:56px;text-align:right"></output></div>
          <div data-lm="effect"><select class="select" data-lfx aria-label="Scene or effect"></select></div>
          <div class="form-row light-bri" style="min-height:0"><label class="check"><input type="checkbox" data-lbri-on> Dim to</label>
            <input type="range" class="slider" min="1" max="255" data-lbri value="${light.bri ?? 200}" aria-label="Dim level"><output class="tnum small dim" style="width:40px;text-align:right"></output></div>
        </div>
        <div class="field-hint" data-act-hint></div>
      </div>
      <div class="preview-line" data-preview aria-live="polite"></div>
      <p class="field-error" data-err role="alert" hidden></p>
    </div>
    <div class="dialog-foot">
      ${orig ? `<button class="btn btn-danger" type="button" data-del>${icon("trash")}<span>Delete</span></button><span class="spacer"></span>` : ""}
      <button class="btn btn-subtle" type="button" data-close>Cancel</button>
      <button class="btn btn-primary" type="button" data-save>${orig ? "Save" : "Create schedule"}</button>
    </div>`;
  document.body.append(d);
  const q = sel => d.querySelector(sel), qa = sel => [...d.querySelectorAll(sel)];
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => d.remove());

  const trigKind = () => s.trigger.type === "time" ? "time" : s.trigger.event;
  const actKind = () => s.action.type === "power" ? (s.action.on ? "on" : "off") : isShowAction(s.action) ? "show" : s.action.type;
  // the show action keeps its picks while switching between Play and Stop
  const sa = s.action.type === "show" ? s.action : {};
  const showPlay = { shows: sa.shows ? [...sa.shows] : [], loop: !!sa.loop, until: sa.until || null, lastUntil: sa.until || "22:00" };
  const showAction = mode => mode === "stop" ? { type: "show-stop" } : { type: "show", shows: [...showPlay.shows], loop: showPlay.loop, until: showPlay.until };
  function sync() {
    q("[data-err]").hidden = true;      // an old complaint no longer applies once something changed
    qa("[data-trig] button").forEach(b => b.setAttribute("aria-pressed", b.dataset.v === trigKind()));
    q("[data-time-f]").hidden = s.trigger.type !== "time"; q("[data-sun-f]").hidden = s.trigger.type !== "sun";
    q("[data-sun-name]").textContent = s.trigger.type === "sun" ? s.trigger.event : "";
    q("[data-sun-warn]").innerHTML = s.trigger.type === "sun" && !settings?.location ? `<div class="callout callout-warn" style="margin-top:8px">${icon("warning")}<div>Sunrise and sunset need your location. <a href="settings.html#location">Set it in Settings</a>.</div></div>` : "";
    qa("[data-day]").forEach(b => b.setAttribute("aria-pressed", s.trigger.days.includes(+b.dataset.day)));
    qa("[data-ctl]").forEach(b => b.setAttribute("aria-pressed", s.controllers.includes(b.dataset.ctl)));
    qa("[data-dev]").forEach(b => b.setAttribute("aria-pressed", s.devices.includes(b.dataset.dev)));
    const t = targets();
    // options that can't do anything for the chosen lights are dimmed, with the reason as a tooltip
    const why = { preset: !t.ctl.length && t.dev.length ? "WLED controllers only" : "", brightness: !t.ctl.length && t.dev.length && !t.lights.length ? "Needs a controller or a dimmable light" : "",
      light: !t.lights.length ? "Home Assistant lights only" : "" };
    qa("[data-act] button").forEach(b => { const w = why[b.dataset.v]; b.classList.toggle("is-na", !!w); if (w) b.dataset.tip = w; else delete b.dataset.tip; b.title = ""; });
    q("[data-season-f]").hidden = !q("[data-season-on]").checked;
    qa("[data-act] button").forEach(b => b.setAttribute("aria-pressed", b.dataset.v === actKind()));
    q("[data-preset-f]").hidden = s.action.type !== "preset"; q("[data-bri-f]").hidden = s.action.type !== "brightness";
    q("[data-light-f]").hidden = s.action.type !== "light";
    if (s.action.type === "light") syncLight(t);
    const sh = isShowAction(s.action);
    q("[data-show-f]").hidden = !sh; q("[data-lights-f]").hidden = sh;
    if (sh) {
      qa("[data-showmode] button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.m === (s.action.type === "show-stop" ? "stop" : "play"))));
      q("[data-show-play]").hidden = s.action.type !== "show";
      qa("[data-show]").forEach(b => { const i = showPlay.shows.indexOf(b.dataset.show); b.setAttribute("aria-pressed", String(i >= 0)); b.querySelector(".sched-order").textContent = i >= 0 && showPlay.shows.length > 1 ? String(i + 1) : ""; });
      q("[data-show-loop]").checked = showPlay.loop;
      q("[data-until-on]").checked = !!showPlay.until; q("[data-until]").disabled = !showPlay.until; q("[data-until]").value = showPlay.until || showPlay.lastUntil;
    }
    const bri = q("[data-bri]"); sliderFill(bri); bri.nextElementSibling.textContent = fmt.pct(+bri.value);
    q("[data-act-hint]").innerHTML = hint(t);
    const ctlTxt = sh ? (s.action.type === "show" ? showPlay.shows.map(id => showName(id) || "?").join(" → ") || "no shows chosen" : "whatever is playing")
      : s.controllers.length || s.devices.length ? [...s.controllers.map(ctlName), ...s.devices.map(devName)].join(", ") : "nothing chosen";
    q("[data-preview]").innerHTML = `${icon(triggerIcon(s.trigger))}<span><b>${esc(daysText(s.trigger.days))}</b>, ${esc(triggerText(s.trigger).replace(/^At /, "at "))}: ${esc(actionText(s.action, presetNameFor(s), showName).toLowerCase())} · ${esc(ctlTxt)}${q("[data-season-on]").checked ? ` · ${esc(seasonText(readSeason()))}` : ""}</span>`;
  }
  // what the chosen targets are, and what each action does to them
  function targets() {
    const dev = s.devices.map(id => devices.find(x => x.id === id)).filter(Boolean);
    const lights = dev.filter(x => kindOf(x.entities) === "light");
    return { ctl: s.controllers, dev, lights, switches: dev.filter(x => kindOf(x.entities) !== "light") };
  }
  const names = l => l.map(x => x.name).join(", ");
  function hint(t) {
    const a = s.action, out = [];
    if (a.type === "show") return "Each show plays on its own controllers (switched on first). When it ends, they go back to what they were doing.";
    if (a.type === "show-stop") return "Stops the show or list of shows that is playing; the lights go back to what they were doing.";
    if (a.type === "power") {
      if (t.ctl.length) out.push(a.on ? "WLED: switches the outlet on (if it has one), waits for it to boot, then turns the lights on." : "WLED: fades the lights off, then switches the outlet off.");
      if (t.dev.length) out.push(`Home Assistant: turns ${t.dev.length === 1 ? "it" : "them"} ${a.on ? "on" : "off"}.`);
    } else if (a.type === "brightness") {
      if (t.ctl.length || t.lights.length) out.push("Turns them on first if they're off.");
      if (t.switches.length) out.push(`Skipped (on/off only): ${esc(names(t.switches))}.`);
    } else if (a.type === "preset" || a.type === "state") {
      if (t.ctl.length) out.push("Turns the controller on first if it's off.");
      if (t.dev.length) out.push(`<span class="warn">WLED only: ${esc(names(t.dev))} ${t.dev.length === 1 ? "is" : "are"} skipped.</span>`);
    } else if (a.type === "light") {
      if (t.lights.length) out.push("Turns the lights on with this look. Options a light can't do are skipped for it.");
      const skip = [...t.ctl.map(ctlName), ...t.switches.map(x => x.name)];
      if (skip.length) out.push(`<span class="warn">Home Assistant lights only: ${esc(skip.join(", "))} ${skip.length === 1 ? "is" : "are"} skipped.</span>`);
    }
    return out.join(" ");
  }
  // the light action: what the chosen lights can do, from their status
  function lightCaps(t) {
    const vs = t.lights.map(x => view(devStatus[x.id]));
    const effects = [...new Set(vs.flatMap(v => v.effect_list))];
    const ks = vs.filter(v => v.supports.kelvin);
    return { rgb: vs.some(v => v.supports.rgb), kelvin: ks.length > 0, effect: effects.length > 0, effects, known: vs.some(v => v.entities.length),
      min: ks.length ? Math.min(...ks.map(v => v.min_kelvin)) : 2000, max: ks.length ? Math.max(...ks.map(v => v.max_kelvin)) : 6500 };
  }
  function syncLight(t) {
    const c = lightCaps(t);
    // before any status arrived, offer everything; otherwise only what the chosen lights can do
    const ok = { color: !c.known || c.rgb, white: !c.known || c.kelvin, effect: c.effect || light.mode === "effect" && !!light.effect };
    if (!ok[light.mode]) light.mode = ["color", "white", "effect"].find(m => ok[m]) || light.mode;
    qa("[data-lmode] button").forEach(b => { b.hidden = !ok[b.dataset.m]; b.setAttribute("aria-pressed", String(b.dataset.m === light.mode)); });
    q("[data-lmode]").hidden = !Object.values(ok).some(Boolean);
    qa("[data-lm]").forEach(x => { x.hidden = x.dataset.lm !== light.mode || !ok[x.dataset.lm]; });
    const hex = rgbToHex(light.rgb);
    qa(".light-colors [data-rgb]").forEach(b => b.setAttribute("aria-pressed", String(rgbToHex(b.dataset.rgb.split(",").map(Number)) === hex)));
    const pick = q("[data-lpick]"); pick.value = hex; pick.closest("label").style.setProperty("--c", hex);
    const k = q("[data-lk]"); k.min = c.min; k.max = c.max; k.value = Math.min(c.max, Math.max(c.min, light.kelvin)); k.style.setProperty("--track", kelvinGradient(c.min, c.max));
    k.nextElementSibling.textContent = `${k.value} K`; k.setAttribute("aria-valuetext", `${k.value} kelvin`);
    const fx = q("[data-lfx]");
    const sig = JSON.stringify([c.effects, light.effect]);
    if (fx.dataset.sig !== sig) {
      fx.dataset.sig = sig;
      fx.innerHTML = (light.effect ? "" : `<option value="" selected disabled>Choose a scene…</option>`) + c.effects.map(n => `<option${n === light.effect ? " selected" : ""}>${esc(n)}</option>`).join("")
        + (light.effect && !c.effects.includes(light.effect) ? `<option selected>${esc(light.effect)} (not offered now)</option>` : "");
    }
    const bon = q("[data-lbri-on]"), lb = q("[data-lbri]");
    bon.checked = light.bri != null; lb.disabled = light.bri == null; sliderFill(lb);
    lb.nextElementSibling.textContent = light.bri != null ? fmt.pct(+lb.value) : "";
    s.action = lightAction();
  }
  function lightAction() {
    const a = { type: "light" };
    if (light.mode === "color") a.rgb = light.rgb;
    else if (light.mode === "white") a.kelvin = light.kelvin;
    else if (light.effect) a.effect = light.effect;
    if (light.bri != null) a.bri = light.bri;
    return a;
  }
  const readSeason = () => ({ from: `${String(q("[data-from-m]").value).padStart(2, "0")}-${String(+q("[data-from-d]").value || 1).padStart(2, "0")}`, to: `${String(q("[data-to-m]").value).padStart(2, "0")}-${String(+q("[data-to-d]").value || 1).padStart(2, "0")}` });
  let presetsSeq = 0;
  async function renderPresets() {
    const box = q("[data-preset-f]"), seq = ++presetsSeq;
    if (s.action.type !== "preset") return;
    if (!s.controllers.length) { box.innerHTML = `<p class="small dim">Choose a WLED controller first.</p>`; return; }
    box.innerHTML = `<div class="sk-line" style="width:60%"></div>`;
    const lists = await Promise.all(s.controllers.map(id => presetList(id, { maxAgeMs: 30000 }).catch(() => cachedPresets(id)?.list || null)));
    // the action or the controllers changed while loading: a newer call (or none) owns the box
    if (seq !== presetsSeq || s.action.type !== "preset") return;
    // one preset number is used on every chosen controller: list each number with its names
    const byId = new Map();
    lists.forEach((l, i) => (l || []).forEach(p => { if (!byId.has(p.id)) byId.set(p.id, []); byId.get(p.id).push({ ctl: s.controllers[i], name: p.name, playlist: p.playlist }); }));
    const ids = [...byId.keys()].sort((a, b) => a - b);
    const failed = s.controllers.filter((_, i) => !lists[i]);
    if (!ids.length) { box.innerHTML = `<p class="small dim">${failed.length ? "Couldn't load presets from " + esc(failed.map(ctlName).join(", ")) + "." : "These controllers have no presets yet. Save a scene in the Forge first."}</p>`; return; }
    if (!(s.action.ps > 0)) s.action.ps = ids[0];
    box.innerHTML = `<select class="select" data-ps aria-label="Preset">${ids.map(id => {
      const n = byId.get(id), names = [...new Set(n.map(x => x.name))];
      const all = n.length === s.controllers.length;
      return `<option value="${id}"${id === s.action.ps ? " selected" : ""}>${esc(names.join(" / "))}${n.some(x => x.playlist) ? " (playlist)" : ""} · #${id}${all ? "" : " · not on every controller"}</option>`;
    }).join("")}${byId.has(s.action.ps) ? "" : `<option value="${s.action.ps}" selected>Preset #${s.action.ps}</option>`}</select>
    ${s.controllers.length > 1 ? `<div class="field-hint" style="margin-top:6px">WLED presets are numbered per controller; preset #${s.action.ps} is played on each one.</div>` : ""}
    ${failed.length ? `<div class="field-hint warn">Couldn't reach ${esc(failed.map(ctlName).join(", "))}.</div>` : ""}`;
    box.querySelector("[data-ps]").onchange = e => { s.action.ps = +e.target.value; renderPresets(); sync(); };
    sync();
  }

  q("[data-trig]").onclick = e => {
    const b = e.target.closest("button"); if (!b) return;
    const v = b.dataset.v;
    if (v === "time") s.trigger = { type: "time", time: q("[data-time]").value || "18:00", days: s.trigger.days };
    else s.trigger = { type: "sun", event: v, offsetMin: (+q("[data-off]").value || 0) * +q("[data-offdir]").value, days: s.trigger.days };
    sync();
  };
  q("[data-time]").oninput = e => { s.trigger.time = e.target.value; sync(); };
  const setOff = () => { s.trigger.offsetMin = (+q("[data-off]").value || 0) * +q("[data-offdir]").value; sync(); };
  q("[data-off]").oninput = setOff; q("[data-offdir]").onchange = setOff;
  d.querySelector(".day-chips").onclick = e => { const b = e.target.closest("[data-day]"); if (!b) return; const i = +b.dataset.day; s.trigger.days = s.trigger.days.includes(i) ? s.trigger.days.filter(x => x !== i) : [...s.trigger.days, i].sort(); sync(); };
  qa("[data-days]").forEach(b => b.onclick = () => { s.trigger.days = b.dataset.days.split("").map(Number); sync(); });
  d.querySelector(".ctl-pick").onclick = e => { const b = e.target.closest("[data-ctl]"); if (!b) return; const id = b.dataset.ctl; s.controllers = s.controllers.includes(id) ? s.controllers.filter(x => x !== id) : [...s.controllers, id]; sync(); renderPresets(); };
  d.querySelector(".dev-pick")?.addEventListener("click", e => { const b = e.target.closest("[data-dev]"); if (!b) return; const id = b.dataset.dev; s.devices = s.devices.includes(id) ? s.devices.filter(x => x !== id) : [...s.devices, id]; sync(); renderPresets(); });
  q("[data-lmode]").onclick = e => { const b = e.target.closest("[data-m]"); if (!b) return; light.mode = b.dataset.m; sync(); };
  q(".light-colors").onclick = e => { const b = e.target.closest("[data-rgb]"); if (!b) return; light.rgb = b.dataset.rgb.split(",").map(Number); sync(); };
  q("[data-lpick]").oninput = e => { light.rgb = hexToRgb(e.target.value); sync(); };
  q("[data-lk]").oninput = e => { light.kelvin = Math.round(+e.target.value / 50) * 50; sync(); };
  q("[data-lfx]").onchange = e => { light.effect = e.target.value.replace(/ \(not offered now\)$/, ""); sync(); };
  q("[data-lbri-on]").onchange = e => { light.bri = e.target.checked ? +q("[data-lbri]").value : null; sync(); };
  q("[data-lbri]").oninput = e => { light.bri = +e.target.value; sync(); };
  q("[data-season-on]").onchange = sync;
  qa("[data-season-f] select, [data-season-f] input").forEach(x => x.oninput = sync);
  q("[data-act]").onclick = e => {
    const b = e.target.closest("button"); if (!b) return; const v = b.dataset.v;
    s.action = v === "on" || v === "off" ? { type: "power", on: v === "on" } : v === "brightness" ? { type: "brightness", bri: +q("[data-bri]").value }
      : v === "light" ? lightAction() : v === "show" ? (isShowAction(s.action) ? s.action : showAction("play")) : { type: "preset", ps: s.action.ps || 0 };
    sync(); renderPresets();
  };
  q("[data-bri]").oninput = e => { s.action.bri = +e.target.value; sync(); };
  q("[data-showmode]").onclick = e => { const b = e.target.closest("[data-m]"); if (!b) return; s.action = showAction(b.dataset.m); sync(); };
  q("[data-show-pick]")?.addEventListener("click", e => {
    const b = e.target.closest("[data-show]"); if (!b) return;
    const id = b.dataset.show;
    showPlay.shows = showPlay.shows.includes(id) ? showPlay.shows.filter(x => x !== id) : [...showPlay.shows, id];
    s.action = showAction("play"); sync();
  });
  q("[data-show-loop]").onchange = e => { showPlay.loop = e.target.checked; s.action = showAction("play"); sync(); };
  q("[data-until-on]").onchange = e => { showPlay.until = e.target.checked ? (q("[data-until]").value || showPlay.lastUntil) : null; s.action = showAction("play"); sync(); };
  q("[data-until]").oninput = e => { if (e.target.value) { showPlay.lastUntil = e.target.value; if (showPlay.until) showPlay.until = e.target.value; } s.action = showAction("play"); sync(); };

  const err = q("[data-err]");
  q("[data-save]").onclick = async e => {
    err.hidden = true;
    s.name = q("#se-name").value.trim();
    const fail = m => { err.textContent = m; err.hidden = false; };
    if (!s.name) { q("#se-name").focus(); return fail("Give the schedule a name."); }
    if (s.action.type === "show" && !s.action.shows.length) return fail("Choose at least one show.");
    if (!isShowAction(s.action) && !s.controllers.length && !s.devices.length) return fail(devices.length ? "Choose at least one controller or device." : "Choose at least one controller.");
    const t = targets();
    if ((s.action.type === "preset" || s.action.type === "state") && !t.ctl.length) return fail("Presets play on WLED controllers. Choose a controller, or pick another action.");
    if (s.action.type === "light" && !t.lights.length) return fail("Color and scenes are for Home Assistant lights. Choose a light, or pick another action.");
    if (s.action.type === "light" && light.mode === "effect" && !light.effect) return fail("Choose a scene.");
    if (s.action.type === "brightness" && !t.ctl.length && !t.lights.length) return fail("Plugs and switches can't dim. Choose a controller or a light.");
    if (!s.trigger.days.length) return fail("Choose at least one day.");
    if (s.action.type === "preset" && !(s.action.ps > 0)) return fail("Choose a preset.");
    s.season = q("[data-season-on]").checked ? readSeason() : null;
    const { id, lastRun, ...body } = s;
    await withBusy(e.currentTarget, async () => {
      try {
        if (orig) await api.schedules.update(orig.id, body); else await api.schedules.create(body);
        toast(orig ? "Schedule saved" : "Schedule created", { kind: "success" }); d.close(); load();
      } catch (ex) { fail(ex.message); }
    });
  };
  q("[data-del]")?.addEventListener("click", async () => {
    if (!(await confirmDialog({ title: "Delete schedule?", message: `“${orig.name}” will stop running. This can't be undone.`, confirmLabel: "Delete", danger: true }))) return;
    try { await api.schedules.remove(orig.id); toast("Schedule deleted"); d.close(); load(); } catch (ex) { toast(ex.message, { kind: "error" }); }
  });
  sync(); renderPresets();
  openDialog(d); q("#se-name").focus();
}
newBtn.onclick = () => openEditor();

subscribe("schedules", () => { if (!document.querySelector("dialog[open]")) load(); else loadSide(); });
subscribe("controllers", () => load());
subscribe("devices", () => { if (!document.querySelector("dialog[open]")) load(); });
subscribe("log", () => loadSide());
let hellos = 0; subscribe("hello", () => { if (hellos++) load(); });
load().then(() => { if (location.hash === "#new") openEditor(); });
