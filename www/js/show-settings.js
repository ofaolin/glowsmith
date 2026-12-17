// A show's settings shared by the Shows page (its settings sheet) and the
// timeline editor: the controllers & LEDs table, and "Find a song"
// (the music catalog, lib/music.js → Openverse).
import { api } from "./api.js";
import { icon, esc, h, toast, withBusy, confirmDialog, openDialog } from "./ui.js";

const mmss = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

// ---------- controllers (and for a sequence: their start channels), edited in the sheet
/**
 * A show's controllers (and for an xLights sequence, their start channels) as an editable table.
 * outs: the outputs being edited; setOuts(newOuts) is called on every change (the caller keeps the draft and re-renders).
 */
export function outputsEditor(box, { show: s, outs, setOuts, controllers, ledsOf }) {
  const ctlName = id => controllers.find(c => c.id === id)?.name || "Removed controller";
  const used = new Set(outs.map(o => o.controllerId));
  const free = controllers.filter(c => !used.has(c.id));
  const seqCh = s.sequence?.channels ?? null;
  const tl = s.kind === "timeline";
  const warn = outputWarnings(outs, seqCh, tl, controllers);
  box.innerHTML = `
    <div class="row show-out-head"><h3 class="px-label grow" id="st-out">Controllers &amp; LEDs</h3>
      <button class="btn btn-sm btn-ghost" type="button" data-auto data-tip="${tl ? "Every controller whose LED count is known, in dashboard order" : "Every controller, back to back from channel 1, in dashboard order"}">${icon("refresh")}<span>${tl ? "All controllers" : "Back to back"}</span></button></div>
    ${outs.length ? `<div class="show-out-table${tl ? " is-timeline" : ""}" role="table" aria-label="Controllers">
      <div class="show-out-row show-out-th" role="row"><span role="columnheader">Controller</span><span role="columnheader">Start channel</span><span role="columnheader">LEDs</span><span role="columnheader">Channels</span><span></span></div>
      ${outs.map((o, i) => {
        const n = ledsOf(o.controllerId);
        return `<div class="show-out-row" role="row" data-i="${i}">
          <span role="cell" class="row"><span class="mini-dot" style="background:${esc(controllers.find(c => c.id === o.controllerId)?.color || "#888")}"></span><span class="truncate">${esc(ctlName(o.controllerId))}</span></span>
          <span role="cell" data-label="Start channel"><input class="input input-sm" type="number" min="1" step="1" inputmode="numeric" value="${o.channel}" data-k="channel" data-f="ch${i}" aria-label="Start channel for ${esc(ctlName(o.controllerId))}"></span>
          <span role="cell" data-label="LEDs"><input class="input input-sm" type="number" min="1" max="16384" step="1" inputmode="numeric" value="${o.leds}" data-k="leds" data-f="leds${i}" aria-label="LEDs for ${esc(ctlName(o.controllerId))}">${n !== null && n !== o.leds ? `<button class="chip chip-warn show-fix" type="button" data-fix="${n}" data-tip="Use the controller's LED count">has ${n}</button>` : ""}</span>
          <span role="cell" class="small dim mono">${o.channel.toLocaleString()}–${(o.channel + o.leds * 3 - 1).toLocaleString()}</span>
          <span role="cell"><button class="icon-btn icon-btn-sm btn-ghost" type="button" data-rm aria-label="Remove ${esc(ctlName(o.controllerId))}">${icon("x")}</button></span>
        </div>`;
      }).join("")}
    </div>` : `<p class="small dim">No controllers yet: add the ones this show plays on.</p>`}
    ${tl && outs.length ? `<p class="small dim">Each controller is a lane on the timeline.</p>` : ""}
    ${warn.length ? `<ul class="show-warn small">${warn.map(w => `<li>${icon("warning")}<span>${esc(w)}</span></li>`).join("")}</ul>` : ""}
    ${free.length ? `<div class="row wrap show-out-foot"><select class="select select-sm" data-add aria-label="Add a controller"><option value="">Add a controller…</option>${free.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("")}</select></div>` : ""}`;
  const edit = fn => { const d = structuredClone(outs); fn(d); setOuts(d); };
  box.querySelectorAll("input[data-k]").forEach(inp => {
    inp.onchange = () => {
      const i = +inp.closest("[data-i]").dataset.i, v = Math.round(+inp.value);
      if (!(v >= 1)) { inp.setAttribute("aria-invalid", "true"); return; }
      edit(d => { d[i][inp.dataset.k] = inp.dataset.k === "leds" ? Math.min(v, 16384) : v; });
    };
  });
  box.querySelectorAll("[data-fix]").forEach(b => { b.onclick = () => { const i = +b.closest("[data-i]").dataset.i; edit(d => { d[i].leds = +b.dataset.fix; }); }; });
  box.querySelectorAll("[data-rm]").forEach(b => { b.onclick = () => { const i = +b.closest("[data-i]").dataset.i; edit(d => { d.splice(i, 1); }); }; });
  const add = box.querySelector("[data-add]");
  if (add) add.onchange = () => {
    const id = add.value; if (!id) return;
    edit(d => {
      const next = d.reduce((m, o) => Math.max(m, o.channel + o.leds * 3), 1);
      d.push({ controllerId: id, channel: next, leds: ledsOf(id) || 50 });
    });
  };
  box.querySelector("[data-auto]").onclick = () => edit(d => {
    let ch = 1; d.length = 0;
    for (const c of controllers) { const n = ledsOf(c.id); if (!n) continue; d.push({ controllerId: c.id, channel: ch, leds: n }); ch += n * 3; }
  });
}

function outputWarnings(outs, seqCh, timeline, controllers) {
  const ctlName = id => controllers.find(c => c.id === id)?.name || "Removed controller";
  const w = [];
  if (timeline) { for (const o of outs) if (!controllers.some(c => c.id === o.controllerId)) w.push("A controller in this show was removed."); return w; }
  const sorted = [...outs].sort((a, b) => a.channel - b.channel);
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i];
    if (a.channel + a.leds * 3 > b.channel) w.push(`${ctlName(a.controllerId)} and ${ctlName(b.controllerId)} share channels: both show the same lights.`);
  }
  if (seqCh) for (const o of outs) if (o.channel + o.leds * 3 - 1 > seqCh) w.push(`${ctlName(o.controllerId)} goes past the sequence's last channel (${seqCh.toLocaleString()}): those LEDs stay dark.`);
  for (const o of outs) if (!controllers.some(c => c.id === o.controllerId)) w.push("A controller in this show was removed.");
  return w;
}

// ------------------------------------------------------------------ find a free song (lib/music.js → Openverse)
const SHELVES = { commons: ["Christmas", "Carol", "Jingle bells", "Nutcracker", "Air Force Band"], archive: ["Christmas", "Carol", "Silent night", "Noel", "Navy Band"],
  openverse: ["Christmas", "Christmas carols", "Jingle bells", "Holiday", "Winter"], plex: ["Christmas", "Holiday", "Jingle", "Carol"] };
const SOURCE_KEY = "glowsmith:musicSource";

/**
 * Find a song (lib/music.js): hand-picked Christmas recordings, Wikimedia Commons, the Internet Archive, the
 * community (Openverse), or your own Plex server; listen, then add it to the show (the server downloads it).
 * onAdded(show) after.
 */
export function findSong(showId, { onAdded } = {}) {
  const d = h("dialog", { class: "dialog wide pl-find", "aria-labelledby": "fs-t" });
  d.innerHTML = `
    <div class="dialog-head"><h2 id="fs-t">Find a song</h2><button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body stack gap-4">
      <div class="segmented pl-sources" role="tablist" aria-label="Where from" data-sources><span class="small dim">Loading…</span></div>
      <p class="small dim" data-hint></p>
      <form class="row pl-find-q" role="search" data-form>
        <div class="search-input grow">${icon("search")}<input class="input" type="search" data-q aria-label="Search songs" autocomplete="off" spellcheck="false"></div>
        <button class="btn" type="submit">Search</button>
      </form>
      <div class="row wrap pl-shelves" role="group" aria-label="Ideas" data-shelves></div>
      <ul class="pl-tracks" data-results aria-live="polite" aria-busy="true"></ul>
      <div class="row" data-more-row hidden><button class="btn btn-sm" type="button" data-more-results>More songs</button></div>
      <p class="small dim pl-find-note" data-note></p>
    </div>`;
  document.body.append(d);
  const q = s => d.querySelector(s);
  const preview = new Audio(); preview.preload = "none";
  let sources = [], source = (() => { try { return localStorage.getItem(SOURCE_KEY) || "picks"; } catch { return "picks"; } })();
  let page = 1, query = "", playingId = null, seq = 0, tracks = [];
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => { preview.pause(); preview.removeAttribute("src"); d.remove(); });
  preview.onended = () => { playingId = null; paint(); };
  const cur = () => sources.find(x => x.id === source) || sources[0];
  const paint = () => d.querySelectorAll("[data-preview]").forEach(b => {
    const on = b.dataset.preview === playingId;
    b.innerHTML = icon(on ? "stop" : "play"); b.setAttribute("aria-label", `${on ? "Stop" : "Listen to"} ${b.dataset.title}`); b.classList.toggle("is-on", on);
  });
  const sub = t => [t.creator, t.group && t.group !== t.creator ? t.group : t.album, source === "openverse" ? t.sourceName : null, t.durationMs ? mmss(t.durationMs) : null].filter(Boolean).map(esc).join(" · ");
  const render = append => {
    const ul = q("[data-results]");
    const html = tracks.slice(append ? ul.querySelectorAll(".pl-track").length : 0).map(t => `<li class="pl-track" data-id="${esc(t.id)}">
      <button class="icon-btn pl-play" type="button" data-preview="${esc(t.id)}" data-title="${esc(t.title)}" aria-label="Listen to ${esc(t.title)}">${icon("play")}</button>
      <div class="grow pl-track-main"><b class="truncate">${esc(t.title)}</b>
        <div class="small dim truncate">${sub(t)}</div>
        ${t.owned ? `<div class="small pl-owned">${icon("warning", { size: 12 })}<span>Probably a cover of a song that's still under copyright: not free to play in public.</span></div>` : ""}</div>
      ${t.licenseUrl ? `<a class="chip pl-lic" href="${esc(t.licenseUrl)}" target="_blank" rel="noopener" data-tip="The license">${esc(t.licenseName)}</a>` : `<span class="chip pl-lic">${esc(t.licenseName)}</span>`}
      <button class="btn btn-sm btn-primary" type="button" data-use="${esc(t.id)}" aria-label="Use ${esc(t.title)}">Use</button>
    </li>`).join("");
    if (append) ul.insertAdjacentHTML("beforeend", html);
    else ul.innerHTML = html || `<li class="small dim pl-none">No songs found${query ? ` for “${esc(query)}”` : ""}. Try another word${source !== "picks" ? "" : ", or another source"}.</li>`;
    paint();
  };
  const NOTES = {
    plex: "Your own music. Playing songs you bought at a free show at home is what most light shows do; if you take donations or charge admission, you need public performance licenses (ASCAP, BMI, SESAC, GMR). Videos of your show online get matched and muted.",
    free: "Only songs whose license lets you play them in public: CC0, public domain, CC BY, CC BY-SA. The credit is kept with the song and shown on the listen page. Uploaders can get it wrong: a “free” cover of a newer song (say, a 1980s pop Christmas song) isn't really free, because the song itself still belongs to its writers. Old carols are safe.",
  };
  const renderSources = () => {
    q("[data-sources]").innerHTML = sources.map(x => `<button type="button" role="tab" data-src="${x.id}" aria-selected="${x.id === source}" aria-pressed="${x.id === source}">${esc(x.name)}</button>`).join("");
    const c = cur();
    q("[data-hint]").innerHTML = c.id === "plex" && !c.configured ? `${esc(c.hint)} <a href="settings.html#music">Open Settings</a>` : esc(c.hint);
    q("[data-shelves]").innerHTML = (SHELVES[c.id] || []).map(x => `<button type="button" class="chip" data-shelf="${esc(x)}">${esc(x)}</button>`).join("");
    q("[data-q]").placeholder = c.id === "picks" ? "Filter the list" : c.id === "plex" ? "Search your music" : "Christmas";
    q("[data-note]").textContent = c.id === "plex" ? NOTES.plex : NOTES.free;
    q("[data-form]").hidden = c.id === "plex" && !c.configured;
  };
  const search = async (append = false) => {
    const my = ++seq, ul = q("[data-results]"), c = cur();
    ul.setAttribute("aria-busy", "true");
    if (c.id === "plex" && !c.configured) { ul.innerHTML = `<li class="pl-none small dim">Connect your Plex Media Server in <a href="settings.html#music">Settings → Music</a>, then pick songs you own here.</li>`; q("[data-more-row]").hidden = true; ul.setAttribute("aria-busy", "false"); return; }
    if (!append) { page = 1; ul.innerHTML = `<li class="pl-none"><div class="sk-line" style="width:70%"></div><div class="sk-line" style="width:50%"></div></li>`; }
    try {
      const r = await api.music.search(query, page, c.id);
      if (my !== seq) return;
      tracks = append ? tracks.concat(r.tracks) : r.tracks;
      render(append);
      q("[data-more-row]").hidden = r.page >= r.pages;
    } catch (e) {
      if (my !== seq) return;
      ul.innerHTML = `<li class="pl-none"><p class="small warn">${icon("warning")} ${esc(e.message)}</p><p class="small dim">${c.id === "plex" ? "Check the server and token in Settings → Music." : "Finding songs needs this server to reach the internet. You can still upload a song file."}</p></li>`;
      q("[data-more-row]").hidden = true;
    } finally { if (my === seq) ul.setAttribute("aria-busy", "false"); }
  };
  q("[data-sources]").onclick = e => {
    const b = e.target.closest("[data-src]"); if (!b) return;
    source = b.dataset.src; try { localStorage.setItem(SOURCE_KEY, source); } catch {}
    query = ""; q("[data-q]").value = "";
    preview.pause(); playingId = null;
    renderSources(); search();
  };
  q("[data-form]").onsubmit = e => { e.preventDefault(); query = q("[data-q]").value.trim(); search(); };
  q("[data-shelves]").onclick = e => { const b = e.target.closest("[data-shelf]"); if (!b) return; q("[data-q]").value = query = b.dataset.shelf; search(); };
  q("[data-more-results]").onclick = ev => { page++; withBusy(ev.currentTarget, search(true)); };
  q("[data-results]").addEventListener("click", async e => {
    const pv = e.target.closest("[data-preview]");
    if (pv) {
      const t = tracks.find(x => x.id === pv.dataset.preview);
      if (playingId === t.id) { preview.pause(); playingId = null; }
      else { preview.src = t.url; preview.play().catch(() => toast("Couldn't play that preview", { kind: "error" })); playingId = t.id; }
      paint();
      return;
    }
    const use = e.target.closest("[data-use]");
    if (use) {
      const t = tracks.find(x => x.id === use.dataset.use);
      if (t.owned && !await confirmDialog({ title: "Still under copyright?", message: `“${t.title}” looks like a cover of a song that's still owned by its writers. Whoever uploaded it can't give you the right to play it in public.`, confirmLabel: "Use it anyway" })) return;
      preview.pause(); playingId = null; paint();
      d.querySelectorAll("[data-use]").forEach(b => { if (b !== use) b.disabled = true; });
      use.innerHTML = `<span>Adding…</span>`;
      withBusy(use, api.shows.audioFromCatalog(showId, t.id).then(r => {
        onAdded?.(r); d.close();
        toast(`Song added: “${t.title}”${t.creator ? ` by ${t.creator}` : ""}`, { kind: "success" });
      }).catch(e => {
        toast(e.message, { kind: "error" });
        use.textContent = "Use";
        d.querySelectorAll("[data-use]").forEach(b => { b.disabled = false; });
      }));
    }
  });
  openDialog(d);
  api.music.sources().then(r => {
    sources = r.sources;
    if (!sources.some(x => x.id === source)) source = "picks";
    renderSources(); search();
  }).catch(e => { q("[data-results]").innerHTML = `<li class="pl-none small warn">${esc(e.message)}</li>`; });
}
