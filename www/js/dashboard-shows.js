// The dashboard's Shows card: what's playing (with Stop), and each show ready to play with a Play button, Play
// all (in the playlist's order, on repeat if the Shows page says so) and "Play the song here" (the song in this
// browser, in time with the lights: show-sync.js). The same player as the Shows page (/api/player).
//
//   showsCard(sectionEl, { soundFromServer: () => bool })
import { api } from "./api.js";
import { subscribe } from "./sse.js";
import { icon, esc, toast, withBusy } from "./ui.js";
import { SongFollower } from "./show-sync.js";

const REPEAT_KEY = "glowsmith:showRepeat", LISTEN_KEY = "glowsmith:showListen", DELAY_KEY = "glowsmith:showAudioDelay";   // shared with the Shows page
const SHOWN = 6;
const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch {} return null; };
const mmss = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
// the list's shows are summaries (api.shows.list: no timeline; durationMs, cueCount)
const lengthOf = s => s.durationMs || 0;
const missing = s => (s.kind === "timeline" ? !s.cueCount : !s.sequence) ? (s.kind === "timeline" ? "No cues yet" : "No sequence yet") : !s.outputs?.length ? "No controllers" : null;
const songUrl = s => s?.audio ? api.shows.audioUrl(s.id, s.audio.uploadedAt) : null;

export function showsCard(el, { soundFromServer = () => false } = {}) {
  let shows = null, player = { state: "idle" }, playerAt = 0;
  const listening = () => ls(LISTEN_KEY) === "1" && !soundFromServer();
  const position = () => player.state === "playing" ? Math.min(player.durationMs, player.positionMs + (performance.now() - playerAt)) : (player.positionMs || 0);
  const playingShow = () => player.state === "playing" && player.mode === "show" ? shows?.find(x => x.id === player.showId) : null;
  const song = new SongFollower({
    position: () => listening() && playingShow()?.audio ? position() : null,
    url: () => songUrl(playingShow()),
    delayMs: () => +ls(DELAY_KEY) || 0,
    onBlocked: () => render(),
  });
  const busy = () => player.state !== "idle";
  const listBusy = () => !!player.list && (busy() || player.list.next);

  function render() {
    if (!shows) return;
    el.hidden = !shows.length;
    if (!shows.length) return;
    const ready = shows.filter(s => !missing(s));
    const now = busy() ? `<div class="dsh-now" role="status">
        <div class="row dsh-now-head">${icon(player.mode === "test" ? "bolt" : "music", { size: 14 })}<b class="truncate grow">${esc(player.name || "Show")}</b><span class="small mono dim" data-time></span></div>
        <div class="progress progress-scaled dsh-progress"><i data-bar></i></div>
        <div class="row dsh-now-foot"><span class="small dim truncate grow">${player.state === "starting" ? "Starting…" : player.list ? `${player.list.index + 1} of ${player.list.count}${player.list.next ? ` · next: ${esc(player.list.next.name)}` : ""}` : player.loop ? "On repeat" : ""}</span>
          ${song.blocked && listening() ? `<button class="btn btn-xs" type="button" data-unblock>${icon("play")}<span>Start sound</span></button>` : ""}
          <button class="btn btn-xs" type="button" data-stop>${icon("stop")}<span>Stop</span></button></div></div>` : "";
    const rows = shows.slice(0, SHOWN).map(s => {
      const why = missing(s), on = busy() && player.showId === s.id;
      return `<li class="dsh-row${on ? " is-on" : ""}"><button class="icon-btn icon-btn-sm${on ? "" : " btn-ghost"}" type="button" data-play="${esc(s.id)}" ${why ? `disabled data-tip="${esc(why)}"` : ""} aria-label="${on ? "Stop" : "Play"} ${esc(s.name)}">${icon(on ? "stop" : "play")}</button>
        <span class="truncate grow">${esc(s.name)}</span><span class="small mono dim">${why ? esc(why) : mmss(lengthOf(s))}</span></li>`;
    }).join("");
    el.querySelector(".card-body").innerHTML = `${now}
      <ul class="dsh-list" aria-label="Shows">${rows}</ul>
      ${shows.length > SHOWN ? `<a class="small dim" href="shows.html">${shows.length - SHOWN} more…</a>` : ""}
      <div class="row wrap dsh-foot">
        <button class="btn btn-sm${listBusy() ? "" : " btn-primary"}" type="button" data-all ${!listBusy() && !ready.length ? "disabled" : ""}>${icon(listBusy() ? "stop" : "play")}<span>${listBusy() ? "Stop all" : "Play all"}</span></button>
        ${soundFromServer() ? `<span class="small dim">${icon("speaker", { size: 12 })} The song plays from the server</span>` : `<label class="check small"><input type="checkbox" data-listen ${listening() ? "checked" : ""}> Play the song here</label>`}
      </div>`;
    tick();
  }
  // the bar is a transform (no layout, no paint on the main thread: components.css .progress-scaled); the
  // text node is written only when the second changes
  let timeEl = null, barEl = null, timeText = "";
  function tick() {
    if (!busy()) return;
    if (!timeEl?.isConnected) { timeEl = el.querySelector("[data-time]"); barEl = el.querySelector("[data-bar]"); timeText = ""; }
    if (!timeEl) return;
    const p = position(), text = `${mmss(p)} / ${mmss(player.durationMs || 0)}`;
    if (text !== timeText) { timeText = text; timeEl.textContent = text; }
    barEl.style.transform = `scaleX(${player.durationMs ? Math.min(1, p / player.durationMs).toFixed(4) : 0})`;
  }
  const unlock = s => { if (listening() && s?.audio) song.unlock(songUrl(s)); };
  // replaced: a later play or stop overtook this request; its own state comes by SSE
  const setPlayer = p => { if (!p || p.replaced) return; const was = player; player = p; playerAt = performance.now(); if (was.state !== p.state || was.showId !== p.showId || was.list?.index !== p.list?.index || was.mode !== p.mode) render(); song.sync(); };
  el.addEventListener("click", ev => {
    const b = ev.target.closest("button"); if (!b) return;
    if (b.dataset.play) {
      const s = shows.find(x => x.id === b.dataset.play);
      if (busy() && player.showId === s.id) return withBusy(b, api.player.stop().then(setPlayer).catch(e => toast(e.message, { kind: "error" })));
      unlock(s);
      withBusy(b, api.shows.play(s.id).then(setPlayer).catch(e => toast(e.message, { kind: "error" })));
    } else if (b.matches("[data-stop]")) withBusy(b, api.player.stop().then(setPlayer).catch(e => toast(e.message, { kind: "error" })));
    else if (b.matches("[data-all]")) {
      if (listBusy()) return withBusy(b, api.player.stop().then(setPlayer).catch(e => toast(e.message, { kind: "error" })));
      const ids = shows.filter(s => !missing(s)).map(s => s.id).slice(0, 50);
      if (!ids.length) return;
      unlock(shows.find(s => s.id === ids[0]));
      withBusy(b, api.player.list({ shows: ids, loop: ls(REPEAT_KEY) === "1" }).then(setPlayer).catch(e => toast(e.message, { kind: "error" })));
    } else if (b.matches("[data-unblock]")) { song.unlock(); song.sync(true); render(); }
  });
  el.addEventListener("change", e => {
    if (!e.target.matches("[data-listen]")) return;
    ls(LISTEN_KEY, e.target.checked ? "1" : "0");
    if (e.target.checked) { const s = playingShow(); if (s) unlock(s); }
    song.sync(true); render();
  });
  let loading = null, loadedAt = 0;
  const load = () => loading ||= api.shows.list().then(r => { shows = r.shows; loadedAt = performance.now(); render(); }).catch(() => {}).finally(() => { loading = null; });
  // one show changed: only its row (a save in the timeline editor sends one of these every few seconds)
  subscribe("shows", async ev => {
    if (!shows || !ev) return;
    if (ev.order) {
      const by = new Map(shows.map(x => [x.id, x]));
      if (ev.order.length === shows.length && ev.order.every(id => by.has(id))) { shows = ev.order.map(id => by.get(id)); render(); }
      else load();
      return;
    }
    if (ev.deleted) { shows = shows.filter(x => x.id !== ev.id); render(); return; }
    if (!ev.id || (ev.updatedAt && shows.find(x => x.id === ev.id)?.updatedAt === ev.updatedAt)) return;
    try {
      const s = await api.shows.summary(ev.id);
      const i = shows.findIndex(x => x.id === s.id);
      if (i >= 0) { if (shows[i].updatedAt > s.updatedAt) return; shows = shows.map((x, j) => j === i ? s : x); } else shows = [...shows, s];
      render();
    } catch (e) { if (e.status === 404) { shows = shows.filter(x => x.id !== ev.id); render(); } }
  });
  subscribe("player", setPlayer);
  // (re)connected: what changed meanwhile. Not again right after the first load (the first "hello" comes with it)
  subscribe("hello", () => { if (!loading && performance.now() - loadedAt > 3000) load(); api.player.status().then(setPlayer).catch(() => {}); });
  load(); api.player.status().then(setPlayer).catch(() => {});
  setInterval(() => { song.sync(); tick(); }, 250);
  return { render };
}
