// The timeline editor (timeline.html?s=<show id>): a show made in the app.
//
// Lanes: "All controllers", your groups of controllers, then one lane per
// controller, each with its props under it (the runs and sections of your
// layouts, tl.props: show-props.js; a prop's cue wins on its lights). A cue on a lane is a WLED look (an effect with its settings, or
// a scene saved on that controller) with brightness, fades, a beat look,
// "follow the music" (loudness or bass), and keyframes (values that change
// over the cue). On a controller its own cue wins over a group cue.
// Above the lanes: the time ruler, the song's sections and its waveform.
//
// "Produce the show" (show-autobuild.js) casts Glowsmith's music effects on the
// props from the song's notes, drums, chords and sections. The preview (strips, or your house: your layouts) is
// rendered by WLED's own effect code (the wasm engine) through
// show-timeline.js, the module the server's player streams to the lights.
// Saves on its own (If-Match on the show's updatedAt); "On the lights" plays
// it on the controllers from the playhead, and changes made then apply at once.
import { mountShell } from "./shell.js";
import { api, wled } from "./api.js";
import { subscribe } from "./sse.js";
import { icon, esc, h, toast, withBusy, debounce, clamp, openDialog, promptDialog, confirmDialog, infoTip } from "./ui.js";
import { createEngine } from "../engine/wled-engine.js";
import { LaneRenderer, effectState, beatGrid, barGrid, snapToBeat, laneCues, keyValue, laneMembers, isGroupLane, isDownbeat, ALL_LANE, BEAT_LOOKS, TL_LIMITS } from "./show-timeline.js";
import { findTempo, monoOf, findSections, findDownbeat } from "./beats.js";
import { runInWorker, stopWorker, workerState } from "./beats-worker.js";
import { autoBuild, PRODUCE_OPTIONS, PRODUCE_DEFAULTS } from "./show-autobuild.js";
import { effectDialog, colorSetDialog, drawPicture, paletteCss, saveLook, PICTURE, colorStrip, musicLook, drawMusicPicture, musicColors } from "./timeline-fxpicker.js";
import { MUSIC_FX, AXES } from "./music-fx.js";
import "./fx-meta.js";
const FXM = globalThis.GLOWSMITH_FX;
import { createLayoutView } from "./layout-view.js";
import { housePositions } from "./house-map.js";
import { showProps } from "./show-props.js";
import { outputsEditor, findSong } from "./show-settings.js";
import { where as stemsWhere, separate as separateStems, analyze as analyzeStems, decodeStemFiles, STEM_LABELS } from "./stems.js";
import { SongFollower } from "./show-sync.js";

const SHOW_ID = new URLSearchParams(location.search).get("s") || "";
const main = mountShell({ page: "shows", title: "Timeline", pageHead: false, wide: true });
main.classList.add("tle-page");

// the lane heads' width: a phone's is narrower (asked once; matchMedia per frame costs)
const narrowMq = matchMedia("(max-width: 760px)");
let headW = narrowMq.matches ? 86 : 150;
const HEAD_W = () => headW;
narrowMq.addEventListener("change", () => { headW = narrowMq.matches ? 86 : 150; if (tl && !gone && ui.sc) layout(); });
const PEAKS_PER_S = 200;
const MIN_Z = 2 / 1000, MAX_Z = 600 / 1000;    // px per ms
const DEFAULT_LOOK = () => effectState({ fx: 0, col: [[255, 120, 20], [0, 0, 0], [0, 0, 0]] });
const SLIDER_NAMES = ["Speed", "Intensity", "Custom 1", "Custom 2", "Custom 3"], SLIDER_KEYS = ["sx", "ix", "c1", "c2", "c3"];
const COLOR_NAMES = ["Color 1", "Color 2", "Color 3"];
const BEAT_NAMES = { "": "None", pulse: "Pulse", flash: "Flash", strobe: "Strobe", step: "Color step", chase: "Chase" };
const BEAT_HINTS = { pulse: "Brightens on every beat", flash: "A white flash on every beat", strobe: "On for a moment on every beat, dark between",
  step: "Its colors take turns, one per beat", chase: "On a group lane, the beat runs from controller to controller" };
const KEY_NAMES = { bri: "Brightness", sx: "Speed", ix: "Intensity", col: "Color 1" };
const BEAT_ON_NAMES = { beat: "Every beat", half: "Every half beat", bar: "Every bar", kick: "The kick drum", snare: "The snare", hat: "The hi-hats",
  vocal: "The singing (each note)", bassnote: "Bass notes", guitar: "Guitar notes", piano: "Piano notes", other: "Other instruments' notes" };
// the separated instruments: their colors in the editor, and what "follow the music" calls them
const STEM_COLORS = { vocals: "#ff6ad5", drums: "#ff5c5c", bass: "#ffb86a", guitar: "#7be0a0", piano: "#6aa8ff", other: "#c49bff" };
const STEM_REACT = { vocals: "vocals", drums: "drums", bass: "bassline", guitar: "guitar", piano: "piano", other: "other" };
const stemsPresent = () => Object.keys(tl.stems?.level || {});
let sepJob = null;               // a separation running: { ctrl, promise, watchers, phase, done, total, etaMs, where }
const STAGE_KEY = "glowsmith:timelineStage";
const PROPS_SHUT_KEY = `glowsmith:propsShut:${SHOW_ID}`;   // the controllers whose props are folded away, per show
let propsShut = (() => { try { const v = JSON.parse(localStorage.getItem(PROPS_SHUT_KEY)); return new Set(Array.isArray(v) ? v : []); } catch { return new Set(); } })();

let show = null, tl = null, controllers = [], status = {}, settings = null;
let z = 0.05, playhead = 0, snap = true, sel = new Set(), lastLook = null, selSection = null, lastLane = null, keyParam = "bri";
let undoStack = [], redoStack = [], saving = false, dirty = false, saveError = null, base = null;   // base: updatedAt our copy is based on
let mergeKey = null;             // the gesture the last undo step belongs to (slider drags, nudges): steps of the same one merge
let histSeq = 0;                 // counts the undo steps taken (and undos, redos, timelines adopted): "is the build still the last change?"
let savePromise = null;          // the save in flight
let gone = false;                // the show was deleted (or couldn't load): nothing to edit or save
let mode = "idle";               // idle | preview | lights
let player = { state: "idle" }, playerAt = 0;
let FX = [], FXDATA = [], PAL = [], paletteEngine = null;
const lanes = new Map();         // controllerId → { renderer, canvas, ctx, img, leds }
let song = null;                 // { url, duration, peaks, mono, rate, energy } once decoded
let clock = 0, lastFrameAt = 0, pvStartT = 0, pvStartAt = 0;
let stageMode = (() => { try { return localStorage.getItem(STAGE_KEY) || "strips"; } catch { return "strips"; } })();
let house = null;                 // the dashboard's Layout view, lit by the preview (made the first time House is chosen)
let fxDlg = null;                // the effect dialog while it is open (it follows the cue as it changes)
let baseTl = "";                // the server's timeline (JSON) that `base` stands for: a change to anything else isn't a conflict
let outsDraft = null;            // controllers & LEDs being edited in the Show panel (not saved yet)
let lastBuild = null;            // { options, seed, scope, sets } of the last auto-build (for "Try another")

const $ = s => main.querySelector(s);
const fmtT = (ms, tenths = true) => { const s = Math.max(0, ms) / 1000, m = Math.floor(s / 60); return `${m}:${(s % 60).toFixed(tenths ? 1 : 0).padStart(tenths ? 4 : 2, "0")}`; };
const ctl = id => controllers.find(c => c.id === id);
// id → cue, rebuilt when the cues change (cueMapFor: the array it was built for)
let cueMap = new Map(), cueMapFor = null, cueMapN = -1;
const cueById = id => {
  if (cueMapFor !== tl.cues || cueMapN !== tl.cues.length) { cueMap = new Map(tl.cues.map(c => [c.id, c])); cueMapFor = tl.cues; cueMapN = tl.cues.length; }
  const c = cueMap.get(id);
  return c && c.id === id ? c : tl.cues.find(x => x.id === id);
};
const cueEls = new Map();        // cue id → its element on the lanes
let ui = {};                     // the hot elements (the scroller, the playhead, the time, the canvases), looked up once in build()
// the song's address, with its version: a new upload is a new URL (the browser's cache, the song follower's)
const songUrl = () => {
  if (!show?.audio) return null;
  const v = show.audio.uploadedAt || "", u = api.shows.audioUrl(show.id, v);
  return u.includes("?") ? u : `${u}?v=${encodeURIComponent(v)}`;
};
const rid = p => p + Math.random().toString(36).slice(2, 10);
const newId = () => { let id; do id = rid("q_"); while (tl.cues.some(c => c.id === id)); return id; };
const lookName = c => c.name || c.source?.name || (c.state.gs ? gsName(c.state.gs) : c.state.seg.length > 1 ? `${c.state.seg.length} segments` : FX[c.state.seg[0]?.fx ?? 0] || "Effect");
const rgbHex = c => "#" + (Array.isArray(c) ? c : [0, 0, 0]).slice(0, 3).map(v => (v | 0).toString(16).padStart(2, "0")).join("");
const hexRgb = s => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16));
const order = () => show.outputs.map(o => o.controllerId);
const groupLanes = () => [ALL_LANE, ...(tl.groups || []).map(g => g.id)];
const propsOf = cid => (tl.props || []).filter(p => p.controllerId === cid);
const propById = id => (tl.props || []).find(p => p.id === id) || null;
const isProp = id => !!propById(id);
// every lane top to bottom (a controller's props under it); shown: without the props folded away
const laneOrder = ({ shown = false } = {}) => [...groupLanes(), ...order().flatMap(cid => [cid, ...(shown && propsShut.has(cid) ? [] : propsOf(cid).map(p => p.id))])];
const laneName = id => id === ALL_LANE ? "All controllers" : tl.groups?.find(g => g.id === id)?.name || propById(id)?.name || ctl(id)?.name || "Removed";
const isGroup = id => isGroupLane(tl, id);
const lanesKey = () => JSON.stringify([tl.groups, tl.props || []]);   // what the lanes are drawn for
const sectionEnd = i => tl.sections[i + 1]?.at ?? tl.durationMs;
const b64 = bytes => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const SEC_COLORS = { intro: "#6aa8ff", verse: "#7be0a0", build: "#ffd36a", chorus: "#ff8a5c", break: "#c49bff", outro: "#6aa8ff", drop: "#ff5c8a" };
const secColor = name => SEC_COLORS[String(name || "").toLowerCase().split(/\s/)[0]] || "#9aa4b5";

// ------------------------------------------------------------------ page
main.innerHTML = `<div class="tle" aria-busy="true"><div class="tle-loading"><div class="sk-line" style="width:40%"></div><div class="sk-line" style="width:70%"></div></div></div>`;

async function load() {
  try {
    const [s, c, st, se, p, eng] = await Promise.all([api.shows.get(SHOW_ID), api.controllers.list(), api.status().catch(() => ({})), api.settings.get().catch(() => null),
      api.player.status().catch(() => ({ state: "idle" })), createEngine({ ledCount: 1 })]);
    FX = eng.effects; FXDATA = eng.fxdata; PAL = eng.palettes; paletteEngine = eng;
    controllers = c.controllers; status = st || {}; settings = se;
    if (s.kind !== "timeline") { fail("This show plays an xLights sequence: it has no timeline.", true); return; }
    setShow(s);
    build();
    setPlayer(p);
    loadSong();
    takeProps({ auto: true }).catch(e => console.warn("props:", e));   // a show made before props: take them from the layouts
  } catch (e) { fail(e.status === 404 ? "There's no such show." : e.message, e.status === 404); }
}
function fail(msg, isGone) {
  // nothing plays on, nothing saves: the page is a message now
  gone = true; dirty = false; saving = false;
  if (mode === "preview") { pv?.pause(); }
  mode = "idle"; follower.stop(); stopLoop(); stopWorker(); ui = {};
  document.querySelectorAll("dialog.tle-ab, dialog[aria-labelledby=gd-t], dialog[aria-labelledby=rp-t]").forEach(d => d.close());
  main.innerHTML = `<div class="empty"><div class="empty-art">${icon(isGone ? "music" : "wifi-off", { size: 64 })}</div><div class="empty-title">${isGone ? "Can't edit this show" : "Couldn't load the show"}</div>
    <p class="empty-text">${esc(msg)}</p><div class="empty-actions"><a class="btn" href="shows.html">${icon("music")}<span>Shows</span></a>${isGone ? "" : `<button class="btn btn-primary" data-retry>${icon("refresh")}<span>Try again</span></button>`}</div></div>`;
  main.querySelector("[data-retry]")?.addEventListener("click", () => location.reload());
}

function setShow(s) {
  show = s; base = s.updatedAt; baseTl = JSON.stringify(s.timeline);
  tl = structuredClone(s.timeline);
  tl.groups ||= []; tl.sections ||= []; tl.energy ??= null;
  pruneSel();   // a timeline from elsewhere: what's selected may not be in it (a drag would then move nothing)
  document.title = `${s.name} · Timeline · Glowsmith`;
}
// the selection: only cues (and a section) the timeline has
function pruneSel() {
  const ids = new Set(tl.cues.map(c => c.id));
  for (const id of sel) if (!ids.has(id)) sel.delete(id);
  if (selSection && !tl.sections.some(s => s.id === selSection)) selSection = null;
}

function build() {
  main.innerHTML = `
  <div class="tle">
    <div class="tle-bar" role="toolbar" aria-label="Timeline">
      <a class="icon-btn btn-ghost" href="shows.html" aria-label="Back to Shows" data-tip="Shows">${icon("chevron-left")}</a>
      <div class="tle-title"><b class="truncate">${esc(show.name)}</b><span class="small dim" data-save-state aria-live="polite"></span></div>
      <div class="tle-transport">
        <button class="btn btn-sm" data-preview aria-keyshortcuts="Space">${icon("play")}<span>Preview</span></button>
        <button class="btn btn-sm btn-primary" data-lights>${icon("bulb")}<span>On the lights</span></button>
        <button class="btn btn-sm" data-unblock hidden>${icon("play")}<span>Start sound</span></button>
        <span class="tle-time mono" data-time>0:00.0</span>
      </div>
      <div class="tle-tools">
        <button class="btn btn-sm tle-auto" data-auto>${icon("sparkle")}<span>Auto-build</span></button>
        <button class="btn btn-sm" data-add aria-keyshortcuts="N">${icon("plus")}<span>Cue</span></button>
        <button class="btn btn-sm btn-ghost" data-snap aria-pressed="true" data-tip="Snap to beats (hold Alt to place freely)">${icon("grid")}<span>Snap</span></button>
        <span class="tle-zoom" role="group" aria-label="Zoom">
          <button class="icon-btn icon-btn-sm btn-ghost" data-zoom="-1" aria-label="Zoom out">${icon("minus")}</button>
          <button class="btn btn-sm btn-ghost" data-fit>Fit</button>
          <button class="icon-btn icon-btn-sm btn-ghost" data-zoom="1" aria-label="Zoom in">${icon("plus")}</button></span>
        <button class="icon-btn icon-btn-sm btn-ghost" data-undo aria-label="Undo" aria-keyshortcuts="Meta+Z Control+Z" data-tip="Undo">${icon("undo")}</button>
        <button class="icon-btn icon-btn-sm btn-ghost" data-redo aria-label="Redo" aria-keyshortcuts="Meta+Shift+Z Control+Y" data-tip="Redo">${icon("redo")}</button>
        <button class="btn btn-sm btn-ghost" data-settings>${icon("settings")}<span>Song &amp; settings</span></button>
      </div>
    </div>
    <section class="tle-stage-wrap" aria-label="Preview">
      <div class="segmented tle-stage-mode" role="group" aria-label="Preview on">
        <button type="button" data-stage="strips">${icon("led")}Strips</button><button type="button" data-stage="house">${icon("house")}House</button></div>
      <div class="tle-stage"></div>
      <div class="tle-house" hidden></div>
    </section>
    <div class="tle-main">
      <div class="tle-scroll" tabindex="0" aria-label="Timeline: lanes and cues">
        <div class="tle-content">
          <div class="tle-row tle-ruler"><div class="tle-head small dim">Time</div><div class="tle-track"><canvas class="tle-cv" data-ruler aria-hidden="true"></canvas></div></div>
          <div class="tle-row tle-secrow"><div class="tle-head small dim">Sections<button class="icon-btn icon-btn-sm btn-ghost" data-find-sections aria-label="Find the sections" data-tip="Find the sections in the song">${icon("wave")}</button></div>
            <div class="tle-track" data-sections role="list" aria-label="Sections"></div></div>
          <div class="tle-row tle-wave"><div class="tle-head small dim" data-song-head>Song</div><div class="tle-track"><canvas class="tle-cv" data-wave aria-hidden="true"></canvas></div></div>
          <div class="tle-row tle-inst" hidden><div class="tle-head small dim" data-inst-head>Instruments</div><div class="tle-track"><canvas class="tle-cv" data-inst aria-hidden="true"></canvas></div></div>
          <div class="tle-lanes"></div>
          <div class="tle-playhead" aria-hidden="true"></div>
          <div class="tle-marquee" hidden></div>
        </div>
      </div>
      <aside class="tle-insp card" aria-label="Inspector"></aside>
    </div>
  </div>`;
  const q = s => main.querySelector(s);
  q("[data-preview]").onclick = () => mode === "preview" ? stopPreview() : startPreview();
  q("[data-lights]").onclick = ev => mode === "lights" ? withBusy(ev.currentTarget, api.player.stop().then(r => { if (!r?.replaced) setPlayer(r); }).catch(e => toast(e.message, { kind: "error" }))) : withBusy(ev.currentTarget, playOnLights());
  q("[data-unblock]").onclick = () => { follower.unlock(); follower.sync(true); renderUnblock(); };
  q("[data-add]").onclick = () => addCue();
  q("[data-auto]").onclick = () => autoBuildDialog();
  q("[data-snap]").onclick = e => { snap = !snap; e.currentTarget.setAttribute("aria-pressed", String(snap)); };
  main.querySelectorAll("[data-zoom]").forEach(b => b.onclick = () => zoomBy(+b.dataset.zoom > 0 ? 1.5 : 1 / 1.5));
  q("[data-fit]").onclick = fit;
  q("[data-undo]").onclick = undo; q("[data-redo]").onclick = redo;
  q("[data-settings]").onclick = () => { selSection = null; select([]); $(".tle-insp")?.scrollIntoView({ block: "nearest" }); $(".tle-insp [data-show-name]")?.focus(); };
  q("[data-find-sections]").onclick = e => findSongSections(e.currentTarget);
  // a slider let go, a color picked, a value typed: that gesture's undo step is done (the next change is a new one)
  q(".tle-insp").addEventListener("change", () => { mergeKey = null; });
  q(".tle-stage-mode").onclick = e => { const b = e.target.closest("[data-stage]"); if (b) setStage(b.dataset.stage); };
  const sc = q(".tle-scroll");
  ui = { sc, ph: q(".tle-playhead"), time: q("[data-time]"), ruler: q("[data-ruler]"), wave: q("[data-wave]"), inst: q("[data-inst]"), instHead: q("[data-inst-head]") };
  instHeadFor = ""; lastTimeText = "";
  sc.addEventListener("scroll", redrawSoon, { passive: true });
  // ⌘ + wheel zooms: a trackpad sends several a frame, so they add up and apply once, at the last pointer position
  let wheelDy = 0, wheelX = 0, wheelQueued = false;
  sc.addEventListener("wheel", e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    wheelDy += e.deltaY; wheelX = e.clientX;
    if (wheelQueued) return;
    wheelQueued = true;
    requestAnimationFrame(() => {
      wheelQueued = false;
      if (gone || ui.sc !== sc) return;
      const r = sc.getBoundingClientRect(), x = wheelX - r.left - HEAD_W() + sc.scrollLeft, dy = wheelDy;
      wheelDy = 0;
      zoomAt(z * Math.exp(-dy * 0.002), x / z);
    });
  }, { passive: false });
  // the canvases' heights, known without asking the layout at each draw (the instruments row grows with the stems)
  cvH.clear();
  cvRo = new ResizeObserver(es => { for (const x of es) cvH.set(x.target, x.contentRect.height); redrawSoon(); });
  for (const cv of [ui.ruler, ui.wave, ui.inst]) cvRo.observe(cv);
  for (const sel of ["[data-ruler]", "[data-wave]"]) {
    const cv = q(sel);
    cv.parentElement.addEventListener("pointerdown", e => {
      const seek = ev => setPlayhead(timeAtX(ev.clientX));
      seek(e);
      const mv = ev => seek(ev), up = () => { removeEventListener("pointermove", mv); removeEventListener("pointerup", up); };
      addEventListener("pointermove", mv); addEventListener("pointerup", up);
    });
  }
  q("[data-sections]").addEventListener("pointerdown", onSectionsDown);
  q("[data-sections]").addEventListener("dblclick", e => {
    const el = e.target.closest(".tle-sec");
    if (el) selectSectionCues(el.dataset.sec);
    else addSection(timeAtX(e.clientX));
  });
  new ResizeObserver(() => { layout(); }).observe(sc);
  renderLanes();
  renderSections();
  fit();
  renderInspector();
  renderSaveState();
  renderUndo();
  setStage(stageMode);
  wake();
}

// ------------------------------------------------------------------ lanes, cues, layout
let lanesSig = "";   // the groups and props the lanes were drawn for
// where the show's LEDs are in the house (your layouts, as in the dashboard's view): the effects that cross it
let housePosP = null, housePosFor = "", houseLaid = null;   // houseLaid: some of the show's lights are in a layout
function housePos() {
  const sig = show.outputs.map(o => `${o.controllerId}:${o.leds}`).join(",");
  if (housePosP && housePosFor === sig) return housePosP;
  housePosFor = sig;
  return (housePosP = (async () => {
    const [full, { views }] = await Promise.all([showLayouts(), api.views.list().catch(() => ({ views: [] }))]);
    houseLaid = full.length > 0;
    return housePositions({ layouts: full, items: views.find(v => v.id === "main")?.items || null, outputs: show.outputs });
  })().catch(() => housePositions({ outputs: show.outputs })));
}
// the layouts with any of the show's controllers in them (in full: runs, sections)
async function showLayouts() {
  const { layouts: list } = await api.layouts.list();
  const ids = new Set(show.outputs.map(o => o.controllerId));
  const full = await Promise.all(list.filter(l => (l.controllers || []).some(id => ids.has(id))).map(l => api.layouts.get(l.id).catch(() => null)));
  return full.filter(Boolean);
}
// props: the runs and sections of your layouts, taken again (the show keeps its own copy, tl.props)
async function takeProps({ auto = false } = {}) {
  const layouts = await showLayouts();
  if (auto && (!layouts.length || tl.props?.length)) return;
  const props = showProps({ layouts, outputs: show.outputs }), ids = new Set(props.map(p => p.id));
  if (auto && !props.length) return;
  const keep = id => !id.startsWith("p_") || ids.has(id);
  const before = tl.cues.length;
  edit(t => {
    t.props = props;
    for (const g of t.groups) g.controllerIds = g.controllerIds.filter(keep);
    const empty = new Set(t.groups.filter(g => !g.controllerIds.length).map(g => g.id));
    t.groups = t.groups.filter(g => !empty.has(g.id));
    t.cues = t.cues.filter(c => keep(c.controllerId) && !empty.has(c.controllerId));
  }, { undoable: !auto });
  if (auto) return;
  housePosP = null;   // the layouts changed: where the lights are, again
  housePos().then(p => { for (const [id, l] of lanes) l.renderer?.setPositions(p.get(id)); drawStage(true); });
  const dropped = before - tl.cues.length;
  toast(`Props updated: ${props.length}${dropped ? ` · ${dropped === 1 ? "1 cue" : `${dropped} cues`} removed with ${dropped === 1 ? "its prop" : "their props"}` : ""}`, { kind: dropped ? "info" : "success", ...(dropped ? { timeout: 8000 } : {}) });
}
function renderLanes() {
  lanesSig = lanesKey();
  for (const l of lanes.values()) l.renderer?.destroy();
  lanes.clear();
  const box = $(".tle-lanes"), stage = $(".tle-stage");
  if (!show.outputs.length) {
    box.innerHTML = `<div class="tle-empty small">No controllers yet: add them in <b>Song &amp; settings</b>.</div>`;
    stage.innerHTML = "";
    return;
  }
  const groupRow = id => {
    const n = laneMembers(tl, id, order()).length;
    return `<div class="tle-row tle-lane is-group" data-lane="${esc(id)}">
      <div class="tle-head"><button type="button" class="tle-ghead" data-group="${esc(id)}" ${id === ALL_LANE ? `data-tip="Cues here play on every controller"` : `aria-label="Edit the group ${esc(laneName(id))}"`}>${icon(id === ALL_LANE ? "grid" : "layers", { size: 14 })}<span class="truncate">${esc(laneName(id))}</span><small class="dim">${n}</small></button></div>
      <div class="tle-track" role="list" aria-label="${esc(laneName(id))} cues"></div></div>`;
  };
  // the beat grid: one canvas behind every lane (drawGrid), not a background per track
  box.innerHTML = `<canvas class="tle-cv tle-grid" data-grid aria-hidden="true"></canvas>` + groupLanes().map(groupRow).join("")
    + `<div class="tle-row tle-addrow"><div class="tle-head"><button type="button" class="btn btn-xs btn-ghost" data-add-group>${icon("plus", { size: 12 })}<span>Group</span></button></div><div class="tle-track tle-track-none"></div></div>`
    + show.outputs.map(o => {
      const c = ctl(o.controllerId), ps = propsOf(o.controllerId), shut = propsShut.has(o.controllerId);
      return `<div class="tle-row tle-lane${ps.length ? " has-props" : ""}" data-lane="${esc(o.controllerId)}">
      <div class="tle-head">${ps.length ? `<button type="button" class="tle-disc" data-props="${esc(o.controllerId)}" aria-expanded="${!shut}" aria-label="${esc(c?.name || "Controller")}: props" data-tip="${shut ? "Show" : "Hide"} its props">${icon(shut ? "chevron-right" : "chevron-down", { size: 12 })}</button>` : ""}<span class="mini-dot" style="background:${esc(c?.color || "#888")}"></span><span class="truncate">${esc(c?.name || "Removed")}</span><small class="dim">${o.leds}</small></div>
      <div class="tle-track" role="list" aria-label="${esc(c?.name || "Lane")} cues"></div></div>`
        + ps.map(p => { const n = p.ranges.reduce((k, [a, b]) => k + b - a, 0), sub = p.parent && ps.some(x => x.id === p.parent);
          return `<div class="tle-row tle-lane is-prop${sub ? " is-sub" : ""}" data-lane="${esc(p.id)}" data-of="${esc(o.controllerId)}"${shut ? " hidden" : ""}>
      <div class="tle-head" title="${esc(`${c?.name || ""} · ${p.name} · LEDs ${p.ranges.map(([a, b]) => `${a}-${b - 1}`).join(", ")}`)}"><span class="truncate">${esc(p.name)}</span><small class="dim">${n}</small></div>
      <div class="tle-track" role="list" aria-label="${esc(p.name)} cues"></div></div>`; }).join("");
    }).join("");
  stage.innerHTML = show.outputs.map(o => `<div class="tle-strip"><span class="truncate small">${esc(ctl(o.controllerId)?.name || "Removed")}</span><canvas width="${o.leds}" height="1" data-strip="${esc(o.controllerId)}" aria-label="Preview of ${esc(ctl(o.controllerId)?.name || "")}" role="img"></canvas></div>`).join("");
  for (const o of show.outputs) {
    const canvas = stage.querySelector(`[data-strip="${CSS.escape(o.controllerId)}"]`);
    const entry = { renderer: null, canvas, ctx: canvas.getContext("2d"), img: null, leds: o.leds };
    entry.img = entry.ctx.createImageData(o.leds, 1);
    lanes.set(o.controllerId, entry);
    LaneRenderer.create({ createEngine, leds: o.leds, timeline: tl, controllerId: o.controllerId, order: order(), at: playhead }).then(r => {
      if (lanes.get(o.controllerId) !== entry) { r.destroy(); return; }
      entry.renderer = r;
      r.onEngine = () => { if (mode === "idle") drawStage(true); };   // a prop's engine is ready
      housePos().then(p => { if (lanes.get(o.controllerId) === entry) { r.setPositions(p.get(o.controllerId)); drawStage(true); } });
      drawStage(true);
    }).catch(e => console.warn("preview engine:", e));
  }
  for (const track of main.querySelectorAll(".tle-lane .tle-track")) {
    track.addEventListener("pointerdown", onTrackDown);
    track.addEventListener("dblclick", e => { if (e.target === track) addCue({ lane: track.parentElement.dataset.lane, at: timeAtX(e.clientX) }); });
  }
  box.querySelectorAll("[data-group]").forEach(b => b.onclick = () => { if (b.dataset.group !== ALL_LANE) groupDialog(b.dataset.group); });
  box.querySelectorAll("[data-props]").forEach(b => b.onclick = () => toggleProps(b.dataset.props));
  box.querySelector("[data-add-group]").onclick = () => groupDialog(null);
  ui.grid = box.querySelector("[data-grid]");
  cvRo?.observe(ui.grid);
  renderCues();
  laidFor = "";   // new tracks: their widths and the beat grid come with the next layout
  if (stageMode === "house") setStage("house");
}

// fold a controller's props away (or show them again): remembered per show
function toggleProps(cid) {
  propsShut.has(cid) ? propsShut.delete(cid) : propsShut.add(cid);
  try { localStorage.setItem(PROPS_SHUT_KEY, JSON.stringify([...propsShut])); } catch {}
  const shut = propsShut.has(cid), b = main.querySelector(`[data-props="${CSS.escape(cid)}"]`);
  for (const row of main.querySelectorAll(`.tle-lane[data-of="${CSS.escape(cid)}"]`)) row.hidden = shut;
  if (b) { b.setAttribute("aria-expanded", String(!shut)); b.dataset.tip = `${shut ? "Show" : "Hide"} its props`; b.innerHTML = icon(shut ? "chevron-right" : "chevron-down", { size: 12 }); }
}

// the cues on the lanes: an element per cue, kept; one is filled again only when its cue (or how it's selected) changed
const byStart = (a, b) => a.at - b.at || (a.id < b.id ? -1 : 1);
let shownSel = new Set();        // the cues drawn as selected
const selMark = id => sel.has(id) ? (sel.size === 1 ? "1" + keyParam : "m") : "";
function fillCue(el, c, mark) {
  const on = !!mark;
  el.className = "tle-cue" + (on ? " is-sel" : "");
  el.setAttribute("aria-selected", String(on));
  el.setAttribute("aria-label", `${lookName(c)}, ${fmtT(c.at)} to ${fmtT(c.at + c.dur)}`);
  const marks = [c.beat ? `<span class="tle-cue-beat" title="${esc(BEAT_NAMES[c.beat])} on the beat">♪</span>` : "", c.react ? `<span class="tle-cue-mark" title="Follows the ${c.react.to === "bass" ? "bass" : "loudness"}">${icon("wave", { size: 10 })}</span>` : "", c.keys ? `<span class="tle-cue-mark" title="Changes over the cue">◆</span>` : ""].join("");
  el.innerHTML = `<span class="tle-cue-sw" style="background:${cueSwatch(c)}"></span><span class="tle-cue-name truncate">${esc(lookName(c))}</span>${marks}
    ${c.fadeIn ? `<i class="tle-fade tle-fade-in" style="width:${(c.fadeIn / c.dur) * 100}%"></i>` : ""}${c.fadeOut ? `<i class="tle-fade tle-fade-out" style="width:${(c.fadeOut / c.dur) * 100}%"></i>` : ""}
    ${mark[0] === "1" ? keyOverlay(c) : ""}
    <span class="tle-cue-h tle-cue-l" data-edge="l"></span><span class="tle-cue-h tle-cue-r" data-edge="r"></span>`;
  el._mark = mark;
}
function renderCues() {
  const byLane = new Map();
  for (const c of tl.cues) { let a = byLane.get(c.controllerId); if (!a) byLane.set(c.controllerId, a = []); a.push(c); }
  const seen = new Set(), focused = document.activeElement?.closest?.(".tle-cue");
  for (const track of main.querySelectorAll(".tle-lane .tle-track")) {
    const want = (byLane.get(track.parentElement.dataset.lane) || []).sort(byStart).map(c => {
      seen.add(c.id);
      let el = cueEls.get(c.id);
      if (!el) { el = h("div", { class: "tle-cue", "data-cue": c.id, role: "listitem", tabindex: "0" }); cueEls.set(c.id, el); }
      const json = JSON.stringify(c), mark = selMark(c.id);
      if (el._json !== json || el._mark !== mark) { fillCue(el, c, mark); el._json = json; positionCue(el, c); }
      return el;
    });
    const kids = track.children;
    if (kids.length !== want.length || want.some((el, i) => kids[i] !== el)) track.replaceChildren(...want);
  }
  for (const [id, el] of cueEls) if (!seen.has(id)) { el.remove(); cueEls.delete(id); }
  shownSel = new Set(sel);
  // a cue that moved in the page (to another lane) keeps the keyboard's focus
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}
// only what the selection changed: the cues selected before and now
function paintSel() {
  for (const id of new Set([...shownSel, ...sel])) {
    const el = cueEls.get(id), c = el && cueById(id), mark = selMark(id);
    if (c && el._mark !== mark) fillCue(el, c, mark);
  }
  shownSel = new Set(sel);
}
function cueSwatch(c) {
  if (c.state.gs) { const cols = musicColors(c.state.gs).slice(0, 6).map(rgbHex); return cols.length > 1 ? `linear-gradient(90deg, ${cols.join(", ")})` : cols[0] || "#444"; }
  const s = c.state.seg[0] || {};
  if (c.state.seg.length > 1) return `linear-gradient(90deg, ${c.state.seg.slice(0, 6).map(x => rgbHex(x.col?.[0])).join(", ")})`;
  if (s.pal && paletteEngine) { try { return `linear-gradient(90deg, ${paletteEngine.paletteColors(s.pal, 6).map(rgbHex).join(", ")})`; } catch {} }
  const cols = (s.col || []).map(rgbHex).filter(x => x !== "#000000");
  return cols.length > 1 ? `linear-gradient(90deg, ${cols.join(", ")})` : cols[0] || "#444";
}
// keyframes of the chosen value, drawn on the selected cue (drag the points)
const keyPts = c => (c.keys?.[keyParam] || []).map(([t, v]) => [t / c.dur * 100, keyParam === "col" ? 50 : 100 - v / 255 * 100]);   // in % of the cue
const keyLine = pts => [[0, pts[0][1]], ...pts, [100, pts.at(-1)[1]]].map(p => p.join(",")).join(" ");
function keyOverlay(c) {
  const ks = c.keys?.[keyParam];
  if (!ks?.length) return "";
  const pts = keyPts(c);
  const line = pts.length > 1 ? `<svg class="tle-keyline" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline points="${keyLine(pts)}"/></svg>` : "";
  return `<span class="tle-kf">${line}${ks.map(([t, v], i) => `<span class="tle-key" data-key="${i}" style="left:${pts[i][0]}%;top:${pts[i][1]}%;${keyParam === "col" ? `background:${rgbHex(v)}` : ""}" title="${KEY_NAMES[keyParam]} ${keyParam === "col" ? rgbHex(v) : v} at ${(t / 1000).toFixed(2)} s into the cue"></span>`).join("")}</span>`;
}
function positionCue(el, c) {
  el.style.left = `${c.at * z}px`;
  el.style.width = `${Math.max(4, c.dur * z)}px`;
  el.classList.toggle("is-narrow", c.dur * z < 46);
  el.classList.toggle("is-tiny", c.dur * z < TINY_PX);   // its edges aren't handles: zoom in to stretch it
}
const TINY_PX = 20;
// ids: only these cues (a drag); else every cue and the sections
function positionCues(ids = null) {
  if (ids) { for (const id of ids) { const el = cueEls.get(id), c = el && cueById(id); if (c) positionCue(el, c); } return; }
  for (const [id, el] of cueEls) { const c = cueById(id); if (c) positionCue(el, c); }
  positionSections();
}
function positionSections() {
  for (const el of main.querySelectorAll(".tle-sec")) {
    const i = tl.sections.findIndex(s => s.id === el.dataset.sec);
    if (i < 0) continue;
    el.style.left = `${tl.sections[i].at * z}px`;
    el.style.width = `${Math.max(2, (sectionEnd(i) - tl.sections[i].at) * z)}px`;
  }
}

function layout() {
  const sc = $(".tle-scroll");
  if (!sc) return;
  const w = Math.ceil(tl.durationMs * z);
  main.querySelector(".tle").style.setProperty("--head", `${HEAD_W()}px`);
  $(".tle-content").style.width = `${HEAD_W() + w + 24}px`;
  for (const t of main.querySelectorAll(".tle-track")) t.style.width = `${w}px`;
  positionCues();
  laidFor = layoutKey();
  drawRuler(); placePlayhead();
}

function fit() {
  const sc = $(".tle-scroll");
  if (!sc) return;
  z = clamp((sc.clientWidth - HEAD_W() - 30) / tl.durationMs, MIN_Z, MAX_Z);
  layout();
}
function zoomAt(nz, atMs) {
  const sc = $(".tle-scroll");
  const vx = atMs * z - sc.scrollLeft;
  z = clamp(nz, MIN_Z, MAX_Z);
  layout();
  sc.scrollLeft = atMs * z - vx;
}
function zoomBy(f) {
  const sc = $(".tle-scroll");
  const inView = playhead * z >= sc.scrollLeft && playhead * z <= sc.scrollLeft + sc.clientWidth - HEAD_W();
  zoomAt(z * f, inView ? playhead : (sc.scrollLeft + (sc.clientWidth - HEAD_W()) / 2) / z);
}
function timeAtX(clientX) {
  const track = main.querySelector(".tle-ruler .tle-track");
  return clamp((clientX - track.getBoundingClientRect().left) / z, 0, tl.durationMs);
}

// ------------------------------------------------------------------ sections (song markers: a section runs to the next one)
function renderSections() {
  const track = $("[data-sections]");
  if (!track) return;
  // the same markers: update them in place (a double-click must land on the element the first click hit)
  const els = [...track.querySelectorAll(".tle-sec")];
  if (els.length && els.length === tl.sections.length && els.every((el, i) => el.dataset.sec === tl.sections[i].id)) {
    tl.sections.forEach((s, i) => {
      const el = els[i];
      el.classList.toggle("is-sel", selSection === s.id);
      el.style.setProperty("--sec", secColor(s.name));
      el.firstElementChild.textContent = s.name || "Section";
      el.setAttribute("aria-label", `${s.name || "Section"}, ${fmtT(s.at, false)} to ${fmtT(sectionEnd(i), false)}`);
    });
    positionSections();
    return;
  }
  track.replaceChildren(...tl.sections.map((s, i) => {
    const el = h("div", { class: "tle-sec" + (selSection === s.id ? " is-sel" : ""), "data-sec": s.id, role: "listitem", tabindex: "0",
      "aria-label": `${s.name || "Section"}, ${fmtT(s.at, false)} to ${fmtT(sectionEnd(i), false)}`, style: `--sec:${secColor(s.name)}` });
    el.innerHTML = `<span class="truncate">${esc(s.name || "Section")}</span>${i > 0 ? `<span class="tle-sec-h" data-sec-edge aria-hidden="true"></span>` : ""}`;
    return el;
  }));
  if (!tl.sections.length) track.innerHTML = `<span class="tle-sec-none small dim">${song?.energy ? "No sections yet: find them, or double-click to add one" : "Sections"}</span>`;
  positionSections();
}
function onSectionsDown(e) {
  if (e.button !== 0) return;
  const el = e.target.closest(".tle-sec");
  if (!el) { setPlayhead(timeAtX(e.clientX)); return; }
  const id = el.dataset.sec, i = tl.sections.findIndex(s => s.id === id);
  if (e.target.closest("[data-sec-edge]") && i > 0) {   // move where it starts
    e.preventDefault();
    const before = snapshot();
    const lo = tl.sections[i - 1].at + 500, hi = sectionEnd(i) - 500;
    const mv = ev => { const t = snap && !ev.altKey && tl.bpm ? snapBar(timeAtX(ev.clientX)) : timeAtX(ev.clientX); tl.sections[i].at = Math.round(clamp(t, lo, hi)); positionSections(); };
    const up = () => {
      removeEventListener("pointermove", mv); removeEventListener("pointerup", up);
      mergeKey = null;
      if (snapshot() !== before) { pushUndo(before); changed({ cues: false }); renderSections(); }
    };
    addEventListener("pointermove", mv); addEventListener("pointerup", up);
    return;
  }
  selSection = id; sel.clear(); mergeKey = null;
  if (e.shiftKey) { selectSectionCues(id); return; }
  setPlayhead(tl.sections[i].at);
  renderSections(); paintSel(); renderInspector();
}
const snapBar = t => { if (!(tl.bpm > 0)) return t; const bar = 240000 / tl.bpm, off = tl.beatOffsetMs || 0; return Math.max(0, off + Math.round((t - off) / bar) * bar); };
function selectSectionCues(id) {
  const i = tl.sections.findIndex(s => s.id === id);
  if (i < 0) return;
  const a = tl.sections[i].at, b = sectionEnd(i);
  sel = new Set(tl.cues.filter(c => c.at < b && c.at + c.dur > a && c.at >= a - 50).map(c => c.id));
  selSection = null; mergeKey = null;
  renderSections(); paintSel(); renderInspector();
  if (!sel.size) toast("No cues start in this section yet.");
}
function addSection(at) {
  at = Math.round(snap && tl.bpm ? snapBar(at) : at);
  if (tl.sections.some(s => Math.abs(s.at - at) < 500)) return;
  const s = { id: rid("s_"), at, name: tl.sections.length ? "Section" : "Intro" };
  edit(t => { t.sections.push(s); t.sections.sort((a, b) => a.at - b.at); });
  selSection = s.id; sel.clear();
  renderSections(); paintSel(); renderInspector();
}
async function findSongSections(btn) {
  if (!song?.energy) { toast(show.audio ? "The song is still loading." : "Add the show's song first: Song & settings.", { kind: "error" }); return false; }
  if (tl.sections.length && !await confirmDialog({ title: "Find the sections again?", message: "Your section markers are replaced (your cues stay).", confirmLabel: "Find them" })) return false;
  btn?.setAttribute("aria-busy", "true");
  const found = findSections(song.energy.level, song.energy.stepMs, { bpm: tl.bpm, offsetMs: (tl.beatOffsetMs || 0) + (tl.bpm ? (tl.downbeat || 0) * 60000 / tl.bpm : 0), durationMs: tl.durationMs });
  btn?.removeAttribute("aria-busy");
  edit(t => { t.sections = found.map(s => ({ id: rid("s_"), at: Math.round(s.at), name: s.name })); });
  renderSections();
  toast(`${found.length === 1 ? "1 section" : found.length + " sections"}: ${found.map(s => s.name).join(", ")}`, { kind: "success" });
  return true;
}

// ------------------------------------------------------------------ ruler, waveform, playhead
// what the scroller shows: read once per draw, before any canvas is moved (reading after a write makes the browser lay out again)
const cvH = new Map();   // canvas → its height (from cvRo, a ResizeObserver made in build())
let cvRo = null;
const viewport = () => ({ x0: ui.sc.scrollLeft, w: Math.max(1, ui.sc.clientWidth - HEAD_W()) });
// dx: the canvas sits in a box that starts at the lane heads, not in a track
function visibleRange(cv, { x0, w }, dx = 0) {
  cv.style.left = `${x0 + dx}px`; cv.style.width = `${w}px`;
  const dpr = devicePixelRatio || 1;
  const H = cvH.get(cv) || cv.clientHeight || 24;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(H * dpr); }
  const g = cv.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, H);
  return { g, w, H, t0: x0 / z, t1: (x0 + w) / z, x0 };
}
// the theme's colors, asked once (again when the theme changes)
let cssVars = {};
const css = n => (cssVars[n] ??= getComputedStyle(main).getPropertyValue(n).trim());
document.addEventListener("themechange", () => { cssVars = {}; redrawSoon(); });
function drawRuler(vp = ui.sc && viewport()) {
  const cv = ui.ruler;
  if (!cv || !vp) return;
  const { g, H, t0, t1, x0 } = visibleRange(cv, vp);
  const steps = [100, 250, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000];
  const step = steps.find(s => s * z >= 70) || 60000;
  g.fillStyle = css("--dim") || "#888"; g.strokeStyle = css("--line") || "#444";
  g.font = "10px ui-monospace, monospace"; g.textBaseline = "top";
  if (tl.bpm && (60000 / tl.bpm) * z >= 4) {
    g.fillStyle = css("--accent") || "#f80";
    const bstep = 60000 / tl.bpm;
    beatGrid(tl, t0, t1).forEach(t => {
      const n = Math.round((t - (tl.beatOffsetMs || 0)) / bstep), bar = isDownbeat(tl, n);
      const x = t * z - x0;
      g.globalAlpha = bar ? 0.9 : 0.45;
      g.fillRect(Math.round(x), H - (bar ? 8 : 5), 1, bar ? 8 : 5);
    });
    g.globalAlpha = 1;
  }
  g.fillStyle = css("--text-2") || "#bbb";
  for (let t = Math.floor(t0 / step) * step; t <= t1; t += step) {
    const x = Math.round(t * z - x0) + 0.5;
    g.globalAlpha = 0.5; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, 10); g.stroke(); g.globalAlpha = 1;
    g.fillText(step < 1000 ? fmtT(t) : fmtT(t, false), x + 3, 2);
  }
  drawGrid(vp);
  drawWave(vp);
}
// the beat grid behind the lanes: a line per beat, a stronger one per bar (from the downbeat), when the beats are 4 px apart or more
function drawGrid(vp) {
  const cv = ui.grid;
  if (!cv?.isConnected) return;
  const { g, H, t0, t1, x0 } = visibleRange(cv, vp, HEAD_W());
  if (!tl.bpm || (60000 / tl.bpm) * z < 4) return;
  const bstep = 60000 / tl.bpm, beat = css("--canvas-grid") || "#ffffff14", bar = css("--canvas-grid-major") || "#ffffff2a";
  for (const t of beatGrid(tl, t0, t1)) {
    const n = Math.round((t - (tl.beatOffsetMs || 0)) / bstep);
    g.fillStyle = isDownbeat(tl, n) ? bar : beat;
    g.fillRect(Math.round(t * z - x0), 0, 1, H);
  }
}
function drawWave(vp = ui.sc && viewport()) {
  const cv = ui.wave;
  if (!cv || !vp) return;
  const { g, w, H, x0 } = visibleRange(cv, vp);
  if (!song?.peaks) {
    g.fillStyle = css("--dim") || "#888"; g.font = "11px system-ui, sans-serif"; g.textBaseline = "middle";
    g.fillText(show.audio ? (song?.error ? unreadableText() : "Reading the song…") : "No song yet: add one in Song & settings.", 8, H / 2);
    return;
  }
  const p = song.peaks, n = p.length / 2, mid = H / 2;
  // the loudness behind the waveform (what "follow the music" follows)
  const en = song.energy;
  if (en) {
    g.fillStyle = css("--accent") || "#f80"; g.globalAlpha = 0.14;
    for (let x = 0; x < w; x += 2) { const i = Math.floor(((x0 + x) / z) / en.stepMs); if (i >= en.level.length) break; const v = en.level[i] / 255 * H; g.fillRect(x, H - v, 2, v); }
  }
  g.fillStyle = css("--accent") || "#f80";
  g.globalAlpha = 0.7;
  for (let x = 0; x < w; x++) {
    const a = Math.floor(((x0 + x) / z) / 1000 * PEAKS_PER_S), b = Math.max(a + 1, Math.floor(((x0 + x + 1) / z) / 1000 * PEAKS_PER_S));
    if (a >= n) break;
    let lo = 0, hi = 0;
    for (let i = a; i < b && i < n; i++) { if (p[i * 2] < lo) lo = p[i * 2]; if (p[i * 2 + 1] > hi) hi = p[i * 2 + 1]; }
    g.fillRect(x, mid - hi * mid, 1, Math.max(1, (hi - lo) * mid));
  }
  g.globalAlpha = 1;
  // the drum hits the lights can follow: kick (bottom), snare (middle), hi-hats (top)
  const hits = tl.hits;
  if (hits && z >= 0.012) {
    const t0 = x0 / z, t1 = (x0 + w) / z;
    const mark = (arr, color, y, h) => { g.fillStyle = color; for (const t of arr || []) { if (t < t0) continue; if (t > t1) break; g.fillRect(Math.round(t * z - x0), y, 2, h); } };
    mark(hits.hat, "#6aa8ff", 0, 5); mark(hits.snare, "#ffd36a", mid - 3, 6); mark(hits.kick, "#ff5c5c", H - 7, 7);
    g.fillStyle = "#ffffff"; for (const t of hits.accent || []) if (t >= t0 && t <= t1) g.fillRect(Math.round(t * z - x0) - 1, 0, 3, H);
  }
  drawInst(vp);
}
// each separated instrument's loudness, a band each (vocals pink, drums red, bass orange, guitar green, piano blue, other violet)
let instHeadFor = "";   // the stems the row's head names
function drawInst(vp = ui.sc && viewport()) {
  const row = ui.inst?.closest(".tle-inst"), names = stemsPresent();
  if (!row || !vp) return;
  row.hidden = !names.length;
  if (!names.length) return;
  const band = 9;
  if (instHeadFor !== names.join()) {   // the head and the row's height: only when the stems changed
    instHeadFor = names.join();
    row.style.minHeight = `${names.length * band + 4}px`;
    ui.instHead.innerHTML = `<span class="tle-inst-names">${names.map(n => `<i style="--c:${STEM_COLORS[n]}">${esc(STEM_LABELS[n])}</i>`).join("")}</span>`;
  }
  const cv = ui.inst;
  const { g, w, x0 } = visibleRange(cv, vp);
  const d = tl.stems, step = d.stepMs || 50;
  names.forEach((n, k) => {
    const bytes = stemBytes(n), y = 2 + k * band;
    g.fillStyle = STEM_COLORS[n];
    for (let x = 0; x < w; x += 2) { const i = Math.floor(((x0 + x) / z) / step); if (i >= bytes.length) break; const v = bytes[i] / 255; if (v > 0.04) { g.globalAlpha = 0.25 + 0.75 * v; g.fillRect(x, y + (band - 2) * (1 - v), 2, Math.max(1, (band - 2) * v)); } }
  });
  g.globalAlpha = 1;
}
const stemByteCache = new Map();
function stemBytes(n) {
  const v = tl.stems?.level?.[n] || "";
  let c = stemByteCache.get(n);
  if (!c || c.v !== v) { const bin = atob(v), a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); c = { v, a }; stemByteCache.set(n, c); }
  return c.a;
}
let lastTimeText = "";
function placePlayhead() {
  const ph = ui.ph;
  if (!ph) return;
  ph.style.transform = `translateX(${HEAD_W() + playhead * z}px)`;
  const text = `${fmtT(playhead)} / ${fmtT(tl.durationMs, false)}`;
  if (text !== lastTimeText) { lastTimeText = text; ui.time.textContent = text; }
}
function setPlayhead(t, { follow = false } = {}) {
  playhead = clamp(t, 0, tl.durationMs);
  if (follow) followView();   // keep it in view while playing (read the scroller before the playhead is written)
  placePlayhead();
  if (mode === "preview") { pvStartT = playhead; pvStartAt = performance.now(); if (pv && song?.url) pv.currentTime = playhead / 1000; }
  if (mode === "idle") drawStage(true);
  if (sel.size === 1) renderKeyHint();
}

// ------------------------------------------------------------------ the preview (WLED's engine, in this browser): strips or the house
async function setStage(m) {
  stageMode = m === "house" ? "house" : "strips";
  try { localStorage.setItem(STAGE_KEY, stageMode); } catch {}
  main.querySelectorAll("[data-stage]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.stage === stageMode)));
  const strips = $(".tle-stage"), hEl = $(".tle-house");
  if (!strips) return;
  if (stageMode === "strips") { strips.hidden = false; hEl.hidden = true; return; }
  strips.hidden = true; hEl.hidden = false;
  // the dashboard's Layout view (the same arrangement, saved as the view "main"), lit by this preview instead of the controllers
  house ||= createLayoutView(hEl.appendChild(h("div")), { controllers: () => controllers, frames: "external", title: "Your house", lit: () => order() });
  house.refresh();
  drawStage(true);
}
function drawStage(step = false) {
  const now = performance.now();
  clock += step ? 25 : Math.max(0, Math.min(250, now - (lastFrameAt || now)));
  lastFrameAt = now;
  const toHouse = stageMode === "house" && house;
  for (const [id, l] of lanes) {
    if (!l.renderer) continue;
    const rgb = l.renderer.render(playhead, clock);
    if (toHouse) house.setFrame(id, rgb, l.leds);
    const d = l.img.data;
    for (let i = 0, j = 0; i < l.leds; i++, j += 3) { d[i * 4] = rgb[j]; d[i * 4 + 1] = rgb[j + 1]; d[i * 4 + 2] = rgb[j + 2]; d[i * 4 + 3] = 255; }
    l.ctx.putImageData(l.img, 0, 0);
  }
}
// the frame loop runs while something moves (preview, the lights, a drag); idle, it stops
let looping = false;
function wake() { if (!looping && !gone) { looping = true; requestAnimationFrame(frame); } }
function stopLoop() { looping = false; }
function frame() {
  if (!looping) return;
  if (!ui.sc?.isConnected) { looping = false; return; }
  // the scroller is read (followView) before the playhead is written: no layout in between
  if (mode === "preview") {
    const t = pv && song?.url && !pv.paused ? pv.currentTime * 1000 : pvStartT + (performance.now() - pvStartAt);
    if (t >= tl.durationMs) { stopPreview(); setPlayhead(0); }
    else { playhead = t; followView(); placePlayhead(); drawStage(); }
  } else if (mode === "lights") {
    playhead = serverPosition(); followView(); placePlayhead(); drawStage();
  } else { lastFrameAt = 0; looping = false; return; }
  requestAnimationFrame(frame);
}
function followView() {
  const sc = ui.sc, x = playhead * z, w = sc.clientWidth - HEAD_W(), left = sc.scrollLeft;
  if (x > left + w - 40 || x < left) sc.scrollLeft = Math.max(0, x - w * 0.15);
}

let pv = null;   // the song for the preview
function startPreview() {
  if (mode === "lights" || gone) return;
  mode = "preview";
  if (playhead >= tl.durationMs - 50) playhead = 0;
  pvStartT = playhead; pvStartAt = performance.now();
  if (show.audio) {
    pv ||= new Audio();
    const u = new URL(songUrl(), location.href).href;
    if (pv.src !== u) pv.src = u;
    pv.currentTime = playhead / 1000;
    pv.play().catch(() => {});
  }
  syncTransport();
  wake();
}
function stopPreview() {
  if (mode !== "preview") return;
  mode = "idle";
  pv?.pause();
  syncTransport();
}
function syncTransport() {
  const b = $("[data-preview]"), l = $("[data-lights]");
  if (!b) return;
  b.innerHTML = mode === "preview" ? `${icon("pause")}<span>Pause</span>` : `${icon("play")}<span>Preview</span>`;
  b.disabled = mode === "lights";
  l.innerHTML = mode === "lights" ? `${icon("stop")}<span>Stop the lights</span>` : `${icon("bulb")}<span>On the lights</span>`;
  l.classList.toggle("is-live", mode === "lights");
  renderUnblock();
}
// the browser wouldn't start the song (iPhone, no click yet): a button to start it
function renderUnblock() {
  const u = $("[data-unblock]");
  if (u) u.hidden = !(mode === "lights" && follower.blocked);
}

// ------------------------------------------------------------------ on the lights (the server's player)
async function playOnLights() {
  if (!tl.cues.length) { toast("Add a cue first.", { kind: "error" }); return; }
  stopPreview();
  // still in the click: browsers (iPhone's) only allow sound from one, and the save below takes a moment
  const browserSong = settings?.shows?.sound !== "server" && show.audio;
  if (browserSong) follower.unlock(songUrl());
  await saveNow();   // waits for a save in flight, then saves what's left
  if (dirty) { toast(`Not saved${saveError ? `: ${saveError}` : ""}. Try again in a moment.`, { kind: "error" }); return; }
  // replaced: a later play or stop overtook this one; the player's own status (live updates) says what plays
  try { const r = await api.shows.play(show.id, { startMs: Math.round(playhead >= tl.durationMs - 50 ? 0 : playhead) }); if (!r?.replaced) setPlayer(r); }
  catch (e) { toast(e.message, { kind: "error" }); }
}
function setPlayer(p) {
  if (gone) return;
  player = p; playerAt = performance.now();
  const mine = (p.state === "playing" || p.state === "starting") && p.mode === "show" && p.showId === show?.id;
  if (mine && mode !== "lights") { stopPreview(); mode = "lights"; syncTransport(); wake(); }
  else if (!mine && mode === "lights") { mode = "idle"; syncTransport(); follower.stop(); }
  renderLightsNote();
}
const serverPosition = () => player.state === "playing" ? Math.min(player.durationMs, player.positionMs + (performance.now() - playerAt)) : (player.positionMs || 0);
const follower = new SongFollower({
  position: () => mode === "lights" && player.state === "playing" && settings?.shows?.sound !== "server" && show?.audio ? serverPosition() : null,
  url: () => songUrl(),
  delayMs: () => { try { return +localStorage.getItem("glowsmith:showAudioDelay") || 0; } catch { return 0; } },
  onBlocked: () => renderUnblock(),
});
setInterval(() => follower.sync(), 250);
function renderLightsNote() {
  const el = $("[data-save-state]");
  if (el) renderSaveState();
  const other = player.state !== "idle" && player.showId !== show?.id && player.name;
  $(".tle-bar")?.classList.toggle("is-other", !!other);
  const l = $("[data-lights]");
  if (l) l.dataset.tip = other ? `“${player.name}” is playing now: this replaces it` : "Play from the playhead on the controllers; changes apply as you make them";
}

// ------------------------------------------------------------------ the song: waveform, beats, loudness
async function loadSong() {
  if (!show.audio) { song = null; stopWorker(); drawWave(); renderInspector(); renderSections(); return; }
  const url = songUrl();
  if (song?.url === url) return;
  song = { url, peaks: null };
  stopWorker();   // an analysis of the old song still running is for nothing now
  drawWave();
  try {
    const buf = await (await fetch(url)).arrayBuffer();
    const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const ac = new AC(1, 1, 22050);
    const audio = await ac.decodeAudioData(buf);
    if (song?.url !== url) return;
    const mono = monoOf(audio);
    // the waveform and the loudness take a moment on a long song: in the worker (a copy goes over; the song stays here for the beat finder and the instruments)
    const x = mono.slice();
    const { peaks, energy } = await runInWorker("songPrep", [x, audio.sampleRate, { buckets: Math.max(1, Math.ceil(audio.duration * PEAKS_PER_S)), stepMs: TL_LIMITS.energyStepMs }], [x.buffer]);
    if (song?.url !== url) return;
    song.duration = audio.duration * 1000;
    song.rate = audio.sampleRate;
    song.peaks = peaks;
    song.energy = energy;
    song.full = mono;
    song.mono = mono.subarray(0, Math.min(mono.length, Math.round(audio.sampleRate * 120)));
    // a new timeline takes the song's length
    if (!tl.cues.length && tl.durationMs === 60000 && Math.abs(song.duration - tl.durationMs) > 500) {
      edit(t => { t.durationMs = clamp(Math.ceil(song.duration), 1000, TL_LIMITS.maxDurationMs); }, { undoable: false });
      fit();
    }
    // the loudness goes with the show, for "follow the music" on the lights (the server can't read the song itself)
    const ver = show.audio.uploadedAt || "";
    if (tl.stems && tl.stems.song !== ver) edit(t => { t.stems = null; t.notes = null; if (t.hits) for (const k of ["vocal", "bassnote", "guitar", "piano", "other"]) delete t.hits[k]; }, { undoable: false });
    if (tl.energy?.song !== ver || !tl.energy.high) edit(t => { t.energy = { stepMs: song.energy.stepMs, level: b64(song.energy.level), bass: b64(song.energy.bass), high: b64(song.energy.high), song: ver }; }, { undoable: false });
    analyzeHits();
  } catch (e) { if (song?.url === url && e?.name !== "AbortError") song.error = e.message || "unsupported format"; }
  drawWave(); renderInspector(); renderSections();
}
// the song's drum hits, chords and its first beat of a bar, on the current beat grid (again when the grid changes).
// Found in a worker (beats-worker.js: a third of a second the page would freeze for); the answer is dropped when the
// song or the grid has moved on meanwhile. → a promise: done (or nothing to do)
const hitsKey = () => `${show.audio?.uploadedAt || ""}|${tl.bpm || 0}|${Math.round(tl.beatOffsetMs || 0)}`.slice(0, 60);
let hitsRun = null;   // the analysis in flight: { key, song, promise }
function analyzeHits() {
  if (!song?.full || gone) return Promise.resolve();
  const key = hitsKey(), mySong = song, grid = { bpm: tl.bpm, offsetMs: tl.beatOffsetMs || 0 };
  if (hitsRun?.key === key && hitsRun.song === mySong) return hitsRun.promise;
  const current = tl.hits?.song === key, chordsOnly = current && tl.bpm && !tl.chords;   // shows from before the chords were found get them now
  if (current && !chordsOnly) return Promise.resolve();
  const stale = () => gone || song !== mySong || hitsKey() !== key;
  const x = song.full.slice();   // the editor keeps its copy (the waveform, the beat finder): this one goes over
  const run = { key, song: mySong };
  if (chordsOnly) {
    run.promise = runInWorker("findChords", [x, song.rate, grid], [x.buffer]).then(chords => {
      if (stale()) return;
      edit(t => { t.chords = chords; }, { undoable: false, keepInspector: true });
    });
  } else {
    // the drums found in the separated drum track (this visit) beat the mix's; notes from the instruments stay
    const drums = song.stems?.tracks?.drums && tl.stems?.level?.drums ? song.stems.tracks.drums.slice() : null;
    run.promise = runInWorker("gridAnalysis", [x, song.rate, grid, drums, song.stems?.rate || 0], drums ? [x.buffer, drums.buffer] : [x.buffer]).then(({ hits: h, chords, drumHits }) => {
      if (stale()) return;
      const d = drumHits || (tl.hits?.source === "stems" && tl.stems ? tl.hits : h);
      edit(t => {
        const keep = {}; for (const k of ["vocal", "bassnote", "guitar", "piano", "other"]) if (t.hits?.[k]) keep[k] = t.hits[k];
        t.hits = { kick: d.kick, snare: d.snare, hat: d.hat, accent: h.accent, ...keep, song: key, ...(drumHits || d === tl.hits ? { source: "stems" } : {}) };
        t.downbeat = grid.bpm ? findDownbeat(t.hits.kick, grid.bpm, grid.offsetMs) : 0;
        t.chords = chords;
      }, { undoable: false, keepInspector: true });
    });
  }
  run.promise = run.promise.catch(e => { if (e?.name !== "AbortError") console.warn("song analysis:", e); }).finally(() => { if (hitsRun === run) hitsRun = null; });
  hitsRun = run;
  return run.promise;
}
const analyzeSoon = debounce(analyzeHits, 600);
async function findBeats(btn, { quiet = false } = {}) {
  if (!song?.mono) { toast(show.audio ? "The song is still loading." : "Add the show's song first: Song & settings.", { kind: "error" }); return false; }
  btn?.setAttribute("aria-busy", "true");
  await new Promise(r => setTimeout(r, 30));
  const r = findTempo(song.mono, song.rate);
  btn?.removeAttribute("aria-busy");
  if (!r || r.confidence < 0.25) { if (!quiet) toast("No clear beat in this song: set the BPM by hand.", { kind: "error" }); return false; }
  edit(t => { t.bpm = r.bpm; t.beatOffsetMs = Math.round(r.offsetMs % (60000 / r.bpm)); });
  if (!quiet) toast(`${Math.round(r.bpm)} BPM. Cues snap to the beats now.`, { kind: "success" });
  return true;
}

// ------------------------------------------------------------------ editing
// keepInspector: the change came from the inspector (don't rebuild it under the slider being dragged)
// The undo history keeps what you edit (cues, sections, groups, props, the length, the beat grid), not what
// the song analysis found (its loudness, instruments, notes, hits, chords): an undo leaves those as they are.
const ANALYSIS = new Set(["energy", "stems", "notes", "hits", "chords", "downbeat"]);
function snapshot() { const o = {}; for (const k in tl) if (!ANALYSIS.has(k)) o[k] = tl[k]; return JSON.stringify(o); }
function restore(str) { const o = JSON.parse(str); for (const k of ANALYSIS) if (tl[k] !== undefined) o[k] = tl[k]; tl = o; }
// at most 200 steps, and (big shows) about 40 MB of them: the oldest go first, 30 steps always kept
const HIST_CHARS = 40e6;
function pushUndo(before) {
  undoStack.push(before); redoStack = []; histSeq++;
  let n = 0; for (const x of undoStack) n += x.length;
  while (undoStack.length > 200 || (undoStack.length > 30 && n > HIST_CHARS)) n -= undoStack.shift().length;
}
// → true when it changed something
function edit(fn, { undoable = true, merge = false, keepInspector = false } = {}) {
  if (gone) return false;
  const shot = undoable ? snapshot : () => JSON.stringify(tl);
  const before = shot();
  fn(tl);
  normalize();
  if (shot() === before) return false;
  if (undoable) {
    if (merge && mergeKey === merge) histSeq++;   // the same gesture (a slider being dragged): one undo step
    else pushUndo(before);
    mergeKey = merge || null;
  }
  changed({ inspector: !keepInspector });
  return true;
}
let laidFor = "";   // what the lanes' widths and beat lines were laid out for
const layoutKey = () => `${tl.durationMs}|${tl.bpm}|${tl.beatOffsetMs}|${tl.downbeat}|${z}|${HEAD_W()}`;
let redrawQueued = false;
// the ruler, waveform and instruments: drawn at the next frame (they read the layout: after this change's DOM writes)
function redrawSoon() { if (redrawQueued) return; redrawQueued = true; requestAnimationFrame(() => { redrawQueued = false; if (!gone) drawRuler(); }); }
function changed({ cues = true, inspector = true } = {}) {
  if (gone) return;
  cueMapFor = null;
  if (song?.full && tl.hits?.song !== hitsKey()) analyzeSoon();     // the beat grid moved: the hits follow it
  const relaned = lanesSig !== lanesKey();
  if (relaned) renderLanes();                                       // groups or props changed (their cues drawn too)
  for (const l of lanes.values()) l.renderer?.setTimeline(tl);
  if (cues && !relaned) renderCues();
  if (cues) renderSections();
  if (relaned || layoutKey() !== laidFor) layout(); else redrawSoon();
  if (inspector) renderInspector(); renderUndo();
  dirty = true; saveError = null; renderSaveState(); saveSoon();
  if (mode === "idle") drawStage(true);
}
function normalize() {
  tl.durationMs = clamp(Math.round(tl.durationMs), 1000, TL_LIMITS.maxDurationMs);
  const laneSet = new Set(laneOrder());
  // cues on a removed group or prop go; a controller's (and its props') stay while it's out of the show
  tl.cues = tl.cues.filter(c => laneSet.has(c.controllerId) || (c.controllerId.startsWith("p_") ? isProp(c.controllerId) : !isGroup(c.controllerId) && !c.controllerId.startsWith("g_")));
  for (const c of tl.cues) {
    c.at = clamp(Math.round(c.at), 0, tl.durationMs - TL_LIMITS.minDurMs);
    c.dur = clamp(Math.round(c.dur), TL_LIMITS.minDurMs, tl.durationMs - c.at);
    c.fadeIn = clamp(Math.round(c.fadeIn || 0), 0, c.dur); c.fadeOut = clamp(Math.round(c.fadeOut || 0), 0, c.dur);
    if (c.keys) {
      for (const k of Object.keys(c.keys)) { c.keys[k] = c.keys[k].filter(p => p[0] <= c.dur).sort((a, b) => a[0] - b[0]); if (!c.keys[k].length) delete c.keys[k]; }
      if (!Object.keys(c.keys).length) delete c.keys;
    }
    if (c.react && !(c.react.bri || c.react.sx || c.react.ix || c.react.hue)) delete c.react;
  }
  tl.sections = tl.sections.filter(s => s.at < tl.durationMs).sort((a, b) => a.at - b.at);
  pruneSel();
}
function undo() { if (!undoStack.length || gone) return; redoStack.push(snapshot()); restore(undoStack.pop()); afterHistory(); }
function redo() { if (!redoStack.length || gone) return; undoStack.push(snapshot()); restore(redoStack.pop()); afterHistory(); }
function afterHistory() {
  mergeKey = null; histSeq++;
  normalize();
  changed();
}
function renderUndo() { const u = $("[data-undo]"), r = $("[data-redo]"); if (u) u.disabled = !undoStack.length; if (r) r.disabled = !redoStack.length; }

const snapT = (t, e) => snap && !e?.altKey ? snapToBeat(tl, t) : t;
const beatLen = () => tl.bpm ? 60000 / tl.bpm : 500;
// selecting: the cues' marks change in place (focus stays where it is); a new selection starts a new undo step
const select = ids => { sel = new Set(ids); selSection = null; mergeKey = null; paintSel(); renderSections(); renderInspector(); };

// a show holds at most TL_LIMITS.cues cues (the server refuses a timeline with more): false (and says so) when n more won't fit
function roomFor(n) {
  const room = TL_LIMITS.cues - tl.cues.length;
  if (n <= room) return true;
  toast(room > 0 ? `A show holds at most ${TL_LIMITS.cues} cues: there's room for ${room} more, not ${n}.` : `A show holds at most ${TL_LIMITS.cues} cues. Delete some first.`, { kind: "error", timeout: 8000 });
  return false;
}
function addCue({ lane, at } = {}) {
  if (!show.outputs.length) { toast("Add controllers to the show first: Song & settings.", { kind: "error" }); return; }
  if (!roomFor(1)) return;
  const focus = [...sel].map(cueById).find(Boolean);
  lane ||= focus?.controllerId || lastLane || show.outputs[0].controllerId;
  at = snapT(at ?? playhead);
  if (at >= tl.durationMs - TL_LIMITS.minDurMs) at = Math.max(0, tl.durationMs - beatLen() * 4);
  const look = structuredClone(focus?.state ? { state: focus.state, source: focus.source } : lastLook || { state: DEFAULT_LOOK() });
  if ((isGroup(lane) || isProp(lane)) && look.source?.kind === "scene") { look.state = DEFAULT_LOOK(); delete look.source; }
  const c = { id: newId(), controllerId: lane, at, dur: Math.round(tl.bpm ? beatLen() * 4 : 2000), state: look.state, bri: 255, beat: null, fadeIn: 0, fadeOut: 0 };
  if (look.source) c.source = look.source;
  edit(t => { t.cues.push(c); });
  select([c.id]);
}
function removeSelected() { if (!sel.size) return; const ids = new Set(sel); edit(t => { t.cues = t.cues.filter(c => !ids.has(c.id)); }); select([]); }
function copies(cs, dt, laneMap = null) {
  return cs.map(c => ({ ...structuredClone(c), id: "", at: c.at + dt, controllerId: laneMap ? laneMap(c.controllerId) : c.controllerId }));
}
function commitCopies(list) {
  const inTime = list.filter(c => c.at < tl.durationMs - TL_LIMITS.minDurMs);
  if (!inTime.length) { toast("That's past the end of the show.", { kind: "error" }); return; }
  const ok = inTime.filter(c => laneOk(c, c.controllerId)), off = inTime.length - ok.length;
  if (off) toast(`${off === 1 ? "A scene cue" : `${off} scene cues`} left out: a scene can't go on a group's or a prop's lane.`, { kind: ok.length ? "info" : "error" });
  if (!ok.length) return;
  if (!roomFor(ok.length)) return;
  edit(t => { for (const c of ok) { c.id = newId(); t.cues.push(c); } });
  select(ok.map(c => c.id));
}
const span = cs => { const start = Math.min(...cs.map(c => c.at)), end = Math.max(...cs.map(c => c.at + c.dur)); return { start, end, len: end - start }; };
function duplicateSelected() {
  const cs = [...sel].map(cueById).filter(Boolean);
  if (!cs.length) return;
  commitCopies(copies(cs, span(cs).len));
}
let clip = null;   // { cues (at relative to the first), lanes: [lane ids] }
function copySelected() {
  const cs = [...sel].map(cueById).filter(Boolean);
  if (!cs.length) return;
  const s = span(cs).start;
  clip = { cues: cs.map(c => ({ ...structuredClone(c), at: c.at - s })), lanes: [...new Set(cs.map(c => c.controllerId))] };
  toast(cs.length === 1 ? "Cue copied" : `${cs.length} cues copied`);
}
// paste at the playhead; cues from one lane go to the lane you clicked last (others keep theirs; so do scenes clicked onto a group or prop)
function paste(at = playhead) {
  if (!clip?.cues.length) return;
  const one = clip.lanes.length === 1 && lastLane && lastLane !== clip.lanes[0] && clip.cues.every(c => laneOk(c, lastLane)) ? lastLane : null;
  commitCopies(copies(clip.cues, snapT(at), one ? () => one : null));
}
// repeat the selection: `times` copies, every `every` ms (one after another by default)
function repeatDialog() {
  const cs = [...sel].map(cueById).filter(Boolean);
  if (!cs.length) { toast("Select the cues to repeat first.", { kind: "error" }); return; }
  const sp = span(cs), bar = tl.bpm ? 240000 / tl.bpm : 0;
  const bars = bar ? Math.max(1, Math.round(sp.len / bar)) : 0;
  const d = h("dialog", { class: "dialog alert", "aria-labelledby": "rp-t" });
  d.innerHTML = `<div class="dialog-head"><h2 id="rp-t">Repeat ${cs.length === 1 ? "the cue" : `${cs.length} cues`}</h2></div>
    <div class="dialog-body stack gap-4">
      <div class="form-grid">
        <div class="field"><label class="field-label" for="rp-n">Times</label><input id="rp-n" class="input" type="number" min="1" max="64" value="3"></div>
        <div class="field"><label class="field-label" for="rp-e">Every ${bar ? "(bars)" : "(seconds)"}</label><input id="rp-e" class="input" type="number" min="${bar ? 1 : 0.05}" step="${bar ? 1 : 0.05}" value="${bar ? bars : (sp.len / 1000).toFixed(2)}"></div>
      </div>
      <p class="small dim">${bar ? `The selection is ${bars === 1 ? "1 bar" : bars + " bars"} long.` : ""} Copies that would run past the end of the show are left out.</p>
    </div>
    <div class="dialog-foot"><button class="btn btn-subtle" type="button" data-no>Cancel</button><button class="btn btn-primary" type="button" data-ok>Repeat</button></div>`;
  document.body.append(d);
  d.querySelector("[data-no]").onclick = () => d.close();
  d.addEventListener("close", () => d.remove());
  d.querySelector("[data-ok]").onclick = () => {
    const n = clamp(Math.round(+d.querySelector("#rp-n").value || 1), 1, 64);
    const ev = +d.querySelector("#rp-e").value, every = bar ? Math.max(1, Math.round(ev)) * bar : Math.max(50, ev * 1000);
    const all = [];
    for (let k = 1; k <= n; k++) all.push(...copies(cs, every * k));
    d.close();
    commitCopies(all);
  };
  openDialog(d); d.querySelector("#rp-n").select();
}

// dragging on a lane: move cues (also to another lane) or stretch an edge; on an empty spot: a box selects cues
function onTrackDown(e) {
  if (e.button !== 0) return;
  const track = e.currentTarget, laneId = track.parentElement.dataset.lane;
  lastLane = laneId;
  if (e.target.closest(".tle-key")) return onKeyDown(e);
  const el = e.target.closest(".tle-cue");
  if (!el) return onMarquee(e);
  e.preventDefault();
  const id = el.dataset.cue;
  if (e.shiftKey || e.metaKey || e.ctrlKey) { sel.has(id) ? sel.delete(id) : sel.add(id); select([...sel]); return; }
  if (!sel.has(id)) select([id]);
  mergeKey = null;
  // a cue a few pixels wide is all handles: dragging it moves it (zoom in to stretch it)
  const edge = (cueById(id)?.dur || 0) * z >= TINY_PX ? e.target.dataset.edge || null : null;
  const before = snapshot();
  const start = new Map([...sel].map(cueById).filter(Boolean).map(c => [c.id, { ...c }]));   // (an id from elsewhere's timeline may have no cue)
  const prim = start.get(id), x0 = e.clientX, rows = laneOrder({ shown: true });
  if (!prim) return;
  let moved = false, laneShift = 0;
  const mv = ev => {
    const dt = (ev.clientX - x0) / z;
    if (!moved && Math.abs(ev.clientX - x0) < 3 && !edge) {
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.("[data-lane]")?.dataset.lane;
      if (!over || over === prim.controllerId) return;
    }
    moved = true;
    if (edge === "r") {
      const end = snapT(prim.at + prim.dur + dt, ev);
      for (const [cid, s0] of start) { const c = cueById(cid); if (c) c.dur = clamp(Math.round(end - prim.at - prim.dur + s0.dur), TL_LIMITS.minDurMs, tl.durationMs - c.at); }
    } else if (edge === "l") {
      const at = Math.min(snapT(prim.at + dt, ev), prim.at + prim.dur - TL_LIMITS.minDurMs);
      for (const [cid, s0] of start) { const c = cueById(cid); if (!c) continue; const d = at - prim.at; const na = clamp(Math.round(s0.at + d), 0, s0.at + s0.dur - TL_LIMITS.minDurMs); c.dur = s0.at + s0.dur - na; c.at = na; }
    } else {
      const minAt = Math.min(...[...start.values()].map(s => s.at)), maxEnd = Math.max(...[...start.values()].map(s => s.at + s.dur));
      let d = snapT(prim.at + dt, ev) - prim.at;
      d = clamp(d, -minAt, tl.durationMs - maxEnd);
      for (const [cid, s0] of start) { const c = cueById(cid); if (c) c.at = Math.round(s0.at + d); }
      // up or down a lane: every selected cue moves by the same number of lanes (if they all fit)
      const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.("[data-lane]")?.dataset.lane;
      const shift = over ? rows.indexOf(over) - rows.indexOf(prim.controllerId) : laneShift;
      if (over && shift !== laneShift && [...start.values()].every(s => { const j = rows.indexOf(s.controllerId) + shift; return j >= 0 && j < rows.length && laneOk(s, rows[j]); })) {
        laneShift = shift;
        for (const [cid, s0] of start) { const c = cueById(cid); if (c) c.controllerId = rows[rows.indexOf(s0.controllerId) + shift]; }
        renderCues();
      }
    }
    positionCues(start.keys());
  };
  const up = () => {
    removeEventListener("pointermove", mv); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
    if (!moved) return;
    normalize();
    mergeKey = null;
    if (snapshot() !== before) { pushUndo(before); changed(); }
  };
  addEventListener("pointermove", mv); addEventListener("pointerup", up); addEventListener("pointercancel", up);
}
// a scene belongs to one controller (all of its lights): it can't go on a group's or a prop's lane
const laneOk = (c, lane) => !((isGroup(lane) || isProp(lane)) && c.source?.kind === "scene");

function onMarquee(e) {
  const content = $(".tle-content"), box = $(".tle-marquee"), cr = content.getBoundingClientRect();
  const x0 = e.clientX, y0 = e.clientY, add = e.shiftKey, prev = new Set(sel);
  let on = false;
  const mv = ev => {
    if (!on && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
    on = true;
    const l = Math.min(x0, ev.clientX), r = Math.max(x0, ev.clientX), t = Math.min(y0, ev.clientY), b = Math.max(y0, ev.clientY);
    Object.assign(box.style, { left: `${l - cr.left}px`, top: `${t - cr.top}px`, width: `${r - l}px`, height: `${b - t}px` });
    box.hidden = false;
    const hit = [...main.querySelectorAll(".tle-cue")].filter(el => { const q = el.getBoundingClientRect(); return q.right > l && q.left < r && q.bottom > t && q.top < b; }).map(el => el.dataset.cue);
    sel = new Set(add ? [...prev, ...hit] : hit);
    for (const el of main.querySelectorAll(".tle-cue")) { const s = sel.has(el.dataset.cue); el.classList.toggle("is-sel", s); el.setAttribute("aria-selected", String(s)); }
  };
  const up = ev => {
    removeEventListener("pointermove", mv); removeEventListener("pointerup", up);
    box.hidden = true;
    if (on) { select([...sel]); return; }
    if (!add) select([]);
    setPlayhead(timeAtX(ev.clientX));
  };
  addEventListener("pointermove", mv); addEventListener("pointerup", up);
}

// keyframe points on the selected cue: drag sideways (when) and up/down (how much)
function onKeyDown(e) {
  e.preventDefault(); e.stopPropagation();
  const el = e.target.closest(".tle-key"), cueEl = el.closest(".tle-cue"), c = cueById(cueEl.dataset.cue), i = +el.dataset.key;
  const before = snapshot(), r = cueEl.getBoundingClientRect(), line = cueEl.querySelector(".tle-keyline polyline");
  mergeKey = null;
  // the renderers read this cue's keys as they are (setTimeline once, when let go: changed()); the point and its line move in place
  const mv = ev => {
    const k = c.keys[keyParam][i];
    k[0] = Math.round(clamp((ev.clientX - r.left) / r.width, 0, 1) * c.dur);
    if (keyParam !== "col") k[1] = Math.round(clamp(1 - (ev.clientY - r.top) / r.height, 0, 1) * 255);
    const pts = keyPts(c);
    el.style.left = `${pts[i][0]}%`; el.style.top = `${pts[i][1]}%`;
    line?.setAttribute("points", keyLine(pts));
    if (mode === "idle") drawStage(true);
  };
  const up = () => {
    removeEventListener("pointermove", mv); removeEventListener("pointerup", up);
    normalize();
    mergeKey = null;
    if (snapshot() !== before) { pushUndo(before); changed(); }
  };
  addEventListener("pointermove", mv); addEventListener("pointerup", up);
}

// ------------------------------------------------------------------ groups of controllers (their own lanes)
function groupDialog(id) {
  const g = id ? tl.groups.find(x => x.id === id) : null;
  const picked = new Set(g?.controllerIds || []);
  const d = h("dialog", { class: "dialog alert", "aria-labelledby": "gd-t" });
  d.innerHTML = `<div class="dialog-head"><h2 id="gd-t">${g ? "Edit the group" : "New group"}</h2></div>
    <div class="dialog-body stack gap-4">
      <div class="field"><label class="field-label" for="gd-n">Name</label><input id="gd-n" class="input" maxlength="40" value="${esc(g?.name || "")}" placeholder="Front of the house" autocomplete="off"></div>
      <div class="field"><span class="field-label"><span id="gd-c">Controllers</span> ${infoTip("Cues on the group's lane play on all of these; a Chase runs across them in the show's order", { label: "Groups" })}</span>
        <div class="ctl-pick" role="group" aria-labelledby="gd-c">${show.outputs.map(o => { const c = ctl(o.controllerId); return `<button type="button" class="chip" data-c="${esc(o.controllerId)}" aria-pressed="${picked.has(o.controllerId)}"><span class="swatch" style="background:${esc(c?.color || "#888")}"></span><span>${esc(c?.name || "Removed")}</span></button>`; }).join("")}</div></div>
      ${tl.props?.length ? `<div class="field"><span class="field-label" id="gd-p">Props</span>
        <div class="ctl-pick" role="group" aria-labelledby="gd-p">${tl.props.map(p => `<button type="button" class="chip" data-c="${esc(p.id)}" aria-pressed="${picked.has(p.id)}" title="${esc(ctl(p.controllerId)?.name || "")}"><span class="swatch" style="background:${esc(ctl(p.controllerId)?.color || "#888")}"></span><span>${esc(p.name)}</span></button>`).join("")}</div></div>` : ""}
      <p class="field-error" data-err role="alert" hidden></p>
    </div>
    <div class="dialog-foot">${g ? `<button class="btn btn-danger" type="button" data-del>${icon("trash")}<span>Delete</span></button><span class="spacer"></span>` : ""}<button class="btn btn-subtle" type="button" data-no>Cancel</button><button class="btn btn-primary" type="button" data-ok>${g ? "Save" : "Add the group"}</button></div>`;
  document.body.append(d);
  const err = d.querySelector("[data-err]");
  d.querySelector(".ctl-pick").onclick = e => { const b = e.target.closest("[data-c]"); if (!b) return; picked.has(b.dataset.c) ? picked.delete(b.dataset.c) : picked.add(b.dataset.c); b.setAttribute("aria-pressed", String(picked.has(b.dataset.c))); };
  d.querySelector("[data-no]").onclick = () => d.close();
  d.addEventListener("close", () => d.remove());
  d.querySelector("[data-del]")?.addEventListener("click", async () => {
    const n = tl.cues.filter(c => c.controllerId === id).length;
    if (n && !await confirmDialog({ title: `Delete "${g.name}"?`, message: `Its ${n === 1 ? "cue is" : n + " cues are"} deleted too.`, confirmLabel: "Delete", danger: true })) return;
    d.close();
    edit(t => { t.groups = t.groups.filter(x => x.id !== id); t.cues = t.cues.filter(c => c.controllerId !== id); });
    renderLanes(); layout();
  });
  d.querySelector("[data-ok]").onclick = () => {
    const name = d.querySelector("#gd-n").value.trim();
    if (!name) { err.textContent = "Give the group a name."; err.hidden = false; return; }
    if (!picked.size) { err.textContent = "Pick its controllers or props."; err.hidden = false; return; }
    if (!g && tl.groups.length >= TL_LIMITS.groups) { err.textContent = `At most ${TL_LIMITS.groups} groups.`; err.hidden = false; return; }
    const ids = [...order(), ...(tl.props || []).map(p => p.id)].filter(x => picked.has(x));
    d.close();
    if (gone) return;
    if (g && !tl.groups.some(x => x.id === id)) { toast("That group was removed (in another window).", { kind: "error" }); return; }
    edit(t => { if (g) Object.assign(t.groups.find(x => x.id === id), { name, controllerIds: ids }); else t.groups.push({ id: rid("g_"), name, controllerIds: ids }); });
    renderLanes(); layout();
  };
  openDialog(d); d.querySelector("#gd-n").focus();
}

// ------------------------------------------------------------------ auto-build
// it needs the beats and the sections: found first when they're missing
async function ensureAnalysis() {
  if (!song?.energy) { toast(songUnreadable() ? unreadableText() : show.audio ? "The song is still loading: try again in a moment." : "Add the show's song first: Song & settings.", { kind: "error", timeout: 10000 }); return false; }
  if (!tl.bpm) await findBeats(null, { quiet: true });
  if (!tl.sections.length) {
    const found = findSections(song.energy.level, song.energy.stepMs, { bpm: tl.bpm, offsetMs: (tl.beatOffsetMs || 0) + (tl.bpm ? (tl.downbeat || 0) * 60000 / tl.bpm : 0), durationMs: tl.durationMs });
    edit(t => { t.sections = found.map(s => ({ id: rid("s_"), at: Math.round(s.at), name: s.name })); });
  }
  return true;
}
// what a lane lights: [[controllerId, ranges | null (all its LEDs)], …] ("all", a group's members, a prop, a controller)
function laneLeds(lane) {
  if (lane === ALL_LANE) return order().map(id => [id, null]);
  if (isGroup(lane)) return laneMembers(tl, lane, order()).flatMap(laneLeds);
  const p = propById(lane);
  return p ? [[p.controllerId, p.ranges]] : [[lane, null]];
}
const sameLeds = (a, b) => { const x = laneLeds(a), y = laneLeds(b); return x.some(([c, r]) => y.some(([d, s]) => c === d && (!r || !s || r.some(([p, q]) => s.some(([u, v]) => p < v && u < q))))); };
// a cue cut to [a, b) (its keys move with its start), or null when nothing's left
function cutCue(c, a, b) {
  a = Math.max(a, c.at); b = Math.min(b, c.at + c.dur);
  if (b - a < TL_LIMITS.minDurMs) return null;
  const shift = a - c.at, x = { ...structuredClone(c), at: a, dur: b - a };
  x.fadeIn = shift ? 0 : Math.min(x.fadeIn || 0, x.dur); x.fadeOut = b < c.at + c.dur ? 0 : Math.min(x.fadeOut || 0, x.dur);
  if (c.keys) for (const [k, list] of Object.entries(c.keys)) x.keys[k] = [[0, keyValue(list, shift)], ...list.filter(p => p[0] > shift && p[0] < shift + x.dur).map(p => [p[0] - shift, p[1]]), [x.dur, keyValue(list, shift + x.dur)]];
  return x;
}
async function runBuild({ options, seed, scope, sets = [] }) {
  const secI = scope.section ? tl.sections.findIndex(s => s.id === scope.section) : -1;
  const from = secI >= 0 ? tl.sections[secI].at : 0, to = secI >= 0 ? sectionEnd(secI) : tl.durationMs;
  const positions = await housePos();
  const r = autoBuild({ tl, outputs: show.outputs.map(o => ({ controllerId: o.controllerId, leds: o.leds })), positions, options, sets, seed, from, to });
  let made = r.cues, cut = 0;
  const pushed = edit(t => {
    if (scope.mode === "replace") {   // every lane's cues there go (props, groups, "all" too); one that sticks out keeps the part outside
      const out = [];
      for (const c of t.cues) {
        if (c.at + c.dur <= from || c.at >= to) { out.push(c); continue; }
        for (const part of [cutCue(c, c.at, from), cutCue(c, to, c.at + c.dur)]) if (part) out.push(part.at === c.at ? { ...part, id: c.id } : { ...part, id: newId() });
      }
      t.cues = out;
    } else {   // keep yours: leave out what would light the same LEDs at the same time as a cue that's there
      made = made.filter(c => !t.cues.some(x => x.at < c.at + c.dur && x.at + x.dur > c.at && sameLeds(x.controllerId, c.controllerId)));
    }
    // no more than the show can hold: the first ones (in time) go in
    const room = Math.max(0, TL_LIMITS.cues - t.cues.length);
    if (made.length > room) { cut = made.length - room; made = [...made].sort((a, b) => a.at - b.at).slice(0, room); }
    for (const c of made) { c.id = newId(); t.cues.push(c); }
  });
  // seq: the undo step it made, to take it back for "Try another" only while it's still the last change
  lastBuild = { options, seed, scope, sets, seq: pushed ? histSeq : -1 };
  select([]);
  return { n: made.length, cut };
}
function builtToast({ n, cut }) {
  const limit = cut ? ` (a show holds ${TL_LIMITS.cues}: ${cut} more left out)` : "";
  if (!n) { toast(cut ? `No room for more cues: a show holds ${TL_LIMITS.cues}.` : "Nothing to add: your cues already light everything there.", { kind: cut ? "error" : "info", timeout: 8000 }); return; }
  toast(`Built ${n} cues${limit}`, { kind: cut ? "info" : "success", timeout: 9000, action: { label: "Try another", onClick: () => tryAnother() } });
}
function autoBuildDialog(scopeSection = null) {
  if (!show.outputs.length) { toast("Add controllers to the show first: Song & settings.", { kind: "error" }); return; }
  const sec = tl.sections.find(s => s.id === (scopeSection || selSection)) || null;
  // the song is separated first when it isn't (or was before notes were kept); it goes on from the mix if it can't be
  const canSep = () => !!show.audio && !songUnreadable();
  const needsSep = () => canSep() && (!stemsPresent().length || !tl.notes);
  // the options and color sets, remembered for this show
  const OPTS_KEY = `glowsmith:produce:${show.id}`, SETS_KEY = `glowsmith:buildSets:${show.id}`;
  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  let chosen = load(SETS_KEY, []);
  if (!Array.isArray(chosen)) chosen = [];
  const opts = { ...PRODUCE_DEFAULTS, ...(lastBuild?.options || load(OPTS_KEY, {})) };
  for (const o of PRODUCE_OPTIONS) if (!o.choices.some(([v]) => v === opts[o.key])) opts[o.key] = o.def;
  let scopeV = sec && scopeSection ? "section" : "song", modeV = "replace";
  const seg = (o, id) => `<div class="field"><span class="field-label"><span id="${id}">${esc(o.name)}</span> ${infoTip(o.tip, { label: o.name })}</span>
    <div class="segmented tle-ab-seg" role="group" aria-labelledby="${id}" data-opt="${o.key}">${o.choices.map(([v, n, tip]) => `<button type="button" data-v="${v}" aria-pressed="${opts[o.key] === v}"${tip ? ` data-tip="${esc(tip)}"` : ""}>${v === "sets" ? icon("palette") : ""}${esc(n)}</button>`).join("")}</div></div>`;
  const stems = stemsPresent(), nProps = (tl.props || []).length;
  const d = h("dialog", { class: "dialog tle-ab", "aria-labelledby": "ab-t" });
  d.innerHTML = `<div class="dialog-head"><h2 id="ab-t">Produce the show</h2><button class="icon-btn ghost" type="button" data-no aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body stack gap-4">
      <p class="small dim tle-ab-sum" data-uses></p>
      ${PRODUCE_OPTIONS.map(o => seg(o, `ab-${o.key}`)).join("")}
      <div class="row wrap tle-ab-chosen" data-setsbox hidden>
        <div class="row wrap tle-ab-chosen" role="list" aria-label="Your color sets" data-chosen></div>
        <button type="button" class="btn btn-sm" data-addsets>${icon("plus")}<span>Add sets</span></button></div>
      ${sec ? `<div class="field"><span class="field-label" id="ab-w">Where</span>
        <div class="segmented tle-ab-seg" role="group" aria-labelledby="ab-w" data-scope><button type="button" data-v="song" aria-pressed="${scopeV === "song"}">Whole song</button><button type="button" data-v="section" aria-pressed="${scopeV === "section"}"><span class="truncate">${esc(sec.name || "Section")}</span></button></div></div>` : ""}
      <div class="field"><span class="field-label"><span id="ab-m">Your cues</span> ${infoTip("Replace: the cues there go, on every lane. Keep mine: new cues only where nothing lights the same LEDs", { label: "Your cues" })}</span>
        <div class="segmented tle-ab-seg" role="group" aria-labelledby="ab-m" data-mode>
          <button type="button" data-v="replace" aria-pressed="true">Replace</button><button type="button" data-v="fill" aria-pressed="false">Keep mine</button></div></div>
    </div>
    <div class="dialog-foot"><div class="tle-sep tle-sep-foot" data-ab-sep hidden role="status"><div class="progress"><i></i></div><span class="small"></span></div><button class="btn btn-subtle" type="button" data-no>Cancel</button><button class="btn btn-primary" type="button" data-ok>${icon("sparkle")}<span>Build</span></button></div>`;
  document.body.append(d);
  d.querySelectorAll("[data-no]").forEach(b => b.onclick = () => d.close());
  // closing it stops a separation it started (one started in the Show panel goes on)
  let mySep = null;
  d.addEventListener("close", () => { if (mySep && sepJob === mySep) mySep.ctrl.abort(); d.remove(); });
  const press = (grp, v) => grp.querySelectorAll("[data-v]").forEach(x => x.setAttribute("aria-pressed", String(x.dataset.v === v)));
  // color sets: chips of the ones picked, "Add sets" opens the Forge's sets to pick more
  const sameSet = (a, b) => a.name === b.name && a.colors.join() === b.colors.join();
  const renderSets = () => {
    d.querySelector("[data-setsbox]").hidden = opts.colors !== "sets";
    d.querySelector("[data-chosen]").innerHTML = chosen.map((x, i) => `<span class="chip tle-ab-chip" role="listitem">${colorStrip(x.colors)}<span>${esc(x.name)}</span><button type="button" class="icon-btn icon-btn-sm btn-ghost" data-unpick="${i}" aria-label="Remove ${esc(x.name)}">${icon("x", { size: 12 })}</button></span>`).join("");
    d.querySelector("[data-addsets] span").textContent = chosen.length ? "Add sets" : "Pick color sets";
  };
  const pickSets = () => colorSetDialog({ PAL, paletteEngine, controllerIds: order(), multi: true, chosen, title: "Color sets for the show",
    onChange: list => { chosen = list.map(x => ({ name: x.name, colors: x.colors.map(c => c.toLowerCase()).slice(0, 12) })); save(SETS_KEY, chosen); renderSets(); } });
  d.querySelectorAll("[data-opt]").forEach(grp => grp.onclick = e => {
    const b = e.target.closest("[data-v]"); if (!b) return;
    opts[grp.dataset.opt] = b.dataset.v; press(grp, b.dataset.v); save(OPTS_KEY, opts); renderSets();
    if (grp.dataset.opt === "colors" && b.dataset.v === "sets" && !chosen.length) pickSets();   // nothing picked yet: pick them now
  });
  d.querySelector("[data-addsets]").onclick = () => pickSets();
  d.querySelector("[data-chosen]").onclick = e => {
    const b = e.target.closest("[data-unpick]"); if (!b) return;
    chosen.splice(+b.dataset.unpick, 1); save(SETS_KEY, chosen); renderSets();
    d.querySelector("[data-addsets]")?.focus();
  };
  d.querySelector("[data-scope]")?.addEventListener("click", e => { const b = e.target.closest("[data-v]"); if (b) { scopeV = b.dataset.v; press(e.currentTarget, scopeV); } });
  d.querySelector("[data-mode]").onclick = e => { const b = e.target.closest("[data-v]"); if (b) { modeV = b.dataset.v; press(e.currentTarget, modeV); } };
  renderSets();
  // what the song analysis found (or will find on Build)
  d.querySelector("[data-uses]").innerHTML = [
    !show.audio ? `<span class="warn">No song yet</span>` : songUnreadable() ? `<span class="warn">This browser can't read the song</span>` : !song?.energy ? "The song is loading" : null,
    tl.bpm ? `${Math.round(tl.bpm)} BPM` : show.audio ? "finds the beats" : null,
    tl.sections.length ? `${tl.sections.length} sections` : show.audio ? "finds the sections" : null,
    stems.length ? stems.map(n => STEM_LABELS[n]).join(", ") : needsSep() ? `<span data-tip="Takes ${stemsWhere().mode === "here" ? "about a minute" : "a few minutes"}">separates the instruments</span>` : null,
    nProps ? `${nProps} props` : `${show.outputs.length} ${show.outputs.length === 1 ? "controller" : "controllers"}`,
  ].filter(Boolean).join(" · ").replace(/^[a-z]/, c => c.toUpperCase());
  d.querySelector("[data-ok]").onclick = ev => withBusy(ev.currentTarget, (async () => {
    if (opts.colors === "sets" && !chosen.length) { pickSets(); return; }
    if (!await ensureAnalysis()) return;
    await analyzeHits();   // the drums and chords on the grid just found: the build plays them
    if (!d.open) return;
    if (needsSep() || sepJob) {   // separate first; or wait for the separation running (its progress here too)
      const box = d.querySelector("[data-ab-sep]");
      box.hidden = false;
      const running = sepJob;
      const p = runSeparation(text => { if (!d.open) return; box.querySelector("span").textContent = text; box.querySelector(".progress > i").style.width = `${sepJob?.total ? Math.round(100 * sepJob.done / sepJob.total) : 0}%`; });
      if (!running) mySep = sepJob;
      await p;
      if (!d.open) return;
      box.hidden = true;
    }
    const n = await runBuild({ options: { ...opts }, seed: Math.floor(Math.random() * 1e6), scope: { mode: modeV, section: scopeV === "section" ? sec?.id || null : null }, sets: opts.colors === "sets" ? chosen : [] });
    d.close();
    builtToast(n);
  })());
  openDialog(d);
}
// the last build again, another way: it takes the build back first while that's still the last change
// (after other edits, it builds anew over them rather than undoing yours)
async function tryAnother() {
  if (!lastBuild || gone) return;
  if (lastBuild.seq >= 0 && lastBuild.seq === histSeq) undo();
  builtToast(await runBuild({ ...lastBuild, seed: lastBuild.seed + 1 }));
}

// ------------------------------------------------------------------ inspector
function fxMeta(fx) {
  const d = FXDATA[fx] ?? "";
  const parts = d.split(";");
  const sl = d === "" ? ["!", "!"] : (parts[0] || "").split(",");
  const sliders = SLIDER_KEYS.map((k, i) => { const n = sl[i]; return n === undefined || n === "" ? null : { key: k, name: n === "!" ? SLIDER_NAMES[i] : n.replace(/=.*$/, "") }; });
  const co = parts[1] === undefined ? ["!", "!", "!"] : parts[1].split(",");
  const colors = [0, 1, 2].map(i => { const n = co[i]; return n === undefined || n === "" ? null : n === "!" ? COLOR_NAMES[i] : n; });
  const palette = parts[2] === undefined ? true : parts[2] !== "";
  return { sliders, colors, palette };
}

// ---------- Glowsmith's own effects (music-fx.js): what they play, where, in which colors; layers of them
const GS_KEYS = ["bri"];   // what changes over a cue with a music look (its speed etc. are WLED's)
const GS_SRC = {
  notes: { vocals: "Vocals", piano: "Piano", guitar: "Guitar", bass: "Bass", other: "Other instruments" },
  events: { kick: "Kick drum", snare: "Snare", hat: "Hi-hats", accent: "Accents (the big hits)", vocal: "The singing (each note)", bassnote: "Bass notes",
    guitar: "Guitar notes", piano: "Piano notes", other: "Other instruments' notes", beat: "Every beat", half: "Every half beat", bar: "Every bar" },
  level: { level: "The whole song's loudness", bass: "Bass (low end)", treble: "Treble (the highs)", vocals: "Vocals", drums: "Drums", bassline: "Bass guitar",
    guitar: "Guitar", piano: "Piano", other: "Other instruments" },
};
const GS_STYLES = { fill: "Fill", sparkle: "Sparkles", ripple: "Ripple", chase: "Chase", forward: "Forward", back: "Back", pingpong: "Back & forth", out: "Outward" };
const GS_AXES = { strip: "The lights in order", x: "Across the house", y: "Up the house", radial: "Out from the middle", group: "Along the group" };
const GS_STEM = { vocals: "vocals", drums: "drums", bassline: "bass", guitar: "guitar", piano: "piano", other: "other" };   // a loudness → its separated track
const GS_MAX_LAYERS = 4;
const gsKind = fx => fx === "notes" ? "notes" : fx === "hits" ? "events" : "level";
const gsSrcName = (fx, s) => GS_SRC[gsKind(fx)][s] || s;
function gsName(g) {
  if (!g) return "";
  if (g.fx === "stack") return (g.layers || []).map(gsName).join(" + ") || "Layers";
  return `${MUSIC_FX[g.fx]?.name || "Effect"}${g.src ? ` · ${gsSrcName(g.fx, g.src)}` : ""}`;
}
const gsAxis = g => g.axis || ((g.fx === "sweep" && g.style !== "out") || g.fx === "wave" ? "x" : "strip");   // music-fx.js's own default
const SEPARATE = "Needs the instruments separated";
/** why an effect can't play `src` in this song yet (null: it can) */
function gsNeeds(fx, src) {
  const kind = gsKind(fx);
  if (kind === "notes") return tl.notes?.[src]?.length ? null : stemsPresent().length ? "Not in this song" : SEPARATE;
  if (kind === "events") {
    if (["beat", "half", "bar"].includes(src)) return tl.bpm ? null : "Needs the song's beats";
    if (tl.hits?.[src]?.length) return null;
    return ["kick", "snare", "hat", "accent"].includes(src) ? (show.audio ? "Not found in the song yet" : "Needs a song") : stemsPresent().length ? "Not in this song" : SEPARATE;
  }
  if (GS_STEM[src]) return tl.stems?.level?.[GS_STEM[src]] ? null : stemsPresent().length ? "Not in this song" : SEPARATE;
  return tl.energy ? null : show.audio ? "Reading the song…" : "Needs a song";
}
/** a cue's colors, for a music look made from it: its color set's, or its own (a WLED look: its color slots, else its palette's) */
function lookColors(x) {
  if (x.cset?.colors?.length) return x.cset.colors.slice(0, 8).map(hexRgb);
  if (x.state.gs) return musicColors(x.state.gs);
  const s = x.state.seg?.[0] || {}, cols = (s.col || []).filter(c => Array.isArray(c) && c.some(Boolean)).map(c => c.slice(0, 3));
  if (!cols.length && s.pal > 0 && paletteEngine) { try { return paletteEngine.paletteColors(s.pal, 4).map(c => c.slice(0, 3)); } catch {} }
  return cols;
}
// which layer cards are open (the first, until you open others), for the cue they were opened on
let gsOpen = new Set([0]), gsOpenFor = "";

function gsPanel(c) {
  const g = c.state.gs, stack = g.fx === "stack", layers = stack ? g.layers || [] : [g];
  if (gsOpenFor !== c.id) { gsOpenFor = c.id; gsOpen = new Set([0]); }
  const n = layers.length;
  const head = `<div class="field"><span class="field-label" id="ti-fx-l">Effect</span>
      <button type="button" class="tle-fxbtn" data-fxbtn aria-labelledby="ti-fx-l ti-fx-n" data-tip="Choose an effect"><canvas width="${PICTURE.width}" height="${PICTURE.height}" data-fxpic aria-hidden="true"></canvas>
        <span class="truncate" id="ti-fx-n">${esc(stack ? `${n} layers` : MUSIC_FX[g.fx]?.name || "")}</span><span class="tle-gs-tag" data-tip="${esc(stack ? "Effects drawn over each other: the brighter one shows" : MUSIC_FX[g.fx]?.hint || "")}">${icon("music", { size: 12 })}Music</span><span class="small dim">Change…</span></button>
      </div>`;
  const add = `<div class="row wrap tle-gs-add"><button type="button" class="btn btn-sm" data-gs-add ${n >= GS_MAX_LAYERS ? "disabled" : ""}>${icon("layers")}<span>Add a layer</span></button>
      <span class="small dim">${stack || n >= GS_MAX_LAYERS ? `${n} of ${GS_MAX_LAYERS}` : ""}</span></div>`;
  if (!stack) return head + gsControls(g, null, c) + add;
  return head + `<div class="field"><span class="field-label">Colors${c.cset ? ` <span class="dim">· ${esc(c.cset.name)}</span>` : ""}</span>
      <div class="row wrap"><button type="button" class="btn btn-sm" data-gsets data-l="">${icon("palette")}<span>Color sets</span></button>${infoTip("For every layer; each layer also has its own", { label: "Color sets" })}</div></div>
    <div class="field"><span class="field-label" id="ti-layers-l">Layers</span>
      <div class="tle-layers" role="list" aria-labelledby="ti-layers-l">${layers.map((l, i) => {
        const open = gsOpen.has(i), nm = `Layer ${i + 1}`;
        return `<div class="tle-layer${open ? " is-open" : ""}" role="listitem" data-layer="${i}">
          <div class="tle-layer-head">
            <button type="button" class="tle-layer-tog" data-ltog="${i}" aria-expanded="${open}" aria-controls="ti-layer-${i}" title="${esc(`${nm}: ${gsName(l)}`)}">${icon(open ? "chevron-down" : "chevron-right", { size: 12 })}<canvas width="${PICTURE.width}" height="${PICTURE.height}" data-lpic="${i}" aria-hidden="true"></canvas><span class="truncate"><b>${nm}:</b> ${esc(gsName(l))}</span></button>
            <button type="button" class="icon-btn icon-btn-sm btn-ghost" data-lmove="${i}" data-d="-1" aria-label="Move ${nm} up" data-tip="Move up" ${i === 0 ? "disabled" : ""}>${icon("chevron-up", { size: 12 })}</button>
            <button type="button" class="icon-btn icon-btn-sm btn-ghost" data-lmove="${i}" data-d="1" aria-label="Move ${nm} down" data-tip="Move down" ${i === n - 1 ? "disabled" : ""}>${icon("chevron-down", { size: 12 })}</button>
            <button type="button" class="icon-btn icon-btn-sm btn-ghost" data-ldel="${i}" aria-label="Remove ${nm}" data-tip="Remove the layer">${icon("x", { size: 12 })}</button></div>
          <div class="tle-layer-body" id="ti-layer-${i}" ${open ? "" : "hidden"}>
            <div class="field"><span class="field-label" id="ti-lfx-${i}">Effect</span>
              <button type="button" class="tle-fxbtn tle-gs-lfx" data-lfx="${i}" aria-labelledby="ti-lfx-${i} ti-lfx-n${i}"><span class="truncate" id="ti-lfx-n${i}" data-tip="${esc(MUSIC_FX[l.fx]?.hint || "")}">${esc(MUSIC_FX[l.fx]?.name || "")}</span><span class="small dim">Change…</span></button></div>
            ${gsControls(l, i, c)}</div></div>`;
      }).join("")}</div></div>` + add;
}
// a music effect's settings (L: its layer, or null for the look itself)
function gsControls(g, L, c) {
  const def = MUSIC_FX[g.fx];
  if (!def) return "";
  const p = L === null ? "tg" : `tg${L}`, dl = `data-l="${L ?? ""}"`, of = L === null ? "" : ` (layer ${L + 1})`;
  const out = [];
  if (def.src) {
    const cur = g.src ?? def.srcDef, ok = [], need = new Map();
    for (const s of def.src) { const why = gsNeeds(g.fx, s); if (!why) ok.push(s); else need.set(why, [...(need.get(why) || []), s]); }
    const opt = (s, off) => `<option value="${s}"${s === cur ? " selected" : ""}${off ? " disabled" : ""}>${esc(gsSrcName(g.fx, s))}</option>`;
    const why = gsNeeds(g.fx, cur);
    out.push(`<div class="field"><label class="field-label" for="${p}-src">Plays</label>
      <select id="${p}-src" class="select select-sm" data-gsrc ${dl}>${ok.map(s => opt(s, false)).join("")}${[...need].map(([w, list]) => `<optgroup label="${esc(w)}">${list.map(s => opt(s, true)).join("")}</optgroup>`).join("")}</select>
      ${why ? `<div class="field-hint warn tle-gs-need">${esc(gsSrcName(g.fx, cur))}: ${esc(why.toLowerCase().replace(/[.…]$/, ""))}.${why === SEPARATE
        ? ` ${sepJob ? `<span data-gs-sep>${esc(sepText())}</span>` : `<button type="button" class="btn btn-xs" data-gs-sep-run ${show.audio && !songUnreadable() ? "" : "disabled"}>${icon("layers", { size: 12 })}<span>Separate the instruments</span></button>`}` : ""}</div>` : ""}</div>`);
  }
  if (def.styles) {
    const st = g.style ?? def.styles[0];
    out.push(`<div class="field"><span class="field-label" id="${p}-st-l">Style</span><div class="segmented tle-gs-styles" role="group" aria-labelledby="${p}-st-l" data-gstyle ${dl}>
      ${def.styles.map(s => `<button type="button" data-v="${s}" aria-pressed="${s === st}">${esc(GS_STYLES[s] || s)}</button>`).join("")}</div></div>`);
  }
  const ax = gsAxis(g), house = ["x", "y", "radial"].includes(ax);
  out.push(`<div class="field"><label class="field-label" for="${p}-ax">Across</label>
    <select id="${p}-ax" class="select select-sm" data-gaxis ${dl}>${AXES.map(a => `<option value="${a}"${a === ax ? " selected" : ""}>${esc(GS_AXES[a] || a)}</option>`).join("")}</select>
    ${house && houseLaid === false ? `<div class="field-hint">No layout yet: it runs along the lights. <a href="layout.html">Place them</a></div>`
      : ax === "group" && !isGroup(c.controllerId) ? `<div class="field-hint">Only on a group lane; here: along the lights</div>` : ""}</div>`);
  const params = Object.entries(def.params);
  if (params.length) out.push(`<div class="tle-gs-params">${params.map(([k, d]) => {
    const v = g[k] ?? d.def, id = `${p}-${k}`;
    if (d.min === 0 && d.max === 1) return `<label class="check small tle-gs-check"><input type="checkbox" class="switch" role="switch" data-gp="${k}" ${dl} ${v ? "checked" : ""}> ${esc(d.name)}</label>`;
    return `<label class="small" for="${id}">${esc(d.name)}</label><input id="${id}" type="range" class="slider" min="${d.min}" max="${d.max}" step="${d.max - d.min > 500 ? 10 : 1}" value="${v}" data-gp="${k}" ${dl}><span class="small mono dim">${v}</span>`;
  }).join("")}</div>`);
  const cols = g.col?.length ? g.col : [[255, 255, 255]];
  out.push(`<div class="field"><span class="field-label">Colors${L === null && c.cset ? ` <span class="dim">· ${esc(c.cset.name)}</span>` : ""}${g.fx === "chord" ? ` ${infoTip("A color per chord: the twelve keys take the colors in turn", { label: "Chord colors" })}` : g.fx === "notes" ? ` ${infoTip(`Each note takes the next color${g.pitchColor ? ", by its pitch" : ""}`, { label: "Note colors" })}` : ""}</span>
    <div class="row wrap tle-gs-colors">${cols.map((col, i) => `<span class="tle-gs-color"><input type="color" value="${rgbHex(col)}" data-gcol="${i}" ${dl} aria-label="Color ${i + 1}${of}">${cols.length > 1 ? `<button type="button" class="tle-gs-colx" data-gcolx="${i}" ${dl} aria-label="Remove color ${i + 1}${of}">${icon("x", { size: 10 })}</button>` : ""}</span>`).join("")}
      ${cols.length < 8 ? `<button type="button" class="icon-btn icon-btn-sm tle-gs-coladd" data-gcoladd ${dl} aria-label="Add a color${of}" data-tip="Add a color">${icon("plus", { size: 14 })}</button>` : ""}
      <button type="button" class="btn btn-sm" data-gsets ${dl}>${icon("palette")}<span>Color sets</span></button></div>
    </div>`);
  return out.join("");
}
const GS_ADD_COLORS = [[255, 255, 255], [255, 40, 140], [40, 120, 255], [40, 220, 90], [255, 200, 40], [170, 70, 255], [255, 80, 30], [0, 220, 220]];
function bindMusicPanel(box, c, { gsEach, openMusicSets, showCtls, multi, count }) {
  const Lof = el => el.dataset.l === "" || el.dataset.l === undefined ? null : +el.dataset.l;
  const at = (x, L) => { const g = x.state.gs; return L === null ? (g.fx === "stack" ? null : g) : g.fx === "stack" ? g.layers?.[L] || null : null; };
  // a change to one effect's settings, on every selected cue that has it (a cue with another look gets this one)
  const base = structuredClone(c.state.gs);
  const setting = (L, fn, merge = false, keep = false) => gsEach(x => {
    if (!at(x, L)) x.state = { gs: structuredClone(base) };
    fn(at(x, L), x);
  }, merge, keep);
  const g0 = L => (L === null ? c.state.gs : c.state.gs.layers?.[L]);
  const lpic = box.querySelectorAll("[data-lpic]");
  lpic.forEach(cv => drawMusicPicture(cv, c.state.gs.layers[+cv.dataset.lpic]));
  box.querySelectorAll("[data-gsrc]").forEach(s => s.onchange = () => setting(Lof(s), g => { if (MUSIC_FX[g.fx].src?.includes(s.value)) g.src = s.value; }));
  box.querySelectorAll("[data-gstyle]").forEach(grp => grp.onclick = e => { const b = e.target.closest("[data-v]"); if (b) setting(Lof(grp), g => { if (MUSIC_FX[g.fx].styles?.includes(b.dataset.v)) g.style = b.dataset.v; }); });
  box.querySelectorAll("[data-gaxis]").forEach(s => s.onchange = () => setting(Lof(s), g => { g.axis = s.value; }));
  box.querySelectorAll("[data-gp]").forEach(inp => {
    const L = Lof(inp), k = inp.dataset.gp;
    if (inp.type === "checkbox") inp.onchange = () => setting(L, g => { if (k in MUSIC_FX[g.fx].params) g[k] = inp.checked ? 1 : 0; });
    else inp.oninput = () => { inp.nextElementSibling.textContent = inp.value; setting(L, g => { if (k in MUSIC_FX[g.fx].params) g[k] = +inp.value; }, `gp${L}${k}`, true); };
  });
  // colors: the whole list, as this cue has it (so every selected cue ends up with the same)
  const cols = L => (g0(L)?.col?.length ? g0(L).col : [[255, 255, 255]]).map(v => v.slice());
  const setCols = (L, list, merge, keep) => setting(L, (g, x) => { g.col = list.map(v => v.slice()); delete x.cset; }, merge, keep);
  box.querySelectorAll("[data-gcol]").forEach(inp => inp.oninput = () => { const L = Lof(inp), list = cols(L); list[+inp.dataset.gcol] = hexRgb(inp.value); setCols(L, list, `gcol${L}${inp.dataset.gcol}`, true); });
  box.querySelectorAll("[data-gcolx]").forEach(b => b.onclick = () => { const L = Lof(b), list = cols(L); list.splice(+b.dataset.gcolx, 1); setCols(L, list); });
  box.querySelectorAll("[data-gcoladd]").forEach(b => b.onclick = () => {
    const L = Lof(b), list = cols(L), have = new Set(list.map(v => v.join()));
    list.push((GS_ADD_COLORS.find(v => !have.has(v.join())) || GS_ADD_COLORS[0]).slice());
    setCols(L, list);
  });
  box.querySelectorAll("[data-gsets]").forEach(b => b.onclick = () => openMusicSets(Lof(b)));
  box.querySelector("[data-gs-sep-run]")?.addEventListener("click", () => runSeparation(text => box.querySelectorAll("[data-gs-sep]").forEach(el => { el.textContent = text; })));
  // layers
  box.querySelectorAll("[data-ltog]").forEach(b => b.onclick = () => {
    const i = +b.dataset.ltog, open = !gsOpen.has(i);
    if (open) gsOpen.add(i); else gsOpen.delete(i);
    b.setAttribute("aria-expanded", String(open));
    b.querySelector("svg").outerHTML = icon(open ? "chevron-down" : "chevron-right", { size: 12 });
    b.closest(".tle-layer").classList.toggle("is-open", open);
    box.querySelector(`#ti-layer-${i}`).hidden = !open;
  });
  const stackOf = x => { const g = x.state.gs; return g.fx === "stack" ? g : (x.state.gs = { fx: "stack", layers: [g] }); };
  box.querySelectorAll("[data-lmove]").forEach(b => b.onclick = () => {
    const i = +b.dataset.lmove, j = i + +b.dataset.d;
    gsEach(x => { const ls = x.state.gs.layers; if (ls?.[i] && ls[j]) [ls[i], ls[j]] = [ls[j], ls[i]]; });
    const oi = gsOpen.has(i), oj = gsOpen.has(j); gsOpen.delete(i); gsOpen.delete(j); if (oi) gsOpen.add(j); if (oj) gsOpen.add(i);
    renderInspector();
    $(`.tle-insp [data-lmove="${j}"][data-d="${b.dataset.d}"]:not(:disabled)`)?.focus();
  });
  box.querySelectorAll("[data-ldel]").forEach(b => b.onclick = () => {
    const i = +b.dataset.ldel;
    gsOpen = new Set([...gsOpen].filter(k => k !== i).map(k => k > i ? k - 1 : k));
    gsEach(x => { const g = x.state.gs; if (g.fx !== "stack" || !g.layers[i]) return; g.layers.splice(i, 1); if (g.layers.length === 1) x.state.gs = g.layers[0]; });   // one left: just that effect
  });
  // the picker for one layer (or a new one): music effects only; picks after the first change that layer
  const layerDialog = (i, title) => {
    let target = i;
    fxDlg = effectDialog({
      createEngine, FX, FXDATA, paletteEngine, musicOnly: true, gs: i === null ? null : g0(i) || c.state.gs, colors: lookColors(c), controllerIds: showCtls(), title,
      onMusic: fx => {
        if (target === null) {   // the new layer
          gsEach(x => { const st = stackOf(x); if (st.layers.length < GS_MAX_LAYERS) st.layers.push(musicLook(fx, lookColors(x))); });
          target = Math.min(GS_MAX_LAYERS, (cueById(c.id)?.state.gs.layers?.length || 1)) - 1;
          gsOpen = new Set([target]);
          renderInspector();
          return;
        }
        const k = target;
        gsEach(x => {
          const g = x.state.gs, l = g.fx === "stack" ? g.layers[k] : k === 0 ? g : null;
          if (!l) return;
          const nl = musicLook(fx, l.col, l);
          if (g.fx === "stack") g.layers[k] = nl; else x.state.gs = nl;
        });
      },
      onClose: () => { fxDlg = null; },
    });
    fxDlg.layer = true;
  };
  box.querySelector("[data-gs-add]")?.addEventListener("click", () => layerDialog(null, multi ? `A new layer for ${count} cues` : "Effect for a new layer"));
  box.querySelectorAll("[data-lfx]").forEach(b => b.onclick = () => layerDialog(+b.dataset.lfx, `Effect for layer ${+b.dataset.lfx + 1}`));
}

let presetCache = new Map();   // controllerId → [{ id, name, state }]
async function scenesOf(cid) {
  if (presetCache.has(cid)) return presetCache.get(cid);
  const file = await wled(cid).presets();
  const list = Object.entries(file || {}).map(([id, p]) => ({ id: +id, p })).filter(({ id, p }) => id > 0 && p && Array.isArray(p.seg) && !p.playlist && !/^⟳/.test(p.n || ""))
    .map(({ id, p }) => ({ id, name: p.n || `Preset ${id}`, state: { seg: p.seg.filter(s => s && (s.stop === undefined || s.stop > (s.start || 0))).slice(0, TL_LIMITS.segs).map(s => { const { id: _, ...rest } = s; return rest; }) } }))
    .filter(x => x.state.seg.length).sort((a, b) => a.name.localeCompare(b.name));
  presetCache.set(cid, list);
  return list;
}

function renderInspector() {
  const box = $(".tle-insp");
  if (!box) return;

  const cs = [...sel].map(cueById).filter(Boolean);
  if (!cs.length) return selSection ? renderSectionPanel(box) : renderShowPanel(box);
  const c = cs[0], multi = cs.length > 1;
  const gs = c.state.gs || null;   // Glowsmith's own effect (music-fx.js) instead of WLED's
  const seg = c.state.seg?.[0] || {};
  const scene = !gs && (c.source?.kind === "scene" || c.state.seg.length > 1);
  if (gs && !GS_KEYS.includes(keyParam)) keyParam = "bri";
  const meta = fxMeta(seg.fx ?? 0);
  const sameLane = cs.every(x => x.controllerId === c.controllerId);
  const onCtl = cs.every(x => !isGroup(x.controllerId) && !isProp(x.controllerId));
  const inGroup = cs.some(x => isGroup(x.controllerId));
  const laneOpt = id => `<option value="${esc(id)}"${id === c.controllerId ? " selected" : ""}${scene && (isGroup(id) || isProp(id)) ? " disabled" : ""}>${esc(laneName(id))}</option>`;
  const laneOpts = groupLanes().map(laneOpt).join("") + order().map(cid => { const ps = propsOf(cid); return ps.length ? `<optgroup label="${esc(laneName(cid))}">${[cid, ...ps.map(p => p.id)].map(laneOpt).join("")}</optgroup>` : laneOpt(cid); }).join("");
  const r = c.react || null;
  box.innerHTML = `
    <div class="card-head"><span class="px-label grow">${multi ? `${cs.length} cues` : "Cue"}</span>
      <button class="icon-btn icon-btn-sm btn-ghost" data-repeat aria-label="Repeat" data-tip="Repeat… (R)">${icon("refresh")}</button>
      <button class="icon-btn icon-btn-sm btn-ghost" data-dup aria-label="Duplicate" data-tip="Duplicate (⌘D)">${icon("copy")}</button>
      <button class="icon-btn icon-btn-sm btn-ghost" data-del aria-label="Delete cue${multi ? "s" : ""}" data-tip="Delete (⌫)">${icon("trash")}</button></div>
    <div class="card-body stack gap-4 tle-form">
      ${multi ? `<p class="small dim">Changes apply to all of them ${infoTip("←/→ move them a beat (⇧: a bar), ↑/↓ a lane", { label: "Keys" })}</p>` : `
      <div class="field"><label class="field-label" for="ti-name">Name</label><input id="ti-name" class="input input-sm" maxlength="60" data-k="name" value="${esc(c.name || "")}" placeholder="${esc(lookName({ ...c, name: "" }))}"></div>
      <div class="form-grid tle-grid3">
        <div class="field"><label class="field-label" for="ti-at">Start (s)</label><input id="ti-at" class="input input-sm" type="number" step="0.01" min="0" data-k="at" value="${(c.at / 1000).toFixed(2)}"></div>
        <div class="field"><label class="field-label" for="ti-dur">Length (s)</label><input id="ti-dur" class="input input-sm" type="number" step="0.01" min="0.05" data-k="dur" value="${(c.dur / 1000).toFixed(2)}"></div>
        <div class="field"><label class="field-label" for="ti-lane">Lane</label><select id="ti-lane" class="select select-sm" data-k="lane">${laneOpts}</select></div>
      </div>`}
      <div class="field"><span class="field-label" id="ti-look-l">Look</span>
        <div class="segmented" role="group" aria-labelledby="ti-look-l" data-look>
          <button type="button" data-v="effect" aria-pressed="${!scene}">${icon("sparkle")}Effect</button><button type="button" data-v="scene" aria-pressed="${scene}" ${sameLane && onCtl ? "" : `disabled data-tip="${onCtl ? "Select cues of one lane: scenes belong to a controller" : "Scenes belong to a whole controller: not on a group's or a prop's lane"}"`}>${icon("layers")}Scene</button></div></div>
      ${scene ? `<div class="field"><span class="field-label"><label for="ti-scene">Scene on ${esc(ctl(c.controllerId)?.name || "")}</label> ${infoTip("Scenes saved in the Forge. The cue keeps a copy: pick it again after changing it", { label: "Scenes" })}</span>
          <select id="ti-scene" class="select select-sm" data-scene><option>${esc(c.source?.name || "Loading…")}</option></select></div>`
      : gs ? gsPanel(c)
      : `<div class="field"><span class="field-label" id="ti-fx-l">Effect</span>
          <button type="button" class="tle-fxbtn" data-fxbtn aria-labelledby="ti-fx-l ti-fx-n" data-tip="Choose an effect (the Forge's picker)"><canvas width="${PICTURE.width}" height="${PICTURE.height}" data-fxpic aria-hidden="true"></canvas>
            <span class="truncate" id="ti-fx-n">${esc(FX[seg.fx ?? 0] || "")}</span>${FXM.colorMode(FXDATA[seg.fx ?? 0]) === "fixed" ? `<span data-tip="${esc(FXM.MODE_TIP.fixed)}">🔒</span>` : ""}<span class="small dim">Change…</span></button></div>
        ${meta.colors.some(Boolean) || meta.palette ? `<div class="field"><span class="field-label">Colors${c.cset ? ` <span class="dim">· ${esc(c.cset.name)}</span>` : ""}</span><div class="row wrap tle-colors">${meta.colors.map((n, i) => n ? `<label class="tle-color" title="${esc(n)}"><input type="color" data-col="${i}" value="${rgbHex(seg.col?.[i])}" aria-label="${esc(n)}"><span class="small dim">${esc(n)}</span></label>` : "").join("")}
          <button type="button" class="btn btn-sm" data-csets>${icon("palette")}<span>Color sets</span></button></div></div>` : ""}
        ${meta.palette ? `<div class="field"><span class="field-label" id="ti-pal-l">Palette</span><button type="button" class="tle-palbtn" data-palbtn aria-labelledby="ti-pal-l ti-pal-n"><i style="background:${paletteCss(seg.pal ?? 0, paletteEngine)}"></i><span class="truncate" id="ti-pal-n">${esc((PAL[seg.pal ?? 0] || "").replace(/^\* /, ""))}</span><span class="small dim">Change…</span></button></div>` : ""}
        ${meta.sliders.map(s => s ? `<div class="field"><label class="field-label" for="ti-${s.key}">${esc(s.name)}</label><input id="ti-${s.key}" type="range" class="slider" min="0" max="${s.key === "c3" ? 31 : 255}" data-sl="${s.key}" value="${seg[s.key] ?? 128}"></div>` : "").join("")}`}
      <div class="field"><label class="field-label" for="ti-bri">Brightness</label><input id="ti-bri" type="range" class="slider" min="0" max="255" data-k="bri" value="${c.bri ?? 255}"></div>
      <div class="field"><span class="field-label" id="ti-beat-l">On the beat</span>
        <div class="segmented tle-beats" role="group" aria-labelledby="ti-beat-l" data-beat>
          ${["", ...BEAT_LOOKS].map(b => `<button type="button" data-v="${b}" aria-pressed="${(c.beat || "") === b}" ${b ? `data-tip="${esc(BEAT_HINTS[b])}"` : ""}>${esc(BEAT_NAMES[b])}</button>`).join("")}</div>
        ${c.beat ? `<div class="row tle-beat-on"><label class="small dim" for="ti-on">On</label><select id="ti-on" class="select select-sm" data-beat-on>${Object.entries(BEAT_ON_NAMES).map(([k, nm]) => `<option value="${k}"${(c.beatOn || "beat") === k ? " selected" : ""}${!["beat", "half", "bar"].includes(k) && !tl.hits?.[k]?.length ? " disabled" : ""}${["vocal", "bassnote", "guitar", "piano", "other"].includes(k) && !tl.hits?.[k]?.length ? " hidden" : ""}>${nm}</option>`).join("")}</select></div>` : ""}
        ${c.beat && !tl.bpm && !["kick", "snare", "hat"].includes(c.beatOn) ? `<div class="field-hint warn">No beats yet: find them in Song &amp; settings</div>` : ""}
        ${c.beat === "chase" && !inGroup ? `<div class="field-hint">A chase runs on a group lane; here it pulses</div>` : ""}</div>
      <div class="field"><span class="field-label"><span id="ti-react-l">Follow the music</span> ${infoTip(gs ? "Brightness rises and falls with the song" : "Brightness, speed or intensity rise and fall with the song", { label: "Follow the music" })}</span>
        <div class="segmented" role="group" aria-labelledby="ti-react-l" data-react-to>
          <button type="button" data-v="" aria-pressed="${!r}">Off</button><button type="button" data-v="level" aria-pressed="${r?.to === "level"}">Loudness</button><button type="button" data-v="bass" aria-pressed="${r?.to === "bass"}">Bass</button><button type="button" data-v="treble" aria-pressed="${r?.to === "treble"}">Treble</button></div>
        ${stemsPresent().length ? `<div class="segmented tle-react-stems" role="group" aria-label="Follow an instrument" data-react-to>${stemsPresent().map(n => `<button type="button" data-v="${STEM_REACT[n]}" aria-pressed="${r?.to === STEM_REACT[n]}"><i class="mini-dot" style="background:${STEM_COLORS[n]}"></i>${esc(STEM_LABELS[n])}</button>`).join("")}</div>` : ""}
        ${tl.stems?.pitch && !gs ? `<label class="check small tle-hue"><input type="checkbox" data-react-hue ${r?.hue ? "checked" : ""}> Color follows the singing (low notes red, high notes violet)</label>` : ""}
        ${r && (r.bri || r.sx || r.ix || !r.hue) ? `<div class="tle-react">${[["bri", "Brightness"], ["sx", "Speed"], ["ix", "Intensity"]].filter(([k]) => !gs || k === "bri").map(([k, n]) => `<label class="small" for="tr-${k}">${n}</label><input id="tr-${k}" type="range" class="slider" min="0" max="100" data-react="${k}" value="${r[k] || 0}" aria-label="${n} follows the music by"><span class="small mono dim">${r[k] || 0}%</span>`).join("")}</div>
          ${tl.energy ? "" : `<div class="field-hint warn">${show.audio ? "Reading the song…" : "No song yet"}</div>`}` : ""}</div>
      ${multi ? "" : keyPanel(c)}
      <div class="form-grid">
        <div class="field"><label class="field-label" for="ti-fi">Fade in (s)</label><input id="ti-fi" class="input input-sm" type="number" min="0" step="0.1" data-k="fadeIn" value="${((c.fadeIn || 0) / 1000).toFixed(1)}"></div>
        <div class="field"><label class="field-label" for="ti-fo">Fade out (s)</label><input id="ti-fo" class="input input-sm" type="number" min="0" step="0.1" data-k="fadeOut" value="${((c.fadeOut || 0) / 1000).toFixed(1)}"></div>
      </div>
    </div>`;
  const ids = cs.map(x => x.id);
  const each = (fn, merge, keepInspector = false) => edit(t => { for (const id of ids) { const x = t.cues.find(y => y.id === id); if (x) fn(x); } }, { merge, keepInspector });
  const look = (fn, merge, keep = false) => each(x => {
    if (x.state.gs) { const cols = musicColors(x.state.gs); x.state = effectState({ fx: 0, col: [0, 1, 2].map(i => cols[i]?.slice() || [0, 0, 0]) }); }   // back to WLED's, in its colors
    else if (x.state.seg.length !== 1 || x.source?.kind === "scene") { x.state = DEFAULT_LOOK(); delete x.source; delete x.cset; }
    fn(x.state.seg[0], x);
    delete x.source;
    lastLook = { state: structuredClone(x.state) };
  }, merge, keep);
  box.querySelector("[data-dup]").onclick = duplicateSelected;
  box.querySelector("[data-del]").onclick = removeSelected;
  box.querySelector("[data-repeat]").onclick = repeatDialog;
  box.querySelectorAll("[data-k]").forEach(inp => {
    const k = inp.dataset.k;
    inp.addEventListener(inp.type === "range" ? "input" : "change", () => {
      const v = inp.value;
      if (k === "name") each(x => { if (v.trim()) x.name = v.trim(); else delete x.name; }, false, true);
      else if (k === "lane") { if (cs.every(x => laneOk(x, v))) each(x => { x.controllerId = v; }); lastLane = v; }
      else if (k === "bri") each(x => { x.bri = +v; }, "bri", true);
      // the start keeps the length (the end of the show at most); the length is cut at the show's end. The fields show what was kept
      else if (k === "at") { each(x => { x.at = clamp(Math.round((+v || 0) * 1000), 0, tl.durationMs - x.dur); }, false, true); showTimes(); }
      else if (k === "dur") { each(x => { x.dur = clamp(Math.round((+v || 0) * 1000), TL_LIMITS.minDurMs, tl.durationMs - x.at); }, false, true); showTimes(); }
      else each(x => { x[k] = Math.max(0, Math.round(+v * 1000)); }, false, true);
    });
  });
  const showTimes = () => {
    const x = cueById(c.id); if (!x) return;
    const at = box.querySelector("#ti-at"), dur = box.querySelector("#ti-dur");
    if (at) at.value = (x.at / 1000).toFixed(2);
    if (dur) dur.value = (x.dur / 1000).toFixed(2);
  };
  box.querySelector("[data-look]").onclick = async e => {
    const b = e.target.closest("button"); if (!b || b.disabled) return;
    if (b.dataset.v === "effect" && scene) each(x => { x.state = lastLook?.state ? structuredClone(lastLook.state) : DEFAULT_LOOK(); delete x.source; });
    if (b.dataset.v === "scene" && !scene) {
      try {
        const list = await scenesOf(c.controllerId);
        if (!list.length) { toast(`${ctl(c.controllerId)?.name || "This controller"} has no saved scenes. Save one in the Forge first.`, { kind: "error" }); return; }
        each(x => { x.state = structuredClone(list[0].state); x.source = { kind: "scene", name: list[0].name }; });
      } catch (err) { toast(`Couldn't load the scenes: ${err.message}`, { kind: "error" }); }
    }
  };
  const sceneSel = box.querySelector("[data-scene]");
  if (sceneSel) scenesOf(c.controllerId).then(list => {
    if (!sceneSel.isConnected) return;
    sceneSel.innerHTML = list.map(p => `<option value="${p.id}"${p.name === c.source?.name ? " selected" : ""}>${esc(p.name)}</option>`).join("") + (list.some(p => p.name === c.source?.name) ? "" : `<option selected disabled>${esc(c.source?.name || "Choose a scene")}</option>`);
    sceneSel.onchange = () => { const p = list.find(x => x.id === +sceneSel.value); if (p) each(x => { x.state = structuredClone(p.state); x.source = { kind: "scene", name: p.name }; }); };
  }).catch(err => { if (sceneSel.isConnected) sceneSel.innerHTML = `<option>Couldn't load: ${esc(err.message)}</option>`; });
  // the effect: the Forge's picker (a dialog that stays open while you try effects); a cue's color set follows it
  const showCtls = () => show.outputs.map(o => o.controllerId);
  // the picker's WLED pictures for a music look: in its colors
  const pickSeg = gs ? { fx: 0, col: [0, 1, 2].map(i => lookColors(c)[i] || [0, 0, 0]) } : seg;
  const fxpic = box.querySelector("[data-fxpic]");
  if (fxpic) { if (gs) drawMusicPicture(fxpic, gs); else drawPicture(fxpic, createEngine, seg.fx ?? 0, seg); }
  box.querySelector("[data-fxbtn]")?.addEventListener("click", () => {
    fxDlg = effectDialog({
      createEngine, FX, FXDATA, paletteEngine, seg: pickSeg, gs, colors: lookColors(c), scene, controllerIds: showCtls(),
      title: multi ? `Effect for ${cs.length} cues` : `Effect for ${lookName(c)}`,
      onFx: fx => look((s, x) => {
        s.fx = fx;
        const r = x.cset && FXM.applySet(s, x.cset.colors, FXDATA[fx], PAL);
        if (r) { s.col = r.col; s.pal = r.pal; }
      }),
      // Glowsmith's own: the cue's colors (its color set's) carry over, and the instrument where it fits
      onMusic: fx => each(x => {
        const prev = x.state.gs?.fx !== "stack" ? x.state.gs : null;
        x.state = { gs: musicLook(fx, lookColors(x), prev) };
        delete x.source;
        lastLook = { state: structuredClone(x.state) };
      }),
      onLook: l => {
        if (l.source?.kind === "scene" && !(sameLane && onCtl)) { toast("A scene look goes on one controller's lane.", { kind: "error" }); return; }
        each(x => { x.state = structuredClone(l.state); delete x.cset; if (l.source) x.source = structuredClone(l.source); else delete x.source; });
        lastLook = { state: structuredClone(l.state) };
      },
      onSaveLook: async done => {
        const name = await promptDialog({ title: "Save this look", label: "Name", value: lookName(c), confirmLabel: "Save" });
        if (!name?.trim()) return;
        const cur = cueById(c.id) || c;
        saveLook(name.trim(), structuredClone(cur.state), cur.source ? structuredClone(cur.source) : null);
        toast(`Saved “${name.trim()}”: it's under Saved looks in every show`, { kind: "success" });
        done?.();
      },
      onClose: () => { fxDlg = null; },
    });
  });
  // color sets (the Forge's): a set fills the colors (or a palette made of them); WLED's palettes in the same dialog
  const openSets = group => gs ? openMusicSets(null) : colorSetDialog({
    PAL, paletteEngine, controllerIds: showCtls(), group, value: { cset: c.cset?.name, pal: seg.pal ?? 0 },
    title: multi ? `Colors for ${cs.length} cues` : `Colors for ${lookName(c)}`,
    onSet: set => {
      let own = 0;
      look((s, x) => {
        const r = FXM.applySet(s, set.colors, FXDATA[s.fx ?? 0], PAL);
        if (!r) { own++; return; }
        s.col = r.col; s.pal = r.pal; x.cset = { name: set.name, colors: set.colors.map(h => h.toLowerCase()) };
      });
      if (own) toast(`${own === cs.length ? "This effect has" : `${own} of the cues have effects with`} its own colors: pick another effect to use a color set.`, { kind: "error" });
    },
    onPalette: p => look((s, x) => { s.pal = p; delete x.cset; }),
  });
  // a music effect's colors from a set: the set's colors themselves (no palette); L: one layer, null: the look (every layer)
  const openMusicSets = L => colorSetDialog({
    PAL, paletteEngine, controllerIds: showCtls(), value: { cset: c.cset?.name },
    title: multi ? `Colors for ${cs.length} cues` : `Colors for ${L === null ? lookName(c) : `layer ${L + 1}`}`,
    onSet: set => {
      const col = set.colors.slice(0, 8).map(hexRgb);
      gsEach(x => {
        const g = x.state.gs, ls = g.fx === "stack" ? (L === null ? g.layers : [g.layers[L]].filter(Boolean)) : [g];
        for (const l of ls) l.col = col.map(v => v.slice());
        x.cset = { name: set.name, colors: set.colors.map(h => h.toLowerCase()) };
      });
    },
  });
  box.querySelector("[data-csets]")?.addEventListener("click", () => openSets(null));
  box.querySelector("[data-palbtn]")?.addEventListener("click", () => openSets("WLED palettes"));
  // every selected cue with a music look (a cue with WLED's gets a copy of this one first)
  const gsBase = gs && structuredClone(gs);
  const gsEach = (fn, merge = false, keep = false) => each(x => {
    if (!x.state.gs) { x.state = { gs: structuredClone(gsBase) }; delete x.source; }
    fn(x);
    delete x.source;
    lastLook = { state: structuredClone(x.state) };
  }, merge, keep);
  if (gs) bindMusicPanel(box, c, { gsEach, openMusicSets, showCtls, multi, count: cs.length });
  if (!fxDlg?.layer) fxDlg?.setLook({ seg: pickSeg, gs, scene, colors: lookColors(c) });
  box.querySelectorAll("[data-col]").forEach(inp => { inp.oninput = () => look((s, x) => { s.col = [0, 1, 2].map(i => s.col?.[i] || [0, 0, 0]); s.col[+inp.dataset.col] = hexRgb(inp.value); delete x.cset; }, "col" + inp.dataset.col, true); });
  box.querySelectorAll("[data-sl]").forEach(inp => { inp.oninput = () => look(s => { s[inp.dataset.sl] = +inp.value; }, "sl" + inp.dataset.sl, true); });
  box.querySelector("[data-beat]").onclick = e => { const b = e.target.closest("button"); if (!b) return; each(x => { x.beat = b.dataset.v || null; if (!x.beat) delete x.beatOn; }); };
  box.querySelector("[data-beat-on]")?.addEventListener("change", e => each(x => { if (e.target.value === "beat") delete x.beatOn; else x.beatOn = e.target.value; }));
  box.querySelectorAll("[data-react-to]").forEach(g => g.onclick = e => {
    const b = e.target.closest("button"); if (!b) return;
    const to = b.dataset.v;
    each(x => { if (!to) delete x.react; else x.react = { ...(x.react || {}), to, bri: x.react?.bri ?? 60, sx: x.react?.sx ?? 0, ix: x.react?.ix ?? 0 }; });
  });
  box.querySelector("[data-react-hue]")?.addEventListener("change", e => each(x => {
    if (e.target.checked) x.react = { to: x.react?.to || "vocals", bri: x.react?.bri ?? 0, sx: x.react?.sx ?? 0, ix: x.react?.ix ?? 0, hue: 85 };
    else if (x.react) { delete x.react.hue; if (!(x.react.bri || x.react.sx || x.react.ix)) delete x.react; }
  }));
  box.querySelectorAll("[data-react]").forEach(inp => {
    inp.oninput = () => { inp.nextElementSibling.textContent = `${inp.value}%`; each(x => { if (x.react) x.react[inp.dataset.react] = +inp.value; }, "react" + inp.dataset.react, true); };
    inp.onchange = () => { if (!cs.some(x => cueById(x.id)?.react)) renderInspector(); };
  });
  if (!multi) bindKeyPanel(box, c);
}

// ---------- keyframes: values that change over the cue
function keyBase(c, p) {
  const into = clamp(playhead - c.at, 0, c.dur), seg = c.state.seg?.[0] || {};
  const k = keyValue(c.keys?.[p], into);
  if (k !== undefined) return k;
  return p === "bri" ? c.bri ?? 255 : p === "col" ? (seg.col?.[0] || [255, 255, 255]).slice(0, 3) : seg[p] ?? 128;
}
function keyPanel(c) {
  const ks = c.keys?.[keyParam] || [];
  const names = c.state.gs ? Object.fromEntries(Object.entries(KEY_NAMES).filter(([k]) => GS_KEYS.includes(k))) : KEY_NAMES;   // a music effect: its brightness
  const inside = playhead >= c.at && playhead <= c.at + c.dur;
  return `<div class="field tle-keyp"><span class="field-label"><span id="tk-l">Changes over the cue</span> ${infoTip("Put the playhead where it should change, then add a key: the value moves smoothly from key to key", { label: "Keys" })}</span>
    <div class="segmented" role="group" aria-labelledby="tk-l" data-kp>${Object.entries(names).map(([k, n]) => `<button type="button" data-v="${k}" aria-pressed="${k === keyParam}">${n}${c.keys?.[k] ? " ◆" : ""}</button>`).join("")}</div>
    ${ks.length ? `<ul class="tle-keylist">${ks.map(([t, v], i) => `<li><span class="small mono dim">${(t / 1000).toFixed(2)} s</span>
        ${keyParam === "col" ? `<input type="color" value="${rgbHex(v)}" data-kv="${i}" aria-label="Color at ${(t / 1000).toFixed(2)} s">` : `<input class="input input-sm" type="number" min="0" max="255" value="${v}" data-kv="${i}" aria-label="${KEY_NAMES[keyParam]} at ${(t / 1000).toFixed(2)} s">`}
        <button type="button" class="icon-btn icon-btn-sm btn-ghost" data-kdel="${i}" aria-label="Remove the key at ${(t / 1000).toFixed(2)} s">${icon("x", { size: 12 })}</button></li>`).join("")}</ul>` : ""}
    <div class="row wrap"><button type="button" class="btn btn-sm" data-kadd ${inside ? "" : "disabled"}>${icon("plus")}<span>Key at the playhead</span></button>
      ${ks.length ? `<button type="button" class="btn btn-sm btn-ghost" data-kclear>Clear</button>` : ""}</div>
    <div class="field-hint" data-khint>${inside ? (ks.length ? "Drag the points: sideways for when, up and down for how much" : "") : "Move the playhead into the cue"}</div></div>`;
}
function renderKeyHint() {
  const c = cueById([...sel][0]); if (!c) return;
  const inside = playhead >= c.at && playhead <= c.at + c.dur;
  const b = $(".tle-insp [data-kadd]"); if (b) b.disabled = !inside;
  const hEl = $(".tle-insp [data-khint]"); if (hEl && !inside) hEl.textContent = "Move the playhead into the cue";
}
function bindKeyPanel(box, c) {
  const kp = box.querySelector("[data-kp]");
  if (!kp) return;
  const id = c.id;
  const keysEdit = (fn, merge) => edit(t => { const x = t.cues.find(y => y.id === id); if (!x) return; x.keys ||= {}; fn(x); }, { merge, keepInspector: !!merge });
  kp.onclick = e => { const b = e.target.closest("[data-v]"); if (!b) return; keyParam = b.dataset.v; renderCues(); renderInspector(); };
  box.querySelector("[data-kadd]").onclick = () => {
    const into = Math.round(clamp(playhead - c.at, 0, c.dur)), v = keyBase(c, keyParam);
    keysEdit(x => { const ks = (x.keys[keyParam] ||= []).filter(p => Math.abs(p[0] - into) > 20); ks.push([into, v]); x.keys[keyParam] = ks; });
  };
  box.querySelector("[data-kclear]")?.addEventListener("click", () => keysEdit(x => { delete x.keys[keyParam]; }));
  box.querySelectorAll("[data-kdel]").forEach(b => b.onclick = () => keysEdit(x => { x.keys[keyParam].splice(+b.dataset.kdel, 1); }));
  box.querySelectorAll("[data-kv]").forEach(inp => {
    const i = +inp.dataset.kv;
    inp.addEventListener(keyParam === "col" ? "input" : "change", () => keysEdit(x => { x.keys[keyParam][i][1] = keyParam === "col" ? hexRgb(inp.value) : clamp(Math.round(+inp.value || 0), 0, 255); }, keyParam === "col" ? "kc" + i : false));
  });
}

// ---------- a section
function renderSectionPanel(box) {
  const i = tl.sections.findIndex(s => s.id === selSection), s = tl.sections[i];
  const n = tl.cues.filter(c => c.at >= s.at - 50 && c.at < sectionEnd(i)).length;
  box.innerHTML = `
    <div class="card-head"><span class="px-label grow">Section ${infoTip("Copy a chorus, then paste it at the next chorus's start. Double-click a section to select its cues; drag its left edge to move it", { label: "Sections" })}</span>
      <button class="icon-btn icon-btn-sm btn-ghost" data-sdel aria-label="Remove this section marker" data-tip="Remove the marker (the cues stay)">${icon("trash")}</button></div>
    <div class="card-body stack gap-4 tle-form">
      <div class="field"><label class="field-label" for="tsn">Name</label><input id="tsn" class="input input-sm" maxlength="30" value="${esc(s.name)}" data-sname list="tle-sec-names"></div>
      <datalist id="tle-sec-names">${["Intro", "Verse", "Build", "Chorus", "Break", "Bridge", "Drop", "Outro"].map(x => `<option value="${x}">`).join("")}</datalist>
      <div class="form-grid">
        <div class="field"><label class="field-label" for="tsa">Starts (s)</label><input id="tsa" class="input input-sm" type="number" min="0" step="0.01" value="${(s.at / 1000).toFixed(2)}" data-sat ${i === 0 ? "" : ""}></div>
        <div class="field"><span class="field-label">Length</span><div class="small">${((sectionEnd(i) - s.at) / 1000).toFixed(1)} s${tl.bpm ? ` · ${Math.round((sectionEnd(i) - s.at) / (240000 / tl.bpm))} bars` : ""}</div></div>
      </div>
      <p class="small dim">${n === 1 ? "1 cue starts" : `${n} cues start`} in it.</p>
      <div class="stack gap-2">
        <button class="btn btn-sm" data-ssel ${n ? "" : "disabled"}>${icon("list")}<span>Select its cues</span></button>
        <button class="btn btn-sm" data-scopy ${n ? "" : "disabled"}>${icon("copy")}<span>Copy its cues</span></button>
        <button class="btn btn-sm" data-spaste ${clip?.cues.length ? "" : "disabled"}>${icon("download")}<span>Paste at its start</span></button>
        <button class="btn btn-sm" data-sbuild>${icon("sparkle")}<span>Produce this section</span></button>
      </div>
    </div>`;
  const q = sel => box.querySelector(sel);
  // the section may be gone meanwhile (another window): then nothing changes
  q("[data-sname]").onchange = e => { edit(t => { const x = t.sections.find(y => y.id === s.id); if (x) x.name = e.target.value.trim() || "Section"; }, { keepInspector: true }); };
  q("[data-sat]").onchange = e => {
    const j = tl.sections.findIndex(x => x.id === s.id);
    if (j < 0) return;
    const lo = j > 0 ? tl.sections[j - 1].at + 500 : 0, hi = sectionEnd(j) - 500;
    edit(t => { t.sections[j].at = Math.round(clamp(+e.target.value * 1000, lo, hi)); });
  };
  q("[data-sdel]").onclick = () => { edit(t => { t.sections = t.sections.filter(x => x.id !== s.id); }); selSection = null; renderSections(); renderInspector(); };
  q("[data-ssel]").onclick = () => selectSectionCues(s.id);
  q("[data-scopy]").onclick = () => {
    const cs = tl.cues.filter(c => c.at >= s.at - 50 && c.at < sectionEnd(i));
    clip = { cues: cs.map(c => ({ ...structuredClone(c), at: c.at - s.at })), lanes: [...new Set(cs.map(c => c.controllerId))] };
    toast(`${cs.length === 1 ? "1 cue" : cs.length + " cues"} copied from “${s.name}”`);
    renderInspector();
  };
  q("[data-spaste]").onclick = () => { const one = lastLane; lastLane = null; commitCopies(copies(clip.cues, s.at)); lastLane = one; };
  q("[data-sbuild]").onclick = () => autoBuildDialog(s.id);
}

// ---------- the show (nothing selected)
function renderShowPanel(box) {
  const lenS = Math.round(tl.durationMs / 100) / 10;
  box.innerHTML = `
    <div class="card-head"><span class="px-label grow">Show</span></div>
    <div class="card-body stack gap-4 tle-form">
      <div class="field"><label class="field-label" for="ts-name">Name</label><input id="ts-name" class="input input-sm" maxlength="80" data-show-name value="${esc(show.name)}" autocomplete="off"></div>
      <div class="field"><span class="field-label">Song</span>${songBlock()}</div>
      <div class="tle-start">
        <button class="btn btn-primary btn-block" data-auto2 ${show.audio ? "" : `aria-describedby="ts-nosong"`}>${icon("sparkle")}<span>Produce the show</span></button>
        ${show.audio ? "" : `<p class="small dim" id="ts-nosong">First the song, below.</p>`}
      </div>
      <div class="field"><label class="field-label" for="ts-len">Length (s)</label>
        <div class="row"><input id="ts-len" class="input input-sm" type="number" min="1" max="${TL_LIMITS.maxDurationMs / 1000}" step="0.1" data-len value="${lenS}">
        ${song?.duration && Math.abs(song.duration - tl.durationMs) > 100 ? `<button class="btn btn-sm btn-ghost" data-match>Match the song (${fmtT(song.duration, false)})</button>` : ""}</div></div>
      <div class="field"><span class="field-label">Beats ${infoTip("Cues snap to the beats; the beat looks follow them", { label: "Beats" })}</span>
        <div class="form-grid">
          <div class="field"><label class="field-label small" for="ts-bpm">BPM</label><input id="ts-bpm" class="input input-sm" type="number" min="30" max="300" step="0.01" data-bpm value="${tl.bpm ?? ""}" placeholder="None"></div>
          <div class="field"><label class="field-label small" for="ts-off">First beat (ms)</label><input id="ts-off" class="input input-sm" type="number" min="0" max="60000" step="1" data-off value="${Math.round(tl.beatOffsetMs || 0)}"></div>
        </div>
        <div class="row wrap"><button class="btn btn-sm" data-find ${show.audio ? "" : "disabled"}>${icon("wave")}<span>Find the beats</span></button>
          <button class="btn btn-sm btn-ghost" data-tap>Tap tempo</button></div></div>
      <div class="field"><span class="field-label">Sections</span>
        <div class="small">${tl.sections.length ? esc(tl.sections.map(s => s.name).join(" · ")) : `<span class="dim">None yet.</span>`}</div>
        <div class="row wrap"><button class="btn btn-sm" data-fsec ${show.audio ? "" : "disabled"}>${icon("wave")}<span>Find the sections</span></button>
          <button class="btn btn-sm btn-ghost" data-asec>Add at the playhead</button></div></div>
      <div class="field tle-inst-f" data-inst-panel>${instrumentsPanel()}</div>
      <div class="field"><span class="field-label"><span id="ts-props-l">Props from your layouts</span> ${infoTip("The runs and sections of your layouts: each is a lane under its controller. The show keeps its own copy", { label: "Props" })}</span>
        <div class="row tle-props-row" aria-labelledby="ts-props-l"><span class="small grow" data-props-n>${(tl.props || []).length}</span><button type="button" class="btn btn-sm btn-ghost" data-props-update data-tip="Take the runs and sections from your layouts again">${icon("refresh")}<span>Update</span></button></div></div>
      <div class="field tle-outs" data-outs></div>
      <details class="tle-keys small"><summary>Shortcuts</summary>
        <dl><dt>Space</dt><dd>Preview / pause</dd><dt>N</dt><dd>New cue at the playhead</dd><dt>Double-click</dt><dd>New cue there</dd><dt>Drag on a lane</dt><dd>Select cues in a box</dd>
        <dt>⌫</dt><dd>Delete</dd><dt>←/→ · ⇧←/→</dt><dd>Move a beat · a bar</dd><dt>↑/↓</dt><dd>Move to the lane above/below</dd><dt>R</dt><dd>Repeat…</dd><dt>M</dt><dd>Section marker at the playhead</dd>
        <dt>⌘D · ⌘C · ⌘V</dt><dd>Duplicate · copy · paste at the playhead (on the lane you clicked)</dd><dt>⌘Z · ⇧⌘Z</dt><dd>Undo · redo</dd><dt>Alt + drag</dt><dd>Place freely (no snapping)</dd><dt>⌘ + wheel</dt><dd>Zoom</dd><dt>Shift-click</dt><dd>Select several</dd></dl></details>
      <button class="btn btn-sm btn-danger" data-show-del>${icon("trash")}<span>Delete this show</span></button>
    </div>`;
  bindShowSettings(box);
  bindInstruments(box);
  box.querySelector("[data-auto2]").onclick = () => autoBuildDialog();
  box.querySelector("[data-props-update]").onclick = e => withBusy(e.currentTarget, takeProps().catch(err => toast(err.message, { kind: "error" })));
  box.querySelector("[data-len]").onchange = e => { const v = Math.round(+e.target.value * 1000); if (v >= 1000) { edit(t => { t.durationMs = v; }); fit(); } };
  box.querySelector("[data-match]")?.addEventListener("click", () => { edit(t => { t.durationMs = Math.ceil(song.duration); }); fit(); });
  box.querySelector("[data-bpm]").onchange = e => { const v = +e.target.value; edit(t => { t.bpm = v >= 30 && v <= 300 ? v : null; }); };
  box.querySelector("[data-off]").onchange = e => { edit(t => { t.beatOffsetMs = clamp(Math.round(+e.target.value || 0), 0, 60000); }); };
  box.querySelector("[data-find]").onclick = e => findBeats(e.currentTarget);
  box.querySelector("[data-fsec]").onclick = e => findSongSections(e.currentTarget);
  box.querySelector("[data-asec]").onclick = () => addSection(playhead);
  let taps = [];
  box.querySelector("[data-tap]").onclick = () => {
    const now = performance.now();
    taps = taps.filter(t => now - t < 3000); taps.push(now);
    if (taps.length >= 4) {
      const iv = (taps.at(-1) - taps[0]) / (taps.length - 1);
      const bpm = Math.round(60000 / iv * 10) / 10;
      if (bpm >= 30 && bpm <= 300) edit(t => { t.bpm = bpm; }, { merge: "tap" });
    }
  };
}

// a song this browser couldn't decode (most often Apple Lossless: only Safari plays it)
const songUnreadable = () => !!(show.audio && song?.error);
const unreadableText = () => `This browser can't read the song${/m4a|mp4/i.test(show.audio?.name || "") ? " (probably Apple Lossless, which only Safari plays)" : ""}.${show.audio?.credit?.source === "plex" ? " Get it again from your Plex: Glowsmith now asks Plex for an MP3." : " Upload an MP3 or AAC copy (Apple Music: File → Convert → Create AAC Version)."}`;

// ---------- the show's own settings in the Show panel: name, song, controllers, delete
function songBlock() {
  const au = show.audio, cr = au?.credit;
  return `${au ? `<div class="tle-song"><span class="tle-song-art">${icon("music", { size: 16 })}</span><div class="grow">
      <div class="small" data-song-name><b>${esc(cr ? cr.title : au.name || "Song")}</b></div>
      <div class="small dim">${cr ? `${cr.creator ? `by ${esc(cr.creator)} · ` : ""}${cr.licenseUrl ? `<a href="${esc(cr.licenseUrl)}" target="_blank" rel="noopener">${esc(cr.licenseName)}</a>` : esc(cr.licenseName)}` : "Your file"}${song?.duration ? ` · ${fmtT(song.duration, false)}` : ""}</div></div></div>`
    : `<p class="small dim">No song yet.</p>`}
    ${songUnreadable() ? `<p class="small warn tle-unreadable">${icon("warning", { size: 12 })} ${esc(unreadableText())}</p>${au.credit?.source === "plex" ? `<button type="button" class="btn btn-sm btn-primary" data-refetch>${icon("refresh")}<span>Get it again from Plex as MP3</span></button>` : ""}` : ""}
    <div class="row wrap tle-song-btns">
      <button type="button" class="btn btn-sm ${au ? "" : "btn-primary"}" data-find-song>${icon("search")}<span>Find a song</span></button>
      <label class="btn btn-sm show-upload">${icon("upload")}<span>${au ? "Upload another" : "Upload a song"}</span><input type="file" accept="audio/*,.mp3,.m4a,.ogg,.wav,.flac" data-song-file hidden></label>
      ${au ? `<button type="button" class="btn btn-sm btn-ghost" data-song-rm aria-label="Remove the song">${icon("trash")}</button>` : ""}</div>`;
}
// a change from the server to the show's other parts (not the timeline): keep editing; the timeline's base moves on
function adopt(s) {
  const outsChanged = JSON.stringify(s.outputs) !== JSON.stringify(show.outputs), songChanged = s.audio?.uploadedAt !== show.audio?.uploadedAt;
  show = { ...s, timeline: show.timeline };
  if (JSON.stringify(s.timeline) === baseTl) base = s.updatedAt;
  document.title = `${s.name} · Timeline · Glowsmith`;
  const t = $(".tle-title b"); if (t) t.textContent = s.name;
  if (outsChanged) { outsDraft = null; renderLanes(); layout(); }
  if (songChanged) loadSong();
  if (!sel.size && !selSection) renderInspector();
}
function bindShowSettings(box) {
  const q = s => box.querySelector(s);
  q("[data-show-name]").onchange = e => {
    const name = e.target.value.trim();
    if (!name || name === show.name) { e.target.value = show.name; return; }
    api.shows.update(show.id, { name }).then(adopt).catch(err => toast(err.message, { kind: "error" }));
  };
  q("[data-find-song]").onclick = () => findSong(show.id, { onAdded: adopt });
  q("[data-refetch]")?.addEventListener("click", ev => withBusy(ev.currentTarget, api.shows.audioFromCatalog(show.id, show.audio.credit.trackId)
    .then(r => { adopt(r); toast("Got it again from your Plex, as an MP3", { kind: "success" }); }).catch(e => toast(e.message, { kind: "error" }))));
  q("[data-song-file]").onchange = async ev => {
    const input = ev.currentTarget, file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const label = input.closest("label");
    label.setAttribute("aria-busy", "true");
    try { adopt(await api.shows.uploadAudio(show.id, file)); toast("Song uploaded", { kind: "success" }); }
    catch (e) { toast(e.message, { kind: "error" }); }
    finally { label.removeAttribute("aria-busy"); }
  };
  q("[data-song-rm]")?.addEventListener("click", async ev => {
    if (!await confirmDialog({ title: "Remove the song?", message: "The cues stay. The beats and sections stay too, until you find them again for another song.", confirmLabel: "Remove" })) return;
    withBusy(ev.currentTarget, api.shows.removeAudio(show.id).then(adopt).catch(e => toast(e.message, { kind: "error" })));
  });
  // controllers & LEDs: each is a lane; saved with its own button (a show's controllers aren't part of the undo history)
  const outsBox = q("[data-outs]");
  const renderOuts = () => {
    outputsEditor(outsBox, { show, outs: outsDraft || show.outputs, setOuts: o => { outsDraft = o; renderOuts(); }, controllers, ledsOf: id => status[id]?.info?.leds?.count ?? null });
    if (outsDraft && JSON.stringify(outsDraft) !== JSON.stringify(show.outputs)) {
      outsBox.insertAdjacentHTML("beforeend", `<div class="row tle-outs-save"><span class="grow small dim">Not saved yet</span><button type="button" class="btn btn-sm btn-ghost" data-outs-cancel>Cancel</button><button type="button" class="btn btn-sm btn-primary" data-outs-save>${icon("save")}<span>Save controllers</span></button></div>`);
      outsBox.querySelector("[data-outs-cancel]").onclick = () => { outsDraft = null; renderOuts(); };
      outsBox.querySelector("[data-outs-save]").onclick = ev => withBusy(ev.currentTarget, api.shows.update(show.id, { outputs: outsDraft })
        .then(r => { outsDraft = null; adopt(r); toast("Controllers saved", { kind: "success" }); }).catch(e => toast(e.message, { kind: "error" })));
    }
  };
  renderOuts();
  q("[data-show-del]").onclick = async () => {
    if (!await confirmDialog({ title: `Delete "${show.name}"?`, message: "Its timeline and song are deleted from the server too.", confirmLabel: "Delete", danger: true })) return;
    try { dirty = false; await api.shows.remove(show.id); location.href = "shows.html"; }
    catch (e) { toast(e.message, { kind: "error" }); }
  };
}

// ---------- the instruments: split the song (www/js/stems.js), or bring tracks split elsewhere
function instrumentsPanel() {
  const names = stemsPresent(), w = stemsWhere();
  if (sepJob) {
    const j = sepJob, pct = j.total ? Math.round(100 * j.done / j.total) : 0, text = sepText();
    return `<span class="field-label">Instruments</span>
      <div class="tle-sep" role="status"><div class="progress"><i style="width:${pct}%"></i></div><span class="small">${esc(text)}</span></div>
      <button type="button" class="btn btn-sm btn-ghost" data-sep-cancel>Cancel</button>`;
  }
  const where = w.mode === "here" ? "Runs on this computer's graphics chip: about a minute a song."
    : `Your Glowsmith server does it: a few minutes a song (it needs about 3.5 GB of memory). ${w.why === "safari" ? "Safari can't give a page the ~2 GB it takes here." : w.why === "insecure" ? "Browsers use the graphics chip only on secure pages (https, or http://localhost)." : w.why === "no-gpu" ? "This browser can't use this computer's graphics chip." : "This browser has no WebGPU."}`;
  const tip = `${where} The first time, the server downloads the model (about 300 MB). Or separate the song in another app (Ultimate Vocal Remover, Moises, Logic…) and pick its tracks: vocals, drums, bass, guitar, piano, other.`;
  return `<span class="field-label">Instruments ${infoTip(tip, { label: "Separating" })}</span>
    ${names.length ? `<div class="row wrap tle-inst-chips">${names.map(n => `<span class="chip"><i class="mini-dot" style="background:${STEM_COLORS[n]}"></i>${esc(STEM_LABELS[n])}</span>`).join("")}</div>`
      : `<p class="small dim">Split the song so the lights can play each instrument.</p>`}
    ${songUnreadable() ? `<p class="small warn">${esc(unreadableText())}</p>` : ""}
    <div class="row wrap"><button type="button" class="btn btn-sm ${names.length ? "" : "btn-primary"}" data-sep ${show.audio && !songUnreadable() ? "" : "disabled"}>${icon("layers")}<span>${names.length ? "Separate again" : "Separate the instruments"}</span></button>
      <label class="btn btn-sm btn-ghost show-upload"${show.audio && !songUnreadable() ? "" : ` aria-disabled="true"`}>${icon("upload")}<span>Use tracks I separated</span><input type="file" accept="audio/*" multiple data-sep-files hidden ${show.audio && !songUnreadable() ? "" : "disabled"}></label></div>
    <div class="field-hint" data-sep-where>${w.mode === "here" ? "On this computer: about a minute" : "On your Glowsmith server: a few minutes"}</div>`;
}
function sepText() {
  const j = sepJob; if (!j) return "";
  const fmtMB = n => `${Math.round(n / 1048576)} MB`;
  const left = j.etaMs ? ` · about ${j.etaMs > 90000 ? `${Math.round(j.etaMs / 60000)} min` : `${Math.max(1, Math.round(j.etaMs / 1000))} s`} left` : "";
  return j.phase === "server" ? `Your Glowsmith server is downloading the separation model (first time only): ${fmtMB(j.done)} of ${fmtMB(j.total)}`
    : j.phase === "model" ? `Loading the model into this browser: ${fmtMB(j.done)} of ${fmtMB(j.total)}`
    : j.phase === "upload" ? "Sending the song to your Glowsmith server…"
    : j.phase === "queue" ? `Your Glowsmith server is separating ${j.ahead > 1 ? `${j.ahead} other songs` : "another song"} first…`
    : j.phase === "loading" ? "Your Glowsmith server is loading the model…"
    : j.phase === "separate" ? `Separating the instruments ${j.where === "server" ? "on your Glowsmith server" : "on the graphics chip"}: ${j.done} of ${j.total}${left}`
    : j.phase === "listen" ? "Listening to each instrument…" : "Starting…";
}
function renderInstPanel() { const el = $(".tle-insp [data-inst-panel]"); if (el) { el.innerHTML = instrumentsPanel(); bindInstruments($(".tle-insp")); } }
function bindInstruments(box) {
  box.querySelector("[data-sep]")?.addEventListener("click", () => runSeparation());
  box.querySelector("[data-sep-cancel]")?.addEventListener("click", () => sepJob?.ctrl.abort());
  box.querySelector("[data-sep-files]")?.addEventListener("change", async ev => {
    const files = [...ev.currentTarget.files]; ev.currentTarget.value = "";
    if (!files.length) return;
    // the tracks are measured against the song itself
    if (!song?.full) { toast(!show.audio ? "Add the show's song first." : songUnreadable() ? unreadableText() : "The song is still loading: try again in a moment.", { kind: "error", timeout: 9000 }); return; }
    try {
      const sep = await decodeStemFiles(files), mySong = song;
      const a = await analyzeStems(sep.tracks, sep.rate, { mix: song.full, mixRate: song.rate, bpm: tl.bpm, offsetMs: tl.beatOffsetMs || 0 });
      if (gone || song !== mySong) return;   // another song meanwhile: they were measured against the old one
      applyStems(a, "upload", sep.tracks.drums ? { rate: sep.rate, x: sep.tracks.drums } : null);
    }
    catch (e) { if (e?.name !== "AbortError") toast(e.message, { kind: "error", timeout: 9000 }); }
  });
}
// onUpdate(text): progress, for the Produce dialog. One runs at a time: asked again while one runs, it waits for that one.
// → true when it worked
async function runSeparation(onUpdate = null) {
  if (sepJob) { if (onUpdate) { sepJob.watchers.add(onUpdate); onUpdate(sepText()); } return sepJob.promise; }
  if (!show.audio) return false;
  if (songUnreadable()) { toast(unreadableText(), { kind: "error", timeout: 10000 }); return false; }
  if (!song?.full) { toast("The song is still loading.", { kind: "error" }); return false; }
  const ctrl = new AbortController();
  const job = sepJob = { ctrl, phase: "start", done: 0, total: 0, where: stemsWhere().mode, watchers: new Set(onUpdate ? [onUpdate] : []) };
  const update = () => { renderInstPanel(); for (const w of job.watchers) w(sepText()); };
  update();
  return (job.promise = (async () => { try {
    const bytes = await (await fetch(songUrl(), { signal: ctrl.signal })).arrayBuffer();
    const sep = await separateStems(bytes, { mix: song.full, mixRate: song.rate, bpm: tl.bpm, offsetMs: tl.beatOffsetMs || 0, signal: ctrl.signal, onProgress: p => { Object.assign(job, p); update(); } });
    if (gone) return false;
    applyStems(sep.analysis, "htdemucs_6s", sep.drums);
    return stemsPresent().length > 0;
  } catch (e) {
    if (e.name !== "AbortError" && !gone) toast(`Couldn't separate the instruments: ${e.message}`, { kind: "error", timeout: 10000 });
    return false;
  } finally { if (sepJob === job) sepJob = null; renderInstPanel(); } })());
}
// what the lights follow (stems-analysis.js analyze()); kept with the show (the audio itself isn't).
// drums: { rate, x } the drum track, when it was separated here: kept this visit, to find its hits again if the beat grid changes
function applyStems(a, model, drums = null) {
  if (!a.present.length) { toast("None of the tracks has anything in it.", { kind: "error" }); return; }
  song.stems = drums && a.present.includes("drums") ? { rate: drums.rate, tracks: { drums: drums.x } } : null;
  edit(t => {
    t.stems = { ...a.stems, model, song: show.audio?.uploadedAt || "" };
    t.notes = a.notes && Object.keys(a.notes).length ? a.notes : {};   // {}: looked for, none (Produce won't separate again for them)
    const old = t.hits || {};
    const kept = { kick: old.kick || [], snare: old.snare || [], hat: old.hat || [], accent: old.accent || [] };
    t.hits = { ...kept, ...a.hits, song: old.song || "", ...(a.hits.kick ? { source: "stems" } : {}) };
  }, { undoable: false });
  stemByteCache.clear();
  drawWave(); renderInspector();
  toast(`Instruments: ${a.present.map(n => STEM_LABELS[n]).join(", ")}`, { kind: "success" });
}

// ------------------------------------------------------------------ saving
const saveSoon = debounce(() => saveNow(), 700);
// → when it's done; a save in flight is waited for, then what changed since is saved too
async function saveNow() {
  while (saving && savePromise) await savePromise;
  if (!dirty || gone) return;
  saving = true; renderSaveState();
  let doneSaving; savePromise = new Promise(r => { doneSaving = r; });
  const sent = JSON.stringify(tl);
  try {
    const r = await api.shows.saveTimeline(show.id, tl, base);
    show = r; base = r.updatedAt; baseTl = JSON.stringify(r.timeline);
    if (JSON.stringify(tl) === sent) dirty = false;
    saveError = null;
  } catch (e) {
    saveError = e.status === 409 && e.data?.updatedAt ? "changed elsewhere" : e.message;
    if (e.status === 409 && e.data?.updatedAt) toast("This timeline was changed in another window.", { kind: "error", timeout: 0, action: { label: "Load theirs", onClick: () => reloadShow() } });
  } finally {
    saving = false; savePromise = null; doneSaving(); renderSaveState();
    if (dirty && !saveError && !gone) saveSoon();
  }
}
function renderSaveState() {
  const el = $("[data-save-state]");
  if (!el) return;
  el.textContent = saveError ? `Not saved: ${saveError}` : saving ? "Saving…" : dirty ? "Edited" : mode === "lights" ? "Saved · changes go to the lights" : "Saved";
  el.classList.toggle("warn", !!saveError);
}
async function reloadShow() {
  try { const s = await api.shows.get(show.id); setShow(s); dirty = false; saveError = null; clearHistory(); sel.clear(); selSection = null; renderLanes(); renderSections(); layout(); renderInspector(); renderSaveState(); }
  catch (e) { toast(e.message, { kind: "error" }); }
}
// another copy of the timeline was taken (theirs): the undo steps were made on ours, and would bring it back over theirs
function clearHistory() { undoStack = []; redoStack = []; mergeKey = null; histSeq++; renderUndo(); }
addEventListener("beforeunload", e => { if (dirty) { saveNow(); e.preventDefault(); e.returnValue = ""; } });

// ------------------------------------------------------------------ keys
function nudge(dt, dLane) {
  const cs = [...sel].map(cueById).filter(Boolean);
  if (!cs.length) return false;
  const rows = laneOrder({ shown: true }), sp = span(cs);
  if (dLane && !cs.every(c => { const j = rows.indexOf(c.controllerId) + dLane; return j >= 0 && j < rows.length && laneOk(c, rows[j]); })) return true;
  const d = clamp(dt, -sp.start, tl.durationMs - sp.end);
  edit(t => { for (const c of cs) { const x = t.cues.find(y => y.id === c.id); x.at += d; if (dLane) x.controllerId = rows[rows.indexOf(x.controllerId) + dLane]; } }, { merge: "nudge" });
  return true;
}
addEventListener("keydown", e => {
  if (!tl || gone || e.target.closest?.("input, select, textarea, [contenteditable], dialog")) return;
  const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  if (e.key === " ") {
    if (e.target.closest?.("button, a, [role=button], summary")) return;   // Space presses the focused button
    e.preventDefault(); mode === "preview" ? stopPreview() : startPreview();
  }
  else if ((e.key === "Backspace" || e.key === "Delete") && sel.size) { e.preventDefault(); removeSelected(); }
  else if (mod && k === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  else if (mod && k === "y") { e.preventDefault(); redo(); }
  else if (mod && k === "d") { e.preventDefault(); duplicateSelected(); }
  else if (mod && k === "c") { copySelected(); }
  else if (mod && k === "v") { e.preventDefault(); paste(); }
  else if (mod && k === "a") { e.preventDefault(); select(tl.cues.map(c => c.id)); }
  else if (!mod && k === "n") { e.preventDefault(); addCue(); }
  else if (!mod && k === "r" && sel.size) { e.preventDefault(); repeatDialog(); }
  else if (!mod && k === "m") { e.preventDefault(); addSection(playhead); }
  else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    const step = (e.shiftKey ? 4 : 1) * beatLen() * (e.key === "ArrowLeft" ? -1 : 1);
    e.preventDefault();
    if (!nudge(step, 0)) setPlayhead(snapT(playhead + step), { follow: true });
  }
  else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && sel.size) { e.preventDefault(); nudge(0, e.key === "ArrowUp" ? -1 : 1); }
  else if (e.key === "Escape" && (sel.size || selSection)) { selSection = null; select([]); }
  else if (e.key === "Home") { setPlayhead(0, { follow: true }); }
  else if (e.key === "Enter" && e.target.closest?.(".tle-cue")) { select([e.target.closest(".tle-cue").dataset.cue]); }
  else if (e.key === "Enter" && e.target.closest?.(".tle-sec")) { selectSectionCues(e.target.closest(".tle-sec").dataset.sec); }
});

// ------------------------------------------------------------------ live updates
subscribe("player", setPlayer);
subscribe("shows", async ev => {
  if (!show || gone || ev?.id !== show.id) return;
  if (ev.deleted) { fail("This show was deleted.", true); return; }
  // our own save: the event names the version we have (once the save in flight is back): nothing to fetch
  if (saving && savePromise && ev.updatedAt) await savePromise;
  if (ev.updatedAt && ev.updatedAt === base) return;
  try {
    const s = await api.shows.get(show.id);
    if (gone || s.updatedAt === base) return;
    if (JSON.stringify(s.timeline) === baseTl) { adopt(s); return; }   // its song, controllers or name changed, not the timeline
    const tlChanged = JSON.stringify(s.timeline) !== JSON.stringify(tl);
    const outsChanged = JSON.stringify(s.outputs) !== JSON.stringify(show.outputs);
    const songChanged = s.audio?.uploadedAt !== show.audio?.uploadedAt;
    if (dirty || saving) { if (outsChanged || songChanged) { show = { ...show, outputs: s.outputs, audio: s.audio, name: s.name }; if (outsChanged) { renderLanes(); layout(); } if (songChanged) loadSong(); } return; }
    const groupsChanged = JSON.stringify([s.timeline.groups || [], s.timeline.props || []]) !== JSON.stringify([tl.groups || [], tl.props || []]);
    setShow(s);
    // their timeline now: undoing ours would bring it back over theirs (and save that)
    if (tlChanged) {
      const had = undoStack.length || redoStack.length;
      clearHistory();
      if (had) toast("This timeline was changed in another window: you have theirs now (your undo history was cleared).", { timeout: 8000 });
    }
    if (outsChanged || groupsChanged) renderLanes(); else if (tlChanged) { for (const l of lanes.values()) l.renderer?.setTimeline(tl); cueMapFor = null; renderCues(); }
    renderSections();
    if (songChanged) loadSong();
    layout(); renderInspector();
    if (mode === "idle") drawStage(true);
  } catch {}
});
subscribe("controllers", ev => { if (ev?.controllers) { controllers = ev.controllers; if (show && !gone) { renderLanes(); layout(); } } });
subscribe("hello", () => { if (show) api.player.status().then(setPlayer).catch(() => {}); });

// for e2e tests
window.__timeline = { get tl() { return tl; }, get sel() { return [...sel]; }, get playhead() { return playhead; }, get mode() { return mode; }, get dirty() { return dirty || saving; },
  get z() { return z; }, get undoDepth() { return undoStack.length; }, get looping() { return looping; }, lanes, follower, get song() { return song; }, findBeats: () => findBeats(), get house() { return house; }, get stage() { return stageMode; },
  get analyzing() { return !!hitsRun; }, get worker() { return workerState(); } };

load();
