// Shows: music light shows, laid out like a music player. The shows are a
// playlist (drag to reorder; Play all plays them in order), a player bar sits
// at the bottom, and each show's song, sequence and controllers live in its
// settings sheet. A show is made here on a timeline (timeline.html) or is an
// xLights sequence (.fseq). The server streams the frames over DDP
// (lib/player.js); the song plays from the server's sound output or in a
// browser, kept in step with the server's clock. Free songs come from the
// music catalog (lib/music.js: Openverse).
import { mountShell, setPageActions, popover } from "./shell.js";
import { api } from "./api.js";
import { subscribe } from "./sse.js";
import { icon, esc, h, toast, withBusy, confirmDialog, openDialog } from "./ui.js";
import { SongFollower } from "./show-sync.js";
import { outputsEditor, findSong } from "./show-settings.js";

const main = mountShell({ page: "shows", title: "Shows", subtitle: "Music light shows: made here on a timeline or in xLights, streamed to your controllers in sync with the song." });
const newBtn = h("button", { class: "btn btn-primary", type: "button" }); newBtn.innerHTML = `${icon("plus")}<span>New show</span>`;
const soundBtn = h("button", { class: "btn", type: "button", "data-sound-settings": "" }); soundBtn.innerHTML = `${icon("speaker")}<span>Sound &amp; power</span>`;
const importBtn = h("button", { class: "btn", type: "button", "data-import": "" }); importBtn.innerHTML = `${icon("upload")}<span>Import from xLights</span>`;
setPageActions([soundBtn, importBtn, newBtn]);

main.classList.add("pl-page");
main.insertAdjacentHTML("beforeend", `
  <section class="pl" aria-labelledby="pl-t">
    <div class="pl-head">
      <div class="grow"><h2 class="pl-title" id="pl-t">Playlist</h2><div class="small dim" data-sum></div></div>
      <button class="btn" type="button" data-repeat aria-pressed="false" data-tip="Start over after the last show">${icon("refresh")}<span>Repeat</span></button>
      <button class="btn btn-primary" type="button" data-play-all disabled>${icon("play")}<span>Play all</span></button>
    </div>
    <ol class="pl-list" id="list" aria-busy="true" aria-labelledby="pl-t"></ol>
  </section>
  <details class="card show-howto">
    <summary class="card-head"><span class="px-label">How to make a show</span></summary>
    <div class="card-body small">
      <p><b>Made here:</b> <b>New show</b> opens the timeline editor. Add its song there (upload yours, or <b>Find a song</b>: hand-picked free Christmas recordings, Wikimedia Commons, the Internet Archive, or your own Plex server), then <b>Auto-build</b> a first draft, or lay WLED effects and your saved scenes on each controller's lane yourself. The preview is rendered by WLED's own effect code, the same frames the lights get.</p>
      <p><b>From xLights:</b></p>
      <ol>
        <li>In <a href="https://xlights.org" target="_blank" rel="noopener">xLights</a>, add each WLED controller on the <b>Controllers</b> tab as an Ethernet controller with protocol <b>DDP</b>. Note each one's <b>start channel</b> (3 channels per LED).</li>
        <li>Sequence your song, then save. xLights writes a <code>.fseq</code> file next to the <code>.xsq</code> in your show folder.</li>
        <li>Here: <b>Import from xLights</b> and pick the <code>.fseq</code>. In the show's settings that open, add the song and give each controller the same start channel as in xLights. <b>Test outputs</b> runs one rainbow across them in channel order, so you can check the order.</li>
        <li><b>Play</b>.</li>
      </ol>
      <p><b>Sound outside:</b> plug an FM transmitter or speakers into this server's sound output and pick <b>Sound &amp; power → From this server</b>, or into a computer with <b>Play the song here</b> on. Visitors can also listen on their phones at <a href="listen.html">listen.html</a>. <b>Schedules</b> can play a list of shows every evening.</p>
      <p><b>Music:</b> most home light shows play songs the owner bought, and a free show at home is generally fine. If you take donations or charge admission, you need public performance licenses (ASCAP, BMI, SESAC, GMR). <b>Find a song</b> also has recordings that are free to play anywhere: Kevin MacLeod's arrangements, US military bands, and more on Wikimedia Commons and the Internet Archive; their credit is shown on the listen page.</p>
      <p class="dim">WLED controllers take DDP on UDP port 4048 by default. While a show plays they show its frames instead of their own effect, and they go back to it when the show stops.</p>
    </div>
  </details>
  <section class="pl-bar" id="now" aria-live="polite" aria-label="Now playing"></section>`);
const $ = s => main.querySelector(s);

let shows = [], controllers = [], status = {}, player = { state: "idle" }, playerAt = 0, loaded = false, settings = null, devices = [];
let sheet = null;             // the open settings sheet: { id, render, dialog }

const ctlName = id => controllers.find(c => c.id === id)?.name || "Removed controller";
const ledsOf = id => status[id]?.info?.leds?.count ?? null;
const mmss = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const mb = n => n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
const REPEAT_KEY = "glowsmith:showRepeat";
const repeat = () => { try { return localStorage.getItem(REPEAT_KEY) === "1"; } catch { return false; } };

async function load() {
  try {
    const [s, c, st, p, se] = await Promise.all([api.shows.list(), api.controllers.list(), api.status().catch(() => ({})), api.player.status().catch(() => null), api.settings.get().catch(() => null)]);
    shows = s.shows; controllers = c.controllers.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); status = st || {};
    if (se) settings = se;
    if (p) setPlayer(p);
    loaded = true;
    renderList(); renderNow();
  } catch (e) {
    $("#list").setAttribute("aria-busy", "false");
    $("#list").innerHTML = `<li class="empty"><div class="empty-art">${icon("wifi-off", { size: 64 })}</div><div class="empty-title">Couldn't load shows</div>
      <p class="empty-text">${esc(e.message)}</p><div class="empty-actions"><button class="btn" data-retry>${icon("refresh")}<span>Try again</span></button></div></li>`;
    $("#list [data-retry]").onclick = ev => withBusy(ev.currentTarget, load());
  }
}

// ------------------------------------------------------------------ what a show needs before it plays
const lengthOf = s => s.kind === "timeline" ? s.timeline?.durationMs || 0 : s.sequence?.durationMs || 0;
function missing(s) {
  if (s.kind === "timeline" ? !s.timeline?.cues.length : !s.sequence) return s.kind === "timeline" ? "No cues yet" : "No sequence yet";
  if (!s.outputs.length) return "No controllers";
  return null;
}
const playable = s => !missing(s);
const isPlaying = (s, mode = "show") => player.state !== "idle" && player.showId === s.id && player.mode === mode;
const listBusy = () => !!player.list && (player.state !== "idle" || player.list.next);

// ------------------------------------------------------------------ the playlist
function renderList() {
  const list = $("#list");
  list.setAttribute("aria-busy", "false");
  renderHead();
  if (!shows.length) {
    list.innerHTML = `<li class="empty"><div class="empty-art">${icon("music", { size: 64 })}</div><div class="empty-title">No shows yet</div>
      <p class="empty-text">Make a show here on a timeline, or bring a sequence from xLights. Glowsmith streams it to your controllers and keeps it in time with the music.</p>
      <div class="empty-actions"><button class="btn" data-imp>${icon("upload")}<span>Import from xLights</span></button><button class="btn btn-primary" data-new>${icon("plus")}<span>New show</span></button></div></li>`;
    list.querySelector("[data-new]").onclick = newShow;
    list.querySelector("[data-imp]").onclick = importXlights;
    return;
  }
  list.replaceChildren(...shows.map((s, i) => showRow(s, i)));
}

function renderHead() {
  const ready = shows.filter(playable);
  const total = ready.reduce((t, s) => t + lengthOf(s), 0);
  $("[data-sum]").textContent = !shows.length ? "" : `${shows.length === 1 ? "1 show" : shows.length + " shows"}${ready.length ? ` · ${mmss(total)}` : ""}${ready.length < shows.length ? ` · ${shows.length - ready.length} not ready` : ""}`;
  const all = $("[data-play-all]"), busy = listBusy();
  all.disabled = !busy && !ready.length;
  all.innerHTML = busy ? `${icon("stop")}<span>Stop all</span>` : `${icon("play")}<span>Play all</span>`;
  $("[data-repeat]").setAttribute("aria-pressed", String(repeat()));
}

function songLine(s) {
  const au = s.audio, cr = au?.credit;
  if (!au) return `<span class="pl-nosong">No song</span>`;
  if (cr) return `${icon("music", { size: 12 })}<span class="truncate">${esc(cr.title)}${cr.creator ? ` <span class="dim">by ${esc(cr.creator)}</span>` : ""}</span>`;
  return `${icon("music", { size: 12 })}<span class="truncate">${esc(au.name || "Song")}</span>`;
}

function showRow(s, i) {
  const tl = s.kind === "timeline";
  const on = isPlaying(s), testing = isPlaying(s, "test"), why = missing(s);
  const li = h("li", { class: `pl-row${on || testing ? " is-on" : ""}`, "data-id": s.id, draggable: "true" });
  li.innerHTML = `
    <span class="pl-grip" aria-hidden="true" data-tip="Drag to reorder">${icon("drag")}</span>
    <span class="pl-num" aria-hidden="true">${on ? `<span class="show-eq${player.state === "playing" ? " is-on" : ""}"><i></i><i></i><i></i></span>` : i + 1}</span>
    <button class="icon-btn pl-play${on ? " is-on" : ""}" type="button" data-play ${why && !on ? "disabled" : ""} aria-label="${on ? "Stop" : "Play"} ${esc(s.name)}" data-tip="${why && !on ? esc(why) : on ? "Stop" : "Play"}">${icon(on ? "stop" : "play")}</button>
    <button class="pl-main" type="button" data-settings aria-label="Settings for ${esc(s.name)}">
      <b class="pl-name show-name truncate">${esc(s.name)}</b>
      <span class="pl-sub small dim">${songLine(s)}${why ? `<span class="pl-why">${icon("warning", { size: 12 })}${esc(why)}</span>` : ""}</span>
    </button>
    <span class="chip pl-kind">${tl ? `${icon("wave", { size: 12 })}Timeline` : `${icon("upload", { size: 12 })}xLights`}</span>
    <span class="pl-len small mono dim">${lengthOf(s) ? mmss(lengthOf(s)) : "–:––"}</span>
    ${tl ? `<a class="btn btn-sm btn-ghost pl-edit" href="timeline.html?s=${encodeURIComponent(s.id)}" data-edit aria-label="Edit the timeline of ${esc(s.name)}">${icon("edit")}<span>Edit</span></a>` : `<span class="pl-edit"></span>`}
    <button class="icon-btn btn-ghost pl-more" type="button" data-more aria-haspopup="menu" aria-expanded="false" aria-label="More for ${esc(s.name)}">${icon("more")}</button>`;
  li.querySelector("[data-play]").onclick = ev => withBusy(ev.currentTarget, on ? stop() : play(s));
  li.querySelector("[data-settings]").onclick = () => openSettings(s.id);
  li.querySelector("[data-more]").onclick = ev => rowMenu(ev.currentTarget, s, testing);
  return li;
}

function rowMenu(btn, s, testing) {
  const i = shows.findIndex(x => x.id === s.id);
  const m = popover(btn, `
    <button class="menu-item" type="button" role="menuitem" data-a="settings">${icon("settings")}<span>Settings</span></button>
    ${s.kind === "timeline" ? `<a class="menu-item" role="menuitem" href="timeline.html?s=${encodeURIComponent(s.id)}">${icon("wave")}<span>Edit timeline</span></a>`
      : `<button class="menu-item" type="button" role="menuitem" data-a="test" ${s.outputs.length ? "" : "disabled"}>${icon(testing ? "stop" : "sparkle")}<span>${testing ? "Stop test" : "Test outputs"}</span></button>`}
    <button class="menu-item" type="button" role="menuitem" data-a="loop" ${playable(s) ? "" : "disabled"}>${icon("refresh")}<span>Play on repeat</span></button>
    <div class="menu-sep"></div>
    <button class="menu-item" type="button" role="menuitem" data-a="up" ${i > 0 ? "" : "disabled"}>${icon("chevron-up")}<span>Move up</span></button>
    <button class="menu-item" type="button" role="menuitem" data-a="down" ${i < shows.length - 1 ? "" : "disabled"}>${icon("chevron-down")}<span>Move down</span></button>
    <div class="menu-sep"></div>
    <button class="menu-item pl-danger" type="button" role="menuitem" data-a="delete">${icon("trash")}<span>Delete</span></button>`);
  m.menu.addEventListener("click", e => {
    const b = e.target.closest("[data-a]"); if (!b || b.disabled) return;
    m.close(true);
    const a = b.dataset.a;
    if (a === "settings") openSettings(s.id);
    else if (a === "test") (testing ? stop() : test(s));
    else if (a === "loop") play(s, { loop: true });
    else if (a === "up" || a === "down") move(s.id, a === "up" ? i - 1 : i + 1);
    else if (a === "delete") remove(s);
  });
}

// ---------- reorder: drag a row, or Move up / Move down
async function move(id, to) {
  const from = shows.findIndex(x => x.id === id);
  if (from < 0 || to < 0 || to >= shows.length || to === from) return;
  const before = shows.slice();
  const [s] = shows.splice(from, 1); shows.splice(to, 0, s);
  renderList();
  main.querySelector(`.pl-row[data-id="${CSS.escape(id)}"] [data-more]`)?.focus();
  try { shows = (await api.shows.reorder(shows.map(x => x.id))).shows; renderList(); }
  catch (e) { shows = before; renderList(); toast(e.message, { kind: "error" }); }
}
{
  const list = $("#list");
  let dragId = null;
  list.addEventListener("dragstart", e => {
    const row = e.target.closest?.(".pl-row"); if (!row) return;
    dragId = row.dataset.id; row.classList.add("is-drag");
    e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragId);
  });
  // where it would go: before row i (0..n, n = after the last)
  const slot = e => {
    const rows = [...list.querySelectorAll(".pl-row")];
    const i = rows.findIndex(r => { const b = r.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
    return i < 0 ? rows.length : i;
  };
  const clear = () => list.querySelectorAll(".is-drag, .is-drop, .is-drop-end").forEach(r => r.classList.remove("is-drag", "is-drop", "is-drop-end"));
  list.addEventListener("dragover", e => {
    if (!dragId) return;
    e.preventDefault(); e.dataTransfer.dropEffect = "move";
    const at = slot(e), rows = [...list.querySelectorAll(".pl-row")];
    rows.forEach((r, i) => { r.classList.toggle("is-drop", i === at); r.classList.toggle("is-drop-end", at === rows.length && i === rows.length - 1); });
  });
  list.addEventListener("drop", e => {
    if (!dragId) return;
    e.preventDefault();
    const from = shows.findIndex(x => x.id === dragId), at = slot(e), id = dragId;
    dragId = null; clear();
    move(id, at > from ? at - 1 : at);
  });
  list.addEventListener("dragend", () => { dragId = null; clear(); });
}

$("[data-repeat]").onclick = () => { try { localStorage.setItem(REPEAT_KEY, repeat() ? "0" : "1"); } catch {} renderHead(); };
$("[data-play-all]").onclick = ev => {
  if (listBusy()) return withBusy(ev.currentTarget, stop());
  const ids = shows.filter(playable).map(x => x.id).slice(0, 50);
  if (!ids.length) return;
  const first = shows.find(x => x.id === ids[0]);
  if (listening() && first?.audio) unlockAudio(first);
  withBusy(ev.currentTarget, api.player.list({ shows: ids, loop: repeat() }).then(setPlayer).catch(e => toast(e.message, { kind: "error" })));
};

// ------------------------------------------------------------------ show settings (the sheet)
function openSettings(id) {
  const s0 = shows.find(x => x.id === id); if (!s0) return;
  sheet?.dialog.close();
  const d = h("dialog", { class: "dialog sheet pl-sheet", "aria-labelledby": "st-t" });
  document.body.append(d);
  const st = { id, dialog: d, name: s0.name, outs: null };   // outs: controllers being edited (not saved yet)
  const show = () => shows.find(x => x.id === id);
  const dirty = () => { const s = show(); return !!s && (st.name.trim() !== s.name || (st.outs && JSON.stringify(st.outs) !== JSON.stringify(s.outputs))); };
  st.render = () => {
    const s = show();
    if (!s) { d.close(); return; }
    const tl = s.kind === "timeline" ? s.timeline : null, seq = s.sequence, au = s.audio, cr = au?.credit;
    const mismatch = seq?.media && au?.name && !cr && seq.media.toLowerCase() !== au.name.toLowerCase();
    const nCues = tl?.cues.length || 0;
    const focus = document.activeElement && d.contains(document.activeElement) ? document.activeElement.getAttribute("data-f") : null;
    const scroll = d.querySelector(".dialog-body")?.scrollTop || 0;
    d.innerHTML = `
      <div class="dialog-head"><h2 id="st-t" class="truncate">${esc(s.name)}</h2><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
      <div class="dialog-body stack gap-5">
        <div class="field"><label class="field-label" for="st-name">Name</label><input id="st-name" class="input" maxlength="80" data-f="name" value="${esc(st.name)}" autocomplete="off"></div>

        <section class="pl-sec" aria-labelledby="st-song">
          <h3 class="px-label" id="st-song">Song</h3>
          ${au ? `<div class="pl-song">
              <span class="pl-song-art">${icon("music", { size: 20 })}</span>
              <div class="grow"><div class="show-file-name" data-song-name>${esc(cr ? cr.title : au.name || "Song")}</div>
                <div class="small dim">${cr ? `${cr.creator ? `by ${esc(cr.creator)} · ` : ""}${cr.licenseUrl ? `<a href="${esc(cr.licenseUrl)}" target="_blank" rel="noopener">${esc(cr.licenseName)}</a>` : esc(cr.licenseName)}${cr.landing ? ` · <a href="${esc(cr.landing)}" target="_blank" rel="noopener">${esc(cr.source || "source")}</a>` : ""} · ` : ""}${mb(au.size)}</div></div>
            </div>
            ${cr ? `<p class="small dim pl-credit">Credit, shown on the listen page: ${esc(cr.attribution || `“${cr.title}” by ${cr.creator || "unknown"}, ${cr.licenseName}`)}</p>` : ""}`
          : `<p class="small dim">${seq?.media ? `The sequence was made for <b>${esc(seq.media)}</b>.` : "MP3, M4A, OGG, WAV or FLAC."} ${tl ? "The timeline is laid out on it." : "Needed to play the song with the show."}</p>`}
          ${mismatch ? `<p class="small warn">The sequence was made for ${esc(seq.media)}.</p>` : ""}
          <div class="row wrap">
            <button class="btn btn-sm" type="button" data-find>${icon("search")}<span>Find a song</span></button>
            <label class="btn btn-sm show-upload">${icon("upload")}<span>${au ? "Upload another" : "Upload a song"}</span><input type="file" accept="audio/*,.mp3,.m4a,.ogg,.wav,.flac" data-audio hidden></label>
            ${au ? `<button class="btn btn-sm btn-ghost" type="button" data-noaudio>${icon("trash")}<span>Remove</span></button>` : ""}
          </div>
        </section>

        ${tl ? `<section class="pl-sec" aria-labelledby="st-tl">
          <h3 class="px-label" id="st-tl">Timeline</h3>
          <p class="small">${nCues ? `${nCues === 1 ? "1 cue" : nCues + " cues"} on ${new Set(tl.cues.map(c => c.controllerId)).size} of ${s.outputs.length} controllers · ${mmss(tl.durationMs)}${tl.bpm ? ` · ${Math.round(tl.bpm)} BPM` : ""}` : "No cues yet."} <span class="dim">WLED effects and your scenes, laid on the song's beats.</span></p>
          <div class="row wrap"><a class="btn btn-sm btn-primary" href="timeline.html?s=${encodeURIComponent(s.id)}" data-edit>${icon("wave")}<span>${nCues ? "Edit timeline" : "Start the timeline"}</span></a></div>
        </section>` : `<section class="pl-sec" aria-labelledby="st-seq">
          <h3 class="px-label" id="st-seq">Sequence</h3>
          ${seq ? `<div class="show-file-name">${esc(seq.name || "sequence.fseq")}</div>
            <div class="small dim">${mmss(seq.durationMs)} · ${seq.frames.toLocaleString()} frames · ${seq.channels.toLocaleString()} channels (${Math.floor(seq.channels / 3).toLocaleString()} LEDs) · ${mb(seq.size)}${seq.compression !== "none" ? " · " + seq.compression : ""} · FSEQ ${esc(seq.version)}</div>
            ${seq.truncated ? `<div class="small warn">The file is cut off: it plays the frames that are there.</div>` : ""}`
          : `<p class="small dim">No sequence yet: the <code>.fseq</code> file xLights saves next to your sequence.</p>`}
          <div class="row wrap">
            <label class="btn btn-sm show-upload">${icon("upload")}<span>${seq ? "Replace" : "Upload .fseq"}</span><input type="file" accept=".fseq" data-seq hidden></label>
            <button class="btn btn-sm" type="button" data-test ${s.outputs.length ? "" : "disabled"}>${icon(isPlaying(s, "test") ? "stop" : "sparkle")}<span>${isPlaying(s, "test") ? "Stop test" : "Test outputs"}</span></button>
          </div>
        </section>`}

        <section class="pl-sec show-outputs" aria-labelledby="st-out"></section>
      </div>
      <div class="dialog-foot">
        <button class="btn btn-danger" type="button" data-del>${icon("trash")}<span>Delete show</span></button>
        <span class="spacer"></span>
        <button class="btn btn-subtle" type="button" data-close>${dirty() ? "Cancel" : "Close"}</button>
        <button class="btn btn-primary" type="button" data-save ${dirty() ? "" : "disabled"}>${icon("save")}<span>Save</span></button>
      </div>`;
    const q = sel => d.querySelector(sel);
    d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
    const name = q("#st-name");
    name.oninput = () => { st.name = name.value; foot(); };
    name.onkeydown = e => { if (e.key === "Enter" && dirty()) { e.preventDefault(); q("[data-save]").click(); } };
    q("[data-find]").onclick = () => findSong(s.id, { onAdded: changed });
    q("[data-audio]").onchange = ev => upload(ev, s, "audio");
    q("[data-seq]")?.addEventListener("change", ev => upload(ev, s, "sequence"));
    const test1 = q("[data-test]");
    if (test1) test1.onclick = ev => withBusy(ev.currentTarget, isPlaying(s, "test") ? stop() : test(s));
    const na = q("[data-noaudio]");
    if (na) na.onclick = ev => withBusy(ev.currentTarget, api.shows.removeAudio(s.id).then(changed).catch(e => toast(e.message, { kind: "error" })));
    q("[data-del]").onclick = () => remove(s);
    q("[data-save]").onclick = ev => {
      const body = {};
      if (st.name.trim() !== s.name) { if (!st.name.trim()) { toast("Give the show a name.", { kind: "error" }); name.focus(); return; } body.name = st.name.trim(); }
      if (st.outs && JSON.stringify(st.outs) !== JSON.stringify(s.outputs)) body.outputs = st.outs;
      // edits made while it saves stay (the reply can come after the live update)
      const sentName = st.name, sentOuts = st.outs;
      withBusy(ev.currentTarget, api.shows.update(s.id, body).then(r => {
        if (st.outs === sentOuts) st.outs = null;
        if (st.name === sentName) st.name = r.name;
        changed(r); toast("Saved", { kind: "success" });
      }).catch(e => toast(e.message, { kind: "error" })));
    };
    outputsEditor(q(".show-outputs"), { show: s, outs: st.outs || s.outputs, setOuts: o => { st.outs = o; st.render(); }, controllers, ledsOf });
    q(".dialog-body").scrollTop = scroll;
    if (focus) d.querySelector(`[data-f="${focus}"]`)?.focus();
  };
  const foot = () => {
    const sv = d.querySelector("[data-save]"); if (sv) sv.disabled = !dirty();
    const cl = d.querySelector(".dialog-foot [data-close]"); if (cl) cl.textContent = dirty() ? "Cancel" : "Close";
  };
  d.addEventListener("cancel", e => { if (dirty() && !confirm("Close without saving your changes?")) e.preventDefault(); });
  d.addEventListener("close", () => { d.remove(); if (sheet === st) sheet = null; });
  sheet = st;
  st.render();
  openDialog(d);
  return st;
}

// ------------------------------------------------------------------ actions
function changed(show) {
  if (show?.id) { const i = shows.findIndex(x => x.id === show.id); if (i >= 0) shows[i] = show; else shows.push(show); }
  renderList();
  if (sheet && (!show?.id || show.id === sheet.id)) sheet.render();
}

// a new show is a timeline: made, then opened in the editor (its song and settings are there)
const freeName = base => { const names = new Set(shows.map(x => x.name)); if (!names.has(base)) return base; let n = 2; while (names.has(`${base} ${n}`)) n++; return `${base} ${n}`; };
async function newShow(ev) {
  const btn = ev?.currentTarget;
  btn?.setAttribute("aria-busy", "true");
  try {
    const sh = await api.shows.create({ name: freeName("New show"), kind: "timeline" });
    location.href = `timeline.html?s=${encodeURIComponent(sh.id)}`;
  } catch (e) { toast(e.message, { kind: "error" }); btn?.removeAttribute("aria-busy"); }
}
newBtn.onclick = newShow;

// an xLights sequence: pick its .fseq, a show is made from it, then its settings open (the song, the start channels)
function importXlights() {
  const inp = h("input", { type: "file", accept: ".fseq", hidden: "" });
  document.body.append(inp);
  inp.onchange = async () => {
    const file = inp.files?.[0];
    inp.remove();
    if (!file) return;
    importBtn.setAttribute("aria-busy", "true");
    let sh = null;
    try {
      sh = await api.shows.create({ name: freeName(file.name.replace(/\.fseq$/i, "").slice(0, 80) || "xLights show"), kind: "sequence" });
      const r = await api.shows.uploadSequence(sh.id, file);
      changed(r);
      toast(`Imported “${r.name}”: ${mmss(r.sequence.durationMs)}. Now its song and start channels.`, { kind: "success" });
      openSettings(r.id);
    } catch (e) {
      if (sh) { await api.shows.remove(sh.id).catch(() => {}); shows = shows.filter(x => x.id !== sh.id); renderList(); }
      toast(`Couldn't import ${file.name}: ${e.message}`, { kind: "error" });
    } finally { importBtn.removeAttribute("aria-busy"); }
  };
  inp.addEventListener("cancel", () => inp.remove());
  inp.click();
}
importBtn.onclick = importXlights;

async function remove(s) {
  if (!await confirmDialog({ title: `Delete "${s.name}"?`, message: "Its sequence and song are deleted from the server too.", confirmLabel: "Delete", danger: true })) return;
  try {
    await api.shows.remove(s.id); shows = shows.filter(x => x.id !== s.id);
    if (sheet?.id === s.id) sheet.dialog.close();
    renderList();
  } catch (e) { toast(e.message, { kind: "error" }); }
}

async function upload(ev, s, kind) {
  const input = ev.currentTarget, file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const label = input.closest("label");
  label.setAttribute("aria-busy", "true");
  try {
    const r = kind === "sequence" ? await api.shows.uploadSequence(s.id, file) : await api.shows.uploadAudio(s.id, file);
    changed(r);
    toast(kind === "sequence" ? `Sequence loaded: ${mmss(r.sequence.durationMs)}` : "Song uploaded", { kind: "success" });
  } catch (e) { toast(e.message, { kind: "error" }); }
  finally { label.removeAttribute("aria-busy"); }
}

async function play(s, opts = {}) {
  if (listening() && s.audio) unlockAudio(s);
  try { setPlayer(await api.shows.play(s.id, opts)); }
  catch (e) { toast(e.message, { kind: "error" }); }
}
async function test(s) {
  try { setPlayer(await api.shows.test(s.id, 10)); toast("A rainbow runs from the first channel to the last: check that it flows across your controllers in order.", { timeout: 8000 }); }
  catch (e) { toast(e.message, { kind: "error" }); }
}
async function stop() {
  try { setPlayer(await api.player.stop()); } catch (e) { toast(e.message, { kind: "error" }); }
}

// ------------------------------------------------------------------ the player bar
function setPlayer(p) {
  const was = player;
  player = p; playerAt = performance.now();
  if (was.state !== p.state || was.showId !== p.showId || was.mode !== p.mode || !!was.list !== !!p.list || was.list?.next?.showId !== p.list?.next?.showId) { renderList(); sheet?.render(); }
  renderNow();
  syncAudio();
}
const position = () => player.state === "playing" ? Math.min(player.durationMs, player.positionMs + (performance.now() - playerAt)) : (player.positionMs || 0);

function renderNow() {
  const el = $("#now");
  if (!loaded) { el.innerHTML = `<div class="pl-bar-in"><div class="sk-line" style="width:40%"></div></div>`; return; }
  const p = player;
  if (p.state === "idle") {
    const l = p.last;
    el.classList.remove("is-on");
    el.innerHTML = `<div class="pl-bar-in show-now-idle">
      <span class="pl-bar-art">${icon("music", { size: 20 })}</span>
      <span class="grow pl-bar-text">${p.list?.next
        ? `Next: <b>${esc(p.list.next.name)}</b> <span class="dim">${esc(listText(p.list))}</span>`
        : l ? `Nothing playing. <span class="dim">Last: “${esc(l.name)}”${l.mode === "test" ? " (test)" : ""} ${esc(l.reason)}.</span>`
        : `Nothing playing.`}</span>
      ${p.list ? `<button class="btn btn-sm" type="button" data-stop>${icon("stop")}<span>Stop</span></button>` : ""}
      <span class="row wrap pl-bar-listen">${listenControls()}</span></div>`;
    el.querySelector("[data-stop]")?.addEventListener("click", ev => withBusy(ev.currentTarget, stop()));
    bindListen(el);
    return;
  }
  const errs = (p.outputs || []).filter(o => o.error);
  const cr = p.mode === "show" ? shows.find(x => x.id === p.showId)?.audio?.credit : null;
  el.classList.add("is-on");
  el.innerHTML = `
    <div class="pl-bar-in show-now-body">
      <span class="pl-bar-art"><span class="show-eq${p.state === "playing" ? " is-on" : ""}" aria-hidden="true"><i></i><i></i><i></i></span></span>
      <div class="pl-bar-text">
        <div class="row pl-bar-title"><b class="truncate">${esc(p.name)}</b>${p.mode === "test" ? ` <span class="chip">Test outputs</span>` : ""}${p.loop ? ` <span class="chip">Looping</span>` : ""}${p.list ? ` <span class="chip" data-list>${esc(listText(p.list))}</span>` : ""}</div>
        <div class="small dim truncate">${p.state === "starting" ? "Starting: switching on controllers…" : `On ${(p.outputs || []).filter(o => !o.error).map(o => esc(o.name)).join(", ")}`}${cr ? ` · ♪ ${esc(cr.title)}${cr.creator ? ` by ${esc(cr.creator)}` : ""}` : ""}${p.audio?.player ? ` · ${icon("speaker", { size: 12 })} song from the server` : ""}${p.list?.next ? ` · next: ${esc(p.list.next.name)}` : ""}</div>
      </div>
      <div class="show-progress pl-bar-progress"><div class="progress"><i></i></div><span class="small mono dim" data-pos></span></div>
      <button class="btn btn-sm" type="button" data-stop>${icon("stop")}<span>Stop</span></button>
      ${p.mode === "show" && shows.find(x => x.id === p.showId)?.audio ? `<span class="row wrap pl-bar-listen">${listenControls()}</span>` : ""}
      ${errs.length || p.audio?.error ? `<ul class="show-warn small pl-bar-warn">${errs.map(o => `<li>${icon("warning")}<span>${esc(o.name)}: ${esc(o.error)}</span></li>`).join("")}${p.audio?.error ? `<li>${icon("warning")}<span>Sound: ${esc(p.audio.error)}</span></li>` : ""}</ul>` : ""}
    </div>`;
  el.querySelector("[data-stop]").onclick = ev => withBusy(ev.currentTarget, stop());
  bindListen(el);
  tickNow();
}
function listText(l) {
  const until = l.untilAt ? new Date(l.untilAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
  return [`${l.index + 1} of ${l.count}`, l.loop ? "on repeat" : null, until ? `until ${until}` : null].filter(Boolean).join(" · ");
}
function tickNow() {
  const el = $("#now"), bar = el.querySelector(".progress > i"), pos = el.querySelector("[data-pos]");
  if (!bar || player.state === "idle") return;
  const at = position();
  bar.parentElement.style.setProperty("--p", `${player.durationMs ? (at / player.durationMs) * 100 : 0}%`);
  pos.textContent = `${mmss(at)} / ${mmss(player.durationMs)}`;
}
setInterval(() => { tickNow(); syncAudio(); }, 250);

// ------------------------------------------------------------------ the song in this browser
// The server is the clock; SongFollower (show-sync.js) keeps the song in step with it.
const LISTEN_KEY = "glowsmith:showListen", DELAY_KEY = "glowsmith:showAudioDelay";
const listening = () => { try { return localStorage.getItem(LISTEN_KEY) === "1"; } catch { return false; } };
const delayMs = () => { try { return +localStorage.getItem(DELAY_KEY) || 0; } catch { return 0; } };
const playingShow = () => player.state === "playing" && player.mode === "show" ? shows.find(x => x.id === player.showId) : null;
const song = new SongFollower({
  position: () => listening() && playingShow()?.audio ? position() : null,
  url: () => { const s = playingShow() || shows.find(x => x.id === player.showId); return s?.audio ? api.shows.audioUrl(s.id) : null; },
  delayMs,
  onBlocked: () => renderNow(),
});

function listenControls() {
  return `<label class="check small"><input type="checkbox" data-listen ${listening() ? "checked" : ""}> Play the song here</label>
    <label class="small row show-delay" ${listening() ? "" : "hidden"}>Song delay <input class="input input-sm" type="number" step="10" value="${delayMs()}" data-delay aria-label="Song delay in milliseconds"> ms</label>
    ${song.blocked && listening() ? `<button class="btn btn-sm" data-unblock>${icon("play")}<span>Start sound</span></button>` : ""}`;
}
function bindListen(el) {
  const cb = el.querySelector("[data-listen]");
  if (cb) cb.onchange = () => {
    try { localStorage.setItem(LISTEN_KEY, cb.checked ? "1" : "0"); } catch {}
    if (cb.checked) song.unlock();
    renderNow(); syncAudio();
  };
  const d = el.querySelector("[data-delay]");
  if (d) d.onchange = () => { try { localStorage.setItem(DELAY_KEY, String(Math.round(+d.value || 0))); } catch {} syncAudio(true); };
  const ub = el.querySelector("[data-unblock]");
  if (ub) ub.onclick = () => { song.unlock(); syncAudio(true); renderNow(); };
}
// browsers only start sound from a click: start (and pause) it now so later syncs can play it
function unlockAudio(s) { if (s?.audio) song.unlock(api.shows.audioUrl(s.id)); }
function syncAudio(force = false) { song.sync(force); }

// ------------------------------------------------------------------ sound & power (settings.shows)
async function soundSettings() {
  let info = null;
  const [se, dv] = await Promise.all([api.settings.get().catch(() => settings), api.devices?.list ? api.devices.list().catch(() => ({ devices: [] })) : { devices: [] }]);
  settings = se; devices = dv.devices || [];
  const cfg = { ...(settings?.shows || {}) };
  const d = h("dialog", { class: "dialog sheet", "aria-labelledby": "ss-t" });
  const listenUrl = new URL("listen.html", location.href).href;
  d.innerHTML = `
    <div class="dialog-head"><h2 id="ss-t">Sound &amp; power</h2><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body stack gap-5">
      <div class="field"><span class="field-label" id="ss-snd-l">The song plays</span>
        <div class="segmented" role="group" aria-labelledby="ss-snd-l" data-sound>
          <button type="button" data-v="browser">${icon("globe")}In a browser</button><button type="button" data-v="server">${icon("speaker")}From this server</button></div>
        <div class="field-hint" data-sound-hint></div>
      </div>
      <div class="stack gap-4" data-server-f>
        <div class="form-grid">
          <div class="field"><label class="field-label" for="ss-player">Player program</label>
            <select id="ss-player" class="select" data-player><option value="auto">Automatic</option><option value="ffplay">ffplay (every format)</option><option value="mpg123">mpg123 (MP3 only)</option></select>
            <div class="field-hint" data-found>Looking for players…</div></div>
          <div class="field"><label class="field-label" for="ss-dev">Sound device</label>
            <input id="ss-dev" class="input" data-device placeholder="Default" value="${esc(cfg.device || "")}" autocomplete="off" spellcheck="false">
            <div class="field-hint">An ALSA device like <code>hw:1,0</code> for a USB sound card; empty = the default.</div></div>
        </div>
        <div class="field"><span class="field-label">Check the sound</span>
          <div class="row wrap"><button type="button" class="btn btn-sm" data-test-sound>${icon("play")}<span>Play 5 s of a song</span></button></div></div>
      </div>
      <fieldset class="fieldset stack gap-4" data-timing><legend class="field-label">Timing</legend>
        <p class="small">Watch the lights and listen to the clicks. If a controller flashes after the click, raise its delay until they land together. <span data-timing-all></span></p>
        <div class="field" data-lat-f><label class="field-label" for="ss-lat">Sound delay</label>
          <div class="input-group" style="max-width:170px"><input id="ss-lat" type="number" class="input" min="-5000" max="5000" step="10" data-lat value="${cfg.latencyMs || 0}"><span class="input-addon">ms</span></div>
          <div class="field-hint">How long the sound takes to come out: the lights wait this long. Negative: the song waits.</div></div>
        <div class="field" data-songdelay-f><label class="field-label" for="ss-sdl">Song delay in this browser</label>
          <div class="input-group" style="max-width:170px"><input id="ss-sdl" type="number" class="input" min="-5000" max="5000" step="10" data-songdelay value="${delayMs()}"><span class="input-addon">ms</span></div>
          <div class="field-hint">The song (and the clicks) play this much later here. The same as <b>Song delay</b> next to <b>Play the song here</b>.</div></div>
        <div class="field"><span class="field-label" id="ss-dl-l">Controller delays</span>
          ${controllers.length ? `<ul class="list" aria-labelledby="ss-dl-l" data-delays>${controllers.map(c => delayRow(c, cfg.delays?.[c.id] || 0)).join("")}</ul>` : `<p class="small dim">No controllers yet.</p>`}
          <div class="field-hint">How late each controller shows what it's sent (Wi-Fi, long strings): its frames go out this much early. Saved as you change them, for every show.</div></div>
        <div class="row wrap">
          <button type="button" class="btn" data-sync-start>${icon("play")}<span>Start the sync check</span></button>
          <button type="button" class="btn" data-sync-stop hidden>${icon("stop")}<span>Stop</span></button>
          <span class="small dim" data-sync-state aria-live="polite"></span></div>
      </fieldset>
      <div class="field"><span class="field-label" id="ss-pw-l">Switch on with a show</span>
        ${devices.length ? `<div class="ctl-pick dev-pick" role="group" aria-labelledby="ss-pw-l">${devices.map(x => `<button type="button" class="chip" data-dev="${esc(x.id)}" aria-pressed="${(cfg.power || []).includes(x.id)}"><span class="swatch" style="background:${esc(x.color)}"></span><span>${esc(x.name)}</span></button>`).join("")}</div>
          <div class="row wrap" style="margin-top:8px"><span class="small">Off</span><div class="input-group" style="max-width:150px"><input type="number" class="input" min="0" max="3600" step="10" data-off value="${cfg.powerOffSec ?? 60}" aria-label="Seconds after the last show"><span class="input-addon">s</span></div><span class="small dim">after the last show ends</span></div>`
        : `<p class="small dim">An FM transmitter or an amp on a smart plug: add it under <a href="settings.html#devices">Settings → Home Assistant devices</a>, then pick it here.</p>`}
      </div>
      <div class="field"><label class="field-label" for="ss-st">FM station</label>
        <input id="ss-st" class="input" style="max-width:220px" data-station maxlength="40" placeholder="88.1 FM" value="${esc(cfg.station || "")}">
        <div class="field-hint">Shown on the listen page for visitors: <a href="${esc(listenUrl)}" target="_blank" rel="noopener">${esc(listenUrl)}</a>.
          For visitors outside your Wi-Fi, publish just the listen page (without opening a port): <a href="https://github.com/ofaolin/glowsmith#the-listen-page-from-outside" target="_blank" rel="noopener">how</a>.</div></div>
      <p class="field-error" data-err role="alert" hidden></p>
    </div>
    <div class="dialog-foot"><button class="btn btn-subtle" type="button" data-close>Cancel</button><button class="btn btn-primary" type="button" data-save>Save</button></div>`;
  document.body.append(d);
  const q = sel => d.querySelector(sel);
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => { d.remove(); syncTimingUi = null; });
  q("[data-player]").value = cfg.player || "auto";
  const err = q("[data-err]");
  const sync = () => {
    d.querySelectorAll("[data-sound] button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.v === (cfg.sound || "browser"))));
    q("[data-server-f]").hidden = cfg.sound !== "server";
    q("[data-sound-hint]").innerHTML = cfg.sound === "server"
      ? "From this computer's sound output (headphone jack, USB sound card) into an FM transmitter or speakers. In Docker the container needs the sound device (see the README)."
      : "Turn on <b>Play the song here</b> on the Shows page of the browser whose computer feeds the transmitter or speakers.";
    if (cfg.sound === "server" && info?.noSoundCard) q("[data-sound-hint]").innerHTML += `<p class="small warn" style="margin-top:6px">${icon("warning", { size: 12 })} ${esc(info.noSoundCard)}</p>`;
    syncTiming();
    if (info) {
      const f = info.players;
      q("[data-found]").innerHTML = info.custom ? "Using the command set in GLOWSMITH_AUDIO_CMD." : f.length ? `Found: ${esc(f.join(", "))}.` : `<span class="warn">No player found on the server: install ffmpeg or mpg123.</span>`;
    }
  };
  q("[data-sound]").onclick = e => { const b = e.target.closest("button"); if (!b) return; cfg.sound = b.dataset.v; sync(); };
  // ---- timing: the sound delay (from the server) or this browser's song delay, each controller's delay, the sync check
  const syncTiming = () => {
    const server = cfg.sound === "server";
    q("[data-lat-f]").hidden = !server;
    q("[data-songdelay-f]").hidden = server;
    q("[data-timing-all]").textContent = server
      ? "If they all flash before the click, raise the sound delay instead."
      : "If they all flash before the click, lower the song delay instead (it can go below 0).";
    const running = player.state !== "idle" && player.mode === "sync";
    const set = (el, t) => { if (el.textContent !== t) el.textContent = t; };   // unchanged text isn't announced again
    set(q("[data-sync-start]").querySelector("span"), running ? "Start again" : "Start the sync check");
    q("[data-sync-stop]").hidden = !running;
    set(q("[data-sync-state]"), running
      ? (player.state === "starting" ? "Starting…" : `Flashing ${player.sync?.bpm || ""} times a minute${player.audio?.player ? ", clicks from the server" : syncHere ? ", clicks here" : ""}.`)
      : "");
  };
  syncTimingUi = syncTiming;
  let saveDelays = null;
  const delays = { ...(cfg.delays || {}) };
  const setDelay = (id, v) => {
    v = Math.max(0, Math.min(500, Math.round((+v || 0) / 10) * 10));
    if (v) delays[id] = v; else delete delays[id];
    cfg.delays = { ...delays };
    const row = d.querySelector(`[data-delay-row="${CSS.escape(id)}"]`);
    if (row) { row.querySelector("[data-d-num]").value = v; row.querySelector("[data-d-range]").value = v; }
    // saved at once (a running sync check, or a show, picks it up on its next frame)
    clearTimeout(saveDelays);
    saveDelays = setTimeout(() => api.settings.put({ shows: { delays: cfg.delays } }).then(r => { settings = r; }).catch(e => toast(e.message, { kind: "error" })), 250);
  };
  q("[data-delays]")?.addEventListener("click", e => {
    const b = e.target.closest("[data-d-step]"); if (!b) return;
    const id = b.closest("[data-delay-row]").dataset.delayRow;
    setDelay(id, (delays[id] || 0) + +b.dataset.dStep);
  });
  q("[data-delays]")?.addEventListener("input", e => {
    const el = e.target.closest("[data-d-range]"); if (!el) return;
    setDelay(el.closest("[data-delay-row]").dataset.delayRow, el.value);
  });
  q("[data-delays]")?.addEventListener("change", e => {
    const el = e.target.closest("[data-d-num]"); if (!el) return;
    setDelay(el.closest("[data-delay-row]").dataset.delayRow, el.value);
  });
  q("[data-songdelay]").onchange = e => {
    try { localStorage.setItem(DELAY_KEY, String(Math.round(+e.target.value || 0))); } catch {}
    syncAudio(true); clicks.sync(true); renderNow();
  };
  q(".dev-pick")?.addEventListener("click", e => {
    const b = e.target.closest("[data-dev]"); if (!b) return;
    const id = b.dataset.dev, p = new Set(cfg.power || []);
    p.has(id) ? p.delete(id) : p.add(id);
    cfg.power = [...p];
    b.setAttribute("aria-pressed", String(p.has(id)));
  });
  const read = () => ({
    sound: cfg.sound || "browser", player: q("[data-player]").value, device: q("[data-device]").value.trim() || null,
    latencyMs: Math.round(+q("[data-lat]").value || 0), delays: cfg.delays || {}, power: (cfg.power || []).filter(id => devices.some(x => x.id === id)),
    powerOffSec: q("[data-off]") ? Math.max(0, Math.round(+q("[data-off]").value || 0)) : (cfg.powerOffSec ?? 60),
    station: q("[data-station]").value.trim() || null,
  });
  q("[data-test-sound]").onclick = ev => withBusy(ev.currentTarget, (async () => {
    try {
      await api.settings.put({ shows: read() });
      const r = await api.player.soundTest({});
      if (r.ok) toast(`Played 5 s of “${r.song || r.show}” with ${r.player}`, { kind: "success" });
      else toast(`Sound test: ${r.error}`, { kind: "error" });
    } catch (e) { toast(e.message, { kind: "error" }); }
  })());
  // the sync check: what's set here is saved first (the sound delay counts from the start, so a change starts it again)
  const startSync = () => {
    // browsers only start sound from a click: before anything is awaited
    const here = cfg.sound !== "server";
    if (here) clicks.unlock(clickUrl({ beatMs: 60000 / SYNC_BPM, leadMs: SYNC_LEAD_MS }, SYNC_SECONDS * 1000));
    return startSyncNow(here);
  };
  const startSyncNow = async here => {
    try {
      settings = await api.settings.put({ shows: read() });
      syncHere = here;
      setPlayer(await api.player.syncTest({ seconds: SYNC_SECONDS, bpm: SYNC_BPM }));
    } catch (e) { syncHere = false; toast(e.message, { kind: "error" }); }
  };
  q("[data-sync-start]").onclick = ev => withBusy(ev.currentTarget, startSync());
  q("[data-sync-stop]").onclick = ev => withBusy(ev.currentTarget, stop());
  q("[data-lat]").onchange = () => { if (player.state !== "idle" && player.mode === "sync") startSync(); };
  q("[data-save]").onclick = ev => withBusy(ev.currentTarget, api.settings.put({ shows: read() })
    .then(r => { settings = r; d.close(); toast("Saved", { kind: "success" }); })
    .catch(e => { err.textContent = e.message; err.hidden = false; }));
  sync();
  openDialog(d);
  api.player.sound().then(r => { info = r; if (d.isConnected) sync(); }).catch(() => { if (d.isConnected) q("[data-found]").textContent = ""; });
}
soundBtn.onclick = soundSettings;

// one controller's delay: a slider, −/+ 10 ms and the number
function delayRow(c, v) {
  const n = esc(c.name), leds = ledsOf(c.id);
  return `<li class="list-item" data-delay-row="${esc(c.id)}">
    <div class="list-item-main"><span class="list-item-title">${n}</span>${leds ? "" : `<span class="list-item-sub">No LED count yet: it won't flash</span>`}</div>
    <div class="list-item-end">
      <input type="range" class="slider" style="width:120px" min="0" max="500" step="10" value="${v}" data-d-range aria-label="${n}: delay">
      <button type="button" class="icon-btn icon-btn-sm" data-d-step="-10" aria-label="${n}: 10 ms less">${icon("minus")}</button>
      <div class="input-group" style="width:104px"><input type="number" class="input" min="0" max="500" step="10" value="${v}" data-d-num aria-label="${n}: delay in milliseconds"><span class="input-addon">ms</span></div>
      <button type="button" class="icon-btn icon-btn-sm" data-d-step="10" aria-label="${n}: 10 ms more">${icon("plus")}</button>
    </div></li>`;
}

// ------------------------------------------------------------------ the sync check's clicks in this browser
// When the song plays in a browser, the browser that started the check clicks on
// the beats: a click track made here, played by a SongFollower like a song, so
// it follows the server's clock (and this browser's song delay) the same way.
const SYNC_SECONDS = 60, SYNC_BPM = 100, SYNC_LEAD_MS = 1000;
let syncHere = false, syncTimingUi = null, clickCache = null;
function clickUrl(sy, durationMs) {
  const key = `${sy.beatMs}/${sy.leadMs}/${durationMs}`;
  if (clickCache?.key === key) return clickCache.url;
  if (clickCache) URL.revokeObjectURL(clickCache.url);
  const rate = 22050, n = Math.ceil(durationMs / 1000 * rate), pcm = new Int16Array(n);
  for (let t = sy.leadMs; t < durationMs; t += sy.beatMs) {   // a 2 kHz tick, gone in ~15 ms
    const i0 = Math.round(t / 1000 * rate);
    for (let j = 0; j < rate * 0.02 && i0 + j < n; j++) pcm[i0 + j] = Math.round(20000 * Math.exp(-j / (rate * 0.004)) * Math.sin(2 * Math.PI * 2000 * j / rate));
  }
  const head = new DataView(new ArrayBuffer(44)), str = (at, s) => [...s].forEach((ch, i) => head.setUint8(at + i, ch.charCodeAt(0)));
  str(0, "RIFF"); head.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); head.setUint32(16, 16, true);
  head.setUint16(20, 1, true); head.setUint16(22, 1, true); head.setUint32(24, rate, true); head.setUint32(28, rate * 2, true);
  head.setUint16(32, 2, true); head.setUint16(34, 16, true); str(36, "data"); head.setUint32(40, n * 2, true);
  clickCache = { key, url: URL.createObjectURL(new Blob([head, pcm], { type: "audio/wav" })) };
  return clickCache.url;
}
const syncing = () => player.state === "playing" && player.mode === "sync" && !!player.sync;
const clicks = new SongFollower({
  position: () => syncHere && syncing() ? position() : null,
  url: () => syncHere && syncing() ? clickUrl(player.sync, player.durationMs) : null,
  delayMs,
});
setInterval(() => {
  if (syncHere && player.state === "idle") syncHere = false;
  clicks.sync();
  syncTimingUi?.();
}, 250);

// ------------------------------------------------------------------ live updates
subscribe("player", setPlayer);
subscribe("shows", async ev => {
  if (ev?.deleted) { shows = shows.filter(x => x.id !== ev.id); if (sheet?.id === ev.id) sheet.dialog.close(); renderList(); return; }
  if (ev?.order) {   // reordered (here or in another tab)
    const by = new Map(shows.map(x => [x.id, x]));
    if (ev.order.length === shows.length && ev.order.every(id => by.has(id))) { shows = ev.order.map(id => by.get(id)); renderList(); }
    else load();
    return;
  }
  try { changed(await api.shows.get(ev.id)); } catch {}
});
subscribe("controllers", ev => { if (ev?.controllers) { controllers = ev.controllers.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); renderList(); sheet?.render(); } });
subscribe("status", st => {
  if (!st?.id) return;
  const before = status[st.id]?.info?.leds?.count;
  status[st.id] = st;
  if (before !== st.info?.leds?.count) { renderList(); sheet?.render(); }
});
subscribe("hello", () => { if (loaded) load(); });

// for e2e tests
window.__shows = { get audio() { return song.audio; }, song, get player() { return player; }, position, get shows() { return shows; } };

renderNow();
load();
