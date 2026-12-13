// WLED Studio — studio page: the library pop-up card (Scenes · Playlists · Effects)
// Classic script: the studio files share one global scope and load in order
// (see studio.html and docs/STUDIO-V3.md).
//
// Scenes and playlists are WLED presets on the controller (they also work from
// WLED's own UI, Home Assistant and schedules); folders live in the studio file.
// A scene saved here keeps the whole build (layers, their targets and kinds) in
// its preset as `studio: { v: 3, layers }` (WLED ignores unknown keys), so
// opening it brings the layers back as they were. A build with a custom-effect
// layer is saved as a looping playlist of frame presets (`studio.scene: true`,
// `studio.frames`), still listed as a scene. Custom effects live in the studio's
// library (custom-effects.js).
"use strict";
// ---------- presets ----------
const isPl = p => p && p.playlist;
const isStudioScene = p => !!(p && p.studio && p.studio.scene);
const sceneIds = () => { const own = effOwned(); return Object.keys(presets).map(Number).filter(i => i > 0 && !own.has(i) && presets[i] && presets[i].n && (!isPl(presets[i]) || isStudioScene(presets[i]))).sort((x, y) => presets[x].n.localeCompare(presets[y].n)); };
const plIds = () => { const own = effOwned(); return Object.keys(presets).map(Number).filter(i => i > 0 && !own.has(i) && isPl(presets[i]) && !isStudioScene(presets[i])).sort((x, y) => (presets[x].n || "").localeCompare(presets[y].n || "")); };
let presetsOk = false;      // a fresh presets.json has been read (so free slots are known)
async function loadPresets() {
  try { presets = await api("/presets.json", undefined, 20000); presetsOk = true; cacheSet("presets", presets); }
  catch (e) { if (!e.poweredOff) status("Couldn't load scenes from the controller (" + e.message + "). Showing the last ones seen", true); }
  renderScenes(); renderPlaylists(); renderPlRows(); renderEffects();
}
function presetsReady() { if (presetsOk) return true; status("Still loading scenes from the controller. Try again in a moment", true); loadPresets(); return false; }
// Palette colors for the preview (WLED serves them in pages; 9 on this build).
async function loadPalettes(meta) {
  const out = {};
  try {
    const first = await api("/json/palx?page=0"); Object.assign(out, first.p);
    for (let pg = 1; pg <= (first.m || 0); pg++) Object.assign(out, (await api("/json/palx?page=" + pg)).p);
    if (meta) { meta.palx = out; cacheSet("meta", meta); }
  } catch {}
  simPalx = out; WledSim.setPalettes(out);
  if (typeof drawBuild === "function") drawBuild();
  if (typeof renderPalbar === "function") renderPalbar();
}
async function refreshPresetsSoon() { await sleep(700); await loadPresets(); }
function confirmDiscard() { return !dirty || confirm("Your build has unsent changes. Replace it anyway?"); }

// ---------- the card ----------
const LIB_TABS = [["scenes", "Scenes", "Saved looks: a copy of a build, stored on the controller"], ["playlists", "Playlists", "Scenes shown one after another on a timer"], ["effects", "Effects", "Your custom animations, stored in the studio"]];
function buildLibDlg() {
  const d = document.createElement("dialog");
  d.id = "libdlg"; d.className = "dlg libdlg"; d.setAttribute("aria-label", "Library");
  d.innerHTML = `
  <div class="dlghead">
    <div class="segmented libtabs" role="tablist" aria-label="Library">${LIB_TABS.map(([k, n, tip]) => `<button type="button" role="tab" data-lib="${k}" title="${esc(tip)}">${n}</button>`).join("")}</div>
    <input id="libsearch" type="search" class="input libsearch" placeholder="Search scenes, playlists, effects…" title="Find anything saved, in every tab" aria-label="Search the library">
    <span class="grow"></span>
    <button id="libclose" class="mini" title="Close (Esc)" autofocus>✕</button>
  </div>
  <div class="dlgbody">
    <section data-libpane="scenes" role="tabpanel">
      <div class="libsave">
        <input id="scname" type="text" placeholder="Name for your build" maxlength="60" class="grow" title="Name for a new scene">
        <select id="scfolder" title="Folder to save the new scene in"></select>
        <button id="scsave" class="primary" title="Save your build as a new scene (this also sends it to the lights)"><span class="lg">Save build as scene</span><span class="sh">Save</span></button>
      </div>
      <p class="muted libnote">A scene is a saved copy of your build, layers and all. Saving it also sends it to the lights. Scenes are stored on the controller, so WLED's own app, Home Assistant and schedules can use them.</p>
      <div class="libbar"><span class="px-label">Saved scenes</span><span class="grow"></span><button id="scnewf" class="mini" title="Make a folder to group scenes">+ Folder</button></div>
      <div id="scenes" class="list liblist"></div>
    </section>
    <section data-libpane="playlists" role="tabpanel" hidden>
      <div id="plbrowse">
        <div class="libbar" id="plbar"><button id="plnew" class="primary" title="Make a playlist: scenes shown one after another on a timer">+ New playlist</button><span class="grow"></span><button id="plnewf" class="mini" title="Make a folder to group playlists">+ Folder</button></div>
        <div id="playlists" class="list liblist"></div>
      </div>
      <div id="pledit" class="pledit" hidden>
        <div class="pled-head">
          <button id="plback" class="mini" type="button" title="Back to your playlists (asks before dropping unsaved changes)">← Playlists</button>
          <b id="pledtitle">New playlist</b>
        </div>
        <div class="libsave">
          <input id="plname" type="text" placeholder="Playlist name" maxlength="60" class="grow" title="Name for this playlist">
          <select id="plfolder" title="Folder to save the playlist in"></select>
        </div>
        <div class="pl-head"><span></span><span>Scene</span><span title="How long to show the scene, in seconds">Hold<span class="lg"> (s)</span></span><span title="How long to fade into the scene, in seconds">Fade<span class="lg"> (s)</span></span><span></span></div>
        <div id="plrows" class="plrows"></div>
        <div class="btns"><button id="pladd" class="mini" type="button" title="Add another scene to the playlist">+ Step</button><span id="pltotal" class="muted pltotal"></span></div>
        <div class="inl plopts">
          <label title="How many times to play through the list; 0 loops forever">Repeat <input id="plrep" type="number" min="0" value="0" style="width:56px"></label><span class="muted">(0 = forever)</span>
          <label title="Play the steps in a random order"><input id="plshuf" type="checkbox"> Shuffle</label>
          <label id="plendlbl" title="What to show once the playlist finishes">Then <select id="plend"></select></label>
        </div>
        <div class="btns pled-foot">
          <button id="plplay" type="button" title="Start these steps on the lights without saving them">▶ Try on lights</button>
          <span class="grow"></span>
          <button id="plcancel" type="button" title="Leave without saving">Cancel</button>
          <button id="plsave" class="primary" type="button" title="Save this as a new playlist on the controller">Save</button>
          <button id="plover" class="primary" type="button" hidden title="Save your changes to this playlist">Save</button>
        </div>
      </div>
    </section>
    <section data-libpane="effects" role="tabpanel" hidden>
      <div class="libbar">
        <button id="effnew" class="primary" title="Make a new custom effect">+ New effect</button>
        <span class="grow"></span>
        <span id="effselnote" class="muted"></span>
      </div>
      <canvas id="cvLibFx" class="libfxprev" title="Preview of the effect you picked"></canvas>
      <p class="muted libnote" id="effnote"></p>
      <div id="efflist" class="list liblist efflist"></div>
      <div id="effleg"></div>
    </section>
  </div>`;
  document.body.append(d);
  if (typeof dlgObserver !== "undefined") dlgObserver.observe(d, { attributes: true, attributeFilter: ["open"] });
  d.addEventListener("click", e => { if (e.target === d) d.close(); });
  d.addEventListener("close", () => libFxPrevStop());
  d.querySelector("#libclose").onclick = () => d.close();
  d.querySelector(".libtabs").addEventListener("click", e => { const b = e.target.closest("[data-lib]"); if (b) setLibTab(b.dataset.lib); });
  d.querySelector("#libsearch").addEventListener("input", e => {
    libQ = e.target.value.trim().toLowerCase();
    renderScenes(); renderPlaylists(); renderEffects();
    // jump to a tab that has matches when the open one has none
    const cur = ui.libTab, n = libCounts();
    if (libQ && !n[cur]) { const t = LIB_TABS.map(x => x[0]).find(k => n[k]); if (t) setLibTab(t); }
  });
  return d;
}
let libQ = "";              // the library's search text (lower case)
const libMatch = name => !libQ || String(name || "").toLowerCase().includes(libQ);
const libEffList = () => (SERVER_MODE ? EFFECTS_LIB : (store.effects || []).map(legacyAsLib)).filter(e => libMatch(e.name));
function libCounts() {
  return { scenes: sceneIds().filter(i => libMatch(presets[i].n)).length, playlists: plIds().filter(i => libMatch(presets[i].n)).length,
    effects: libEffList().length + (SERVER_MODE ? (store.effects || []).filter(x => libMatch(x.name)).length : 0) };
}
// tab labels show how many match while searching
function renderLibTabs() {
  const n = libQ ? libCounts() : null;
  libDlg.querySelectorAll("[data-lib]").forEach(b => { const t = LIB_TABS.find(x => x[0] === b.dataset.lib); b.innerHTML = esc(t[1]) + (n ? ` <span class="libn">${n[t[0]]}</span>` : ""); });
}
const libDlg = buildLibDlg();
function setLibTab(t) {
  if (!LIB_TABS.some(x => x[0] === t)) t = "scenes";
  libDlg.querySelectorAll("[data-lib]").forEach(b => { b.setAttribute("aria-selected", String(b.dataset.lib === t)); b.setAttribute("aria-pressed", String(b.dataset.lib === t)); b.classList.toggle("on", b.dataset.lib === t); });
  libDlg.querySelectorAll("[data-libpane]").forEach(p => p.hidden = p.dataset.libpane !== t);
  ui.libTab = t; saveUi();
  if (t === "effects") { renderEffects(); libFxPrevStart(); } else libFxPrevStop();
}
/** Open the saved library (one window: Scenes · Playlists · Effects); kind picks the tab, default the last one used. */
function openLibrary(kind) {
  setLibTab(kind || ui.libTab || "scenes");
  if (!libDlg.open) libDlg.showModal();
  if (ui.libTab === "effects") libFxPrevStart();     // setLibTab ran while the window was still closed
  if (!presetsOk) loadPresets();
  if (!phoneMQ_lib.matches) (kind === "scenes" && !$("#scname").value ? $("#scname") : $("#libsearch")).focus();
}
const phoneMQ_lib = matchMedia("(max-width:760px)");
// the top bar's buttons (and anything else with data-open-lib)
document.addEventListener("click", e => {
  const b = e.target.closest("#library, #libscenes, #libplaylists, #libeffects, [data-open-lib]"); if (!b) return;
  e.preventDefault();
  openLibrary(b.dataset.openLib || (b.id === "library" ? null : b.id.slice(3)));
});

// ---- folders (kept in the studio file; WLED itself has no folders) ----
const folderOf = (kind, id) => { const f = store.inFolder[kind][id]; return f && store.folders[kind].includes(f) ? f : ""; };
const isOpen = (kind, f) => !(ui.closed || []).includes(kind + "|" + f);
function moveSelect(kind, id) {
  const cur = folderOf(kind, id);
  return `<select class="mini mv" data-mv="${id}" title="Move to a folder" aria-label="Move to a folder">
    <option value="" disabled selected>📁</option>
    ${store.folders[kind].map(f => `<option value="${esc(f)}"${f === cur ? " disabled" : ""}>${esc(f)}</option>`).join("")}
    ${cur ? `<option value="__none">Out of “${esc(cur)}”</option>` : ""}<option value="__new">New folder…</option></select>`;
}
function libHtml(kind, ids, row, empty) {
  if (!ids.length && (libQ || !store.folders[kind].length)) return `<p class="muted libempty">${empty}</p>`;
  const groups = [...store.folders[kind], ""];
  return groups.map(f => {
    const mine = ids.filter(i => folderOf(kind, i) === f);
    if (libQ && !mine.length) return "";
    if (!f) return mine.length ? (store.folders[kind].length ? `<div class="muted libsub">Not in a folder</div>` : "") + mine.map(row).join("") : "";
    return `<details class="folder" data-f="${esc(f)}"${isOpen(kind, f) ? " open" : ""}>
      <summary title="Click to open or close this folder">📁 ${esc(f)} <span class="muted">${mine.length}</span><span class="grow"></span>
        <button class="mini" data-fact="ren" title="Rename this folder">✎</button><button class="mini danger" data-fact="del" title="Delete this folder (what's in it stays, just not in a folder)">×</button></summary>
      <div class="rows">${mine.map(row).join("") || `<p class="muted" style="margin:4px">Empty. Use 📁 on a ${kind === "scenes" ? "scene" : "playlist"} to move it here.</p>`}</div></details>`;
  }).join("");
}
function newFolder(kind, thenMove) {
  const n = (prompt("Folder name:", "") || "").trim(); if (!n) return null;
  updateStore(st => { setMember(st.folders[kind], n, true); if (thenMove != null) st.inFolder[kind][thenMove] = n; });
  return n;
}
function folderClick(kind, e) {
  const fb = e.target.closest("[data-fact]"); if (!fb) return false;
  e.preventDefault(); e.stopPropagation();
  const f = fb.closest("details").dataset.f;
  if (fb.dataset.fact === "ren") {
    const n = (prompt("Rename folder:", f) || "").trim(); if (!n || n === f) return true;
    updateStore(st => { const i = st.folders[kind].indexOf(f); if (i >= 0) st.folders[kind][i] = n; else setMember(st.folders[kind], n, true);
      for (const k in st.inFolder[kind]) if (st.inFolder[kind][k] === f) st.inFolder[kind][k] = n; });
  } else if (confirm(`Delete folder “${f}”? Everything in it stays; it's just no longer in a folder.`)) {
    updateStore(st => { setMember(st.folders[kind], f, false); for (const k in st.inFolder[kind]) if (st.inFolder[kind][k] === f) delete st.inFolder[kind][k]; });
  }
  return true;
}
function folderMove(kind, e) {
  const sel = e.target.closest("[data-mv]"); if (!sel) return;
  const id = sel.dataset.mv, v = sel.value;
  if (v === "__new") { if (!newFolder(kind, id)) renderStoreViews(); return; }
  updateStore(st => { if (v === "__none") delete st.inFolder[kind][id]; else st.inFolder[kind][id] = v; });
}
function folderToggle(kind, e) {
  const d = e.target; if (!d.matches || !d.matches("details.folder")) return;
  const key = kind + "|" + d.dataset.f; ui.closed = (ui.closed || []).filter(x => x !== key); if (!d.open) ui.closed.push(key); saveUi();
}
function renderFolderSelects() {
  for (const [id, kind] of [["#scfolder", "scenes"], ["#plfolder", "playlists"]]) {
    const el = $(id); if (!el) continue; const cur = el.value;
    el.innerHTML = `<option value="">No folder</option>` + store.folders[kind].map(f => `<option value="${esc(f)}">${esc(f)}</option>`).join("");
    el.value = store.folders[kind].includes(cur) ? cur : "";
    el.hidden = !store.folders[kind].length;
  }
}

// ---------- scenes ----------
// still colors of a scene, for its row (from the saved layers when there are any)
function sceneSwatch(p) {
  const segs = (p.seg || []).filter(s => (s.stop ?? 1) > (s.start ?? 0));
  const cols = [];
  for (const s of segs) { const c = Array.isArray(s.col?.[0]) ? s.col[0] : null; if (c && (c[0] | c[1] | c[2]) && !cols.some(x => x.join() === c.join())) cols.push(c); if (cols.length >= 6) break; }
  if (!cols.length && p.studio?.layers) for (const l of p.studio.layers) { const c = l.col?.[0]; if (c && !cols.some(x => x.join() === c.join())) cols.push(c); if (cols.length >= 6) break; }
  return `<span class="dcols">${cols.map(c => `<i style="background:${hex(c)}"></i>`).join("") || `<i></i>`}</span>`;
}
function sceneMeta(p) {
  const n = p.studio?.layers?.length ?? (p.seg || []).filter(s => (s.stop ?? 1) > (s.start ?? 0)).length;
  return `${n} layer${n === 1 ? "" : "s"}${isStudioScene(p) ? " · custom effect" : ""}`;
}
function renderScenes() {
  const el = $("#scenes"); if (!el) return;
  renderLibTabs();
  el.innerHTML = libHtml("scenes", sceneIds().filter(i => libMatch(presets[i].n)), i => `<div class="row librow" data-id="${i}">
    ${sceneSwatch(presets[i])}
    <span class="nm" data-act="edit" title="Open this scene in your build to change it">${esc(presets[i].n)}</span>
    ${i === fxPlayingPl || (presets[i] && playingPs === i) ? `<span class="playing" title="On the lights now">On the lights</span>` : ""}
    <span class="meta">${esc(sceneMeta(presets[i]))}</span>
    <span class="libacts">
      <button class="mini" data-act="play" title="Show it on the lights (your build stays as it is)">▶ Show</button>
      <button class="mini primary" data-act="edit" title="Open it in your build to change it">Open</button>
      <button class="mini" data-act="over" title="Replace this scene with your build"><span class="lg">Save over</span><span class="sh">Save</span></button>
      <button class="mini" data-act="ren" title="Rename this scene">✎</button>
      ${moveSelect("scenes", i)}
      <button class="mini danger" data-act="del" title="Delete this scene from the controller">×</button>
    </span></div>`, libQ ? "No scenes match." : "No scenes saved yet. Name your build above and press Save build as scene.");
}
let playingPs = -1;
$("#scenes").addEventListener("change", e => folderMove("scenes", e));
$("#scenes").addEventListener("toggle", e => folderToggle("scenes", e), true);
$("#scnewf").onclick = () => newFolder("scenes");
// The build a scene holds: its saved layers (v3), else its segments turned into layers
function sceneLayers(p) {
  if (p.studio?.v === 3 && Array.isArray(p.studio.layers)) return structuredClone(p.studio.layers).map(l => typeof normLayer === "function" ? normLayer(l) : l);
  const segs = (p.seg || []).filter(s => (s.stop ?? COUNT) > (s.start ?? 0));
  if (typeof layersFromSegs === "function") return layersFromSegs(segs, { lights: typeof LIGHTS === "undefined" ? null : LIGHTS, count: COUNT });
  return segs.map(norm);
}
function loadIntoBuild(layers) {
  const set = () => { L = layers; };
  if (typeof edit === "function") edit(set); else { if (typeof mark === "function") mark(true); set(); if (typeof renderAll === "function") renderAll(); if (typeof changed === "function") changed(); }
  const top = L[L.length - 1];
  if (typeof selectLayers === "function") selectLayers(top ? [top.id] : [], top ? top.id : null);
}
$("#scenes").addEventListener("click", async e => {
  if (folderClick("scenes", e)) return;
  const b = e.target.closest("[data-act]"), row = e.target.closest(".row"); if (!b || !row) return;
  const a = b.dataset.act, id = +row.dataset.id, p = presets[id], name = p?.n;
  try {
    if (a === "play") { await api("/json/state", { on: true, ps: id }); await restorePaint(p); playingPs = id; dirty = true; sentSnap = null; if (typeof renderSendState === "function") renderSendState(); renderScenes(); status("Showing " + name + " on the lights. Your build is unchanged"); }
    if (a === "edit") {
      if (!confirmDiscard()) return;
      loadIntoBuild(sceneLayers(p));
      $("#scname").value = name; libDlg.close();
      status(`Opened ${name} in your build. Send to lights to see it, or Save over when done`);
    }
    if (a === "over") { if (!confirm(`Replace “${name}” with your build?`)) return; await saveScene(id, name); }
    if (a === "ren") {
      const n = (prompt("Rename scene:", name) || "").trim(); if (!n || n === name) return;
      await rewritePresets(file => { if (file[id]) file[id].n = n; }, "Renaming " + name);
    }
    if (a === "del") {
      if (!confirm(`Delete scene “${name}”?`)) return;
      await rewritePresets(file => { for (const f of file[id]?.studio?.frames || []) delete file[f]; delete file[id]; }, "Deleting " + name);
      updateStore(st => { delete st.inFolder.scenes[id]; }); status("Deleted " + name);
    }
  } catch (err) { status(err.message, true); }
});
// The build as WLED segments (compiled by model.js when it's there)
function buildCompiled() {
  if (typeof compileBuild === "function") return compileBuild(L, { count: COUNT, maxseg: MAXSEG, lights: typeof LIGHTS === "undefined" ? null : LIGHTS });
  return { segs: L.map(x => ({ ...x })), owners: L.map((x, i) => x.id || i), total: L.length, over: L.length > MAXSEG, problems: [] };
}
// A scene is saved from the draft itself (not read back from the lights), so
// someone else changing the lights meanwhile can't end up in it. Saving also
// shows it on the lights. id 0 = a new slot.
async function saveScene(id, name) {
  if (!presetsReady()) throw new Error("still loading the controller's presets");
  const compiled = buildCompiled();
  if (compiled.over) throw new Error(`your build needs ${compiled.total} segments; this controller allows ${MAXSEG}`);
  const layers = structuredClone(L), bf = buildFrames(compiled);
  const common = { on: true, bri: +$("#bri")?.value || 128, transition: Math.round((+$("#tt")?.value || 0) * 10) };
  const slot = await rewritePresets(file => {
    const old = id && file[id]?.studio?.frames ? file[id].studio.frames.slice() : [];
    const taken = new Set([id].filter(Boolean)), reuse = old.slice();
    const next = () => { while (reuse.length) { const x = reuse.shift(); if (!taken.has(x)) { taken.add(x); return x; } } return freeIn(file, taken); };
    const slot = id || freeIn(file, taken); if (!slot) throw new Error("no free preset slots left");
    taken.add(slot);
    if (!bf) {
      for (const f of old) delete file[f];
      const bs = typeof buildSegs === "function" ? buildSegs() : { seg: fxSegList(compiled.segs, MAXSEG), mainseg: 0 };
      file[slot] = { n: name, ...common, mainseg: bs.mainseg, seg: bs.seg, studio: { v: 3, layers } };
    } else {
      const pad = String(bf.frames.length).length, ids = bf.frames.map(() => next());
      if (ids.includes(null)) throw new Error(`not enough free preset slots for the ${bf.frames.length} frames of the custom effect`);
      for (const f of old) if (!ids.includes(f)) delete file[f];
      ids.forEach((fid, i) => { file[fid] = { n: `${name} · ${String(i + 1).padStart(pad, "0")}`, ...common, mainseg: 0, seg: fxSegList(bf.frames[i], i === 0 ? MAXSEG : 0) }; });
      file[slot] = { n: name, on: true, playlist: loopPl(ids, bf.holds, bf.e.smooth, bf.e.time), studio: { v: 3, layers, scene: true, frames: ids } };
    }
    return slot;
  }, "Saving " + name);
  // on the lights, as before: the build (segments, then painted colors), then the scene itself
  if (typeof sendCompiled === "function" && !bf) await sendCompiled(compiled);
  await api("/json/state", { on: true, ps: slot });
  await restorePaint(presets[slot]);
  playingPs = slot; dirty = false; if (typeof snapshot === "function") sentSnap = snapshot();   // the lights now show this build
  if (typeof renderSendState === "function") renderSendState();
  status("Saved scene " + name);
  renderScenes();
  return slot;
}
$("#scsave").onclick = async () => {
  const name = $("#scname").value.trim(); if (!name) return $("#scname").focus();
  if (!presetsReady()) return;
  const f = $("#scfolder").value, b = $("#scsave"); b.disabled = true;
  try { const id = await saveScene(0, name); if (f) updateStore(st => { st.inFolder.scenes[id] = f; }); }
  catch (e) { status("Couldn't save: " + e.message, true); }
  finally { b.disabled = false; }
};
$("#scname").addEventListener("keydown", e => { if (e.key === "Enter") $("#scsave").click(); });

// ---------- playlists ----------
// The tab shows the saved playlists; the editor (steps, timing, save) only
// shows while you make or change one (New playlist / Edit), with Cancel and
// Save to leave it. Steps reorder by dragging their grip (Alt+↑/↓ too).
let plSteps = [], plEditing = false, plBase = "", plFlash = null;    // plBase: what was loaded, to ask before dropping changes
function sceneOptions(sel, none) {
  const opt = i => `<option value="${i}"${i === sel ? " selected" : ""}>${esc(presets[i].n)}</option>`, ids = sceneIds();
  return (none ? `<option value="0">${none}</option>` : "") +
    store.folders.scenes.map(f => { const m = ids.filter(i => folderOf("scenes", i) === f); return m.length ? `<optgroup label="📁 ${esc(f)}">${m.map(opt).join("")}</optgroup>` : ""; }).join("") +
    ids.filter(i => !folderOf("scenes", i)).map(opt).join("");
}
// "2 min 30 s", "45 s", "1 h 5 min"
function fmtDur(sec) {
  sec = Math.round(sec); if (sec < 60) return sec + " s";
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return h ? `${h} h${m ? " " + m + " min" : ""}` : `${m} min${s ? " " + s + " s" : ""}`;
}
// one loop of a saved playlist, in seconds (dur/transition are tenths, one value or one per step)
function plSeconds(pl) {
  const n = (pl?.ps || []).length, at = (v, i, d) => Array.isArray(v) ? (v[i] ?? v[v.length - 1] ?? d) : (v ?? d);
  let t = 0; for (let i = 0; i < n; i++) t += at(pl.dur, i, 300) / 10; return t;
}
const plState = () => JSON.stringify([plSteps, $("#plname").value.trim(), +$("#plrep").value || 0, $("#plshuf").checked, +$("#plend").value || 0, $("#plfolder").value]);
function setPlEditing(on) {
  plEditing = on;
  $("#plbrowse").hidden = on; $("#pledit").hidden = !on;
  if (on) { renderPlRows(); plBase = plState(); if (!phoneMQ_lib.matches) $("#plname").focus(); }
  else { editPl = null; plSteps = []; renderPlaylists(); }
}
function startPlaylist(id) {
  const p = id ? presets[id] : null, pl = p?.playlist || {};
  const arr = (v, i, d) => Array.isArray(v) ? (v[i] ?? v[v.length - 1] ?? d) : (v ?? d);
  plSteps = (pl.ps || []).map((ps, i) => ({ ps, dur: arr(pl.dur, i, 300) / 10, tr: arr(pl.transition, i, 7) / 10 }));
  if (!p) { const ids = sceneIds(); plSteps = ids.slice(0, 2).map(ps => ({ ps, dur: 30, tr: 1 })); }
  editPl = id || null;
  $("#plname").value = p?.n || ""; $("#plrep").value = pl.repeat || 0; $("#plshuf").checked = !!pl.r;
  renderFolderSelects(); $("#plfolder").value = id ? folderOf("playlists", id) : "";
  $("#pledtitle").textContent = p ? "Edit " + (p.n || "playlist") : "New playlist";
  $("#plend").innerHTML = sceneOptions(pl.end || 0, "Stay on the last scene");   // before plBase is taken
  $("#plend").value = pl.end || 0;
  setPlEditing(true);
}
function leavePlaylist() {
  if (plEditing && plState() !== plBase && !confirm("Leave without saving your changes to this playlist?")) return false;
  setPlEditing(false); return true;
}
function renderPlRows() {
  if (!$("#plrows")) return;
  const scenes = sceneIds();
  $("#plrows").innerHTML = plSteps.map((s, i) => `<div class="pl-row" data-i="${i}">
    <button type="button" class="plgrip" data-grip="${i}" title="Drag to reorder (or Alt+↑ / Alt+↓)" aria-label="Move step ${i + 1}"><svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true"><path d="M2 1h2v2H2zM6 1h2v2H6zM2 6h2v2H2zM6 6h2v2H6zM2 11h2v2H2zM6 11h2v2H6z"/></svg></button>
    <select data-k="ps" title="Scene to show in this step">${scenes.includes(s.ps) ? "" : `<option value="${s.ps}" selected>Missing scene</option>`}${sceneOptions(s.ps)}</select>
    <input type="number" data-k="dur" min="1" step="1" value="${s.dur}" title="Seconds to show this scene" aria-label="Hold, seconds">
    <input type="number" data-k="tr" min="0" step="0.1" value="${s.tr}" title="Seconds to fade into this scene" aria-label="Fade, seconds">
    <button type="button" class="mini danger" data-k="x" title="Remove this step" aria-label="Remove step ${i + 1}">×</button></div>`).join("") ||
    `<p class="muted libempty">${scenes.length ? "No steps yet. Press + Step: each step shows a scene for a while, then fades to the next." : "Save a scene first (Scenes tab): a playlist steps through scenes."}</p>`;
  const end = +$("#plend").value || 0;
  $("#plend").innerHTML = sceneOptions(end, "Stay on the last scene");
  $("#plover").hidden = !editPl;
  $("#plsave").textContent = editPl ? "Save as new" : "Save";
  $("#plsave").classList.toggle("primary", !editPl);
  $("#plsave").title = editPl ? "Save these steps as a separate new playlist, leaving the original as it was" : "Save this playlist on the controller";
  renderPlTotal();
}
function renderPlTotal() {
  const t = plSteps.reduce((a, s) => a + (+s.dur || 0), 0), rep = +$("#plrep").value || 0;
  $("#pltotal").textContent = plSteps.length ? `${plSteps.length} step${plSteps.length === 1 ? "" : "s"} · ${fmtDur(t)}${rep ? ` × ${rep}` : ", then loops"}` : "";
  $("#plendlbl").hidden = !rep;
}
$("#plrows").addEventListener("input", e => {
  const row = e.target.closest(".pl-row"); if (!row) return;
  const i = +row.dataset.i, k = e.target.dataset.k;
  if (k === "ps") plSteps[i].ps = +e.target.value; if (k === "dur") plSteps[i].dur = +e.target.value; if (k === "tr") plSteps[i].tr = +e.target.value;
  renderPlTotal();
});
$("#plrep").addEventListener("input", renderPlTotal);
$("#plrows").addEventListener("click", e => { if (e.target.dataset.k === "x") { plSteps.splice(+e.target.closest(".pl-row").dataset.i, 1); renderPlRows(); } });
function movePlStep(from, to) {
  if (to < 0 || to >= plSteps.length || from === to) return;
  const [s] = plSteps.splice(from, 1); plSteps.splice(to, 0, s); renderPlRows();
  $(`#plrows .pl-row[data-i="${to}"] .plgrip`)?.focus();
}
$("#plrows").addEventListener("keydown", e => {
  const row = e.target.closest(".pl-row"); if (!row || !(e.key === "ArrowUp" || e.key === "ArrowDown")) return;
  if (!e.altKey && !e.target.classList.contains("plgrip")) return;
  e.preventDefault(); const i = +row.dataset.i; movePlStep(i, i + (e.key === "ArrowUp" ? -1 : 1));
});
// drag a step by its grip: the row follows the pointer, the others make room; dropped where the gap is
$("#plrows").addEventListener("pointerdown", e => {
  const g = e.target.closest(".plgrip"); if (!g || e.button > 0) return;
  e.preventDefault();
  const box = $("#plrows"), row = g.closest(".pl-row"), from = +row.dataset.i, rows = [...box.children];
  const r0 = row.getBoundingClientRect(), y0 = e.clientY;
  const mids = rows.map(r => { const b = r.getBoundingClientRect(); return b.top + b.height / 2; });
  let to = from;
  row.classList.add("dragging"); box.classList.add("sorting");
  const move = ev => {
    const dy = ev.clientY - y0, y = r0.top + r0.height / 2 + dy;
    to = mids.filter((m, k) => k !== from && m < y).length;
    row.style.transform = `translateY(${dy}px)`;
    rows.forEach((r, k) => { if (k === from) return; const shift = k > from && k <= to ? -r0.height - 4 : k < from && k >= to ? r0.height + 4 : 0; r.style.transform = shift ? `translateY(${shift}px)` : ""; });
    // keep the dragged row in view in a scrolling dialog
    const body = libDlg.querySelector(".dlgbody"), bb = body.getBoundingClientRect();
    if (ev.clientY < bb.top + 30) body.scrollTop -= 8; else if (ev.clientY > bb.bottom - 30) body.scrollTop += 8;
  };
  const up = () => {
    removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
    rows.forEach(r => r.style.transform = ""); row.classList.remove("dragging"); box.classList.remove("sorting");
    if (to !== from) movePlStep(from, to);
  };
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
});
$("#pladd").onclick = () => { const ids = sceneIds(); if (!ids.length) return status("Save a scene first: a playlist steps through scenes", true); const last = plSteps[plSteps.length - 1]; plSteps.push({ ps: ids[(ids.indexOf(last?.ps) + 1) % ids.length], dur: last?.dur || 30, tr: last?.tr ?? 1 }); renderPlRows(); };
$("#plnew").onclick = () => startPlaylist(null);
$("#plback").onclick = $("#plcancel").onclick = () => leavePlaylist();
libDlg.addEventListener("cancel", e => { if (plEditing && plState() !== plBase && !confirm("Close without saving your changes to this playlist?")) e.preventDefault(); });
function plObj() {
  return { ps: plSteps.map(s => s.ps), dur: plSteps.map(s => Math.round(s.dur * 10)), transition: plSteps.map(s => Math.round(s.tr * 10)),
           repeat: Math.max(0, +$("#plrep").value || 0), r: $("#plshuf").checked, end: +$("#plend").value || 0 };
}
$("#plplay").onclick = async () => { if (!plSteps.length) return status("Add at least one step", true); try { await api("/json/state", { on: true, playlist: plObj() }); dirty = true; sentSnap = null; if (typeof renderSendState === "function") renderSendState(); status("Playing playlist"); } catch (e) { status(e.message, true); } };
// id 0 = a new slot. Saving leaves the editor (back to the list, the playlist highlighted).
async function savePl(id) {
  const name = $("#plname").value.trim(); if (!name) { $("#plname").focus(); return status("Give the playlist a name", true); }
  if (!plSteps.length) return status("Add at least one step", true);
  if (!presetsReady()) return;
  const obj = { n: name, on: true, playlist: plObj() }, f = $("#plfolder").value;
  const b = [$("#plsave"), $("#plover")]; b.forEach(x => x.disabled = true);
  try {
    id = await rewritePresets(file => {
      const slot = id || freeIn(file); if (!slot) throw new Error("no free preset slots left");
      file[slot] = obj; return slot;
    }, "Saving " + name);
  } finally { b.forEach(x => x.disabled = false); }
  updateStore(st => { if (f) st.inFolder.playlists[id] = f; else delete st.inFolder.playlists[id]; });
  status("Saved playlist " + name);
  plBase = plState(); setPlEditing(false); plFlash = id; renderPlaylists();
}
$("#plsave").onclick = () => savePl(0).catch(e => status("Couldn't save: " + e.message, true));
$("#plover").onclick = () => editPl && savePl(editPl).catch(e => status("Couldn't save: " + e.message, true));
const PL_ART = `<svg width="64" height="64" viewBox="0 0 16 16" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true"><path d="M2 3h9v1H2zM2 6h9v1H2zM2 9h6v1H2zM2 12h6v1H2zM11 9h1v5h-1zM12 9h2v1h-2zM9 12h2v2H9z"/></svg>`;
function renderPlaylists() {
  const el = $("#playlists"); if (!el) return;
  renderLibTabs();
  const ids = plIds(), none = !ids.length && !store.folders.playlists.length && !libQ;
  $("#plbar").hidden = none;
  if (none) {
    const scenes = sceneIds().length;
    el.innerHTML = `<div class="empty compact plempty"><div class="empty-art">${PL_ART}</div>
      <div class="empty-title">No playlists yet</div>
      <p class="empty-text">A playlist shows your scenes one after another on a timer, and keeps going with this page closed.${scenes ? "" : " Save a scene first, then come back here."}</p>
      <div class="empty-actions">${scenes ? `<button type="button" class="primary" data-pl="new">+ New playlist</button>` : `<button type="button" class="primary" data-open-lib="scenes">Go to Scenes</button>`}</div></div>`;
    return;
  }
  el.innerHTML = libHtml("playlists", ids.filter(i => libMatch(presets[i].n)), i => {
    const p = presets[i], pl = p.playlist || {}, n = (pl.ps || []).length, t = plSeconds(pl);
    return `<div class="row librow${i === plFlash ? " focus" : ""}" data-id="${i}">
    <span class="nm" data-act="edit" title="Change this playlist">${esc(p.n || "Playlist " + i)}</span>
    ${i === fxPlayingPl ? `<span class="playing" title="Playing on the lights now">Playing</span>` : ""}
    <span class="meta">${n} step${n === 1 ? "" : "s"} · ${fmtDur(t)}${pl.repeat ? ` × ${pl.repeat}` : ", loops"}${pl.r ? " · shuffled" : ""}</span>
    <span class="libacts">
      <button type="button" class="mini" data-act="play" title="Start this playlist on the lights">▶ Play</button>
      <button type="button" class="mini" data-act="edit" title="Change its steps and timing">Edit</button>
      <select class="mini mv" data-act="more" title="More" aria-label="More for ${esc(p.n || "playlist")}">
        <option value="" disabled selected>⋯</option>
        <option value="ren">Rename…</option>
        ${store.folders.playlists.filter(f => f !== folderOf("playlists", i)).map(f => `<option value="mv:${esc(f)}">Move to 📁 ${esc(f)}</option>`).join("")}
        ${folderOf("playlists", i) ? `<option value="mv:">Take out of “${esc(folderOf("playlists", i))}”</option>` : ""}
        <option value="newf">Move to a new folder…</option>
        <option value="del">Delete…</option>
      </select>
    </span></div>`;
  }, libQ ? "No playlists match." : "No playlists here yet.");
}
$("#playlists").addEventListener("toggle", e => folderToggle("playlists", e), true);
$("#plnewf").onclick = () => newFolder("playlists");
async function plAction(id, a) {
  const p = presets[id]; if (!p) return;
  if (a === "play") { await api("/json/state", { on: true, ps: id }); setPlaying(id); dirty = true; sentSnap = null; if (typeof renderSendState === "function") renderSendState(); status("Playing " + (p.n || id)); }
  if (a === "edit") startPlaylist(id);
  if (a === "ren") { const n = (prompt("Rename playlist:", p.n || "") || "").trim(); if (n && n !== p.n) { await rewritePresets(file => { if (file[id]) file[id].n = n; }, "Renaming " + (p.n || "playlist")); status("Renamed to " + n); } }
  if (a === "newf") newFolder("playlists", id);
  if (a.startsWith("mv:")) { const f = a.slice(3); updateStore(st => { if (f) st.inFolder.playlists[id] = f; else delete st.inFolder.playlists[id]; }); }
  if (a === "del") { if (!confirm(`Delete playlist “${p.n || id}”?`)) return; await rewritePresets(file => { delete file[id]; }, "Deleting " + (p.n || "playlist")); updateStore(st => { delete st.inFolder.playlists[id]; }); status("Deleted " + (p.n || "playlist")); }
}
$("#playlists").addEventListener("click", async e => {
  if (folderClick("playlists", e)) return;
  if (e.target.closest('[data-pl="new"]')) return startPlaylist(null);
  const b = e.target.closest("[data-act]"), row = e.target.closest(".row"); if (!b || !row || b.tagName === "SELECT") return;
  try { await plAction(+row.dataset.id, b.dataset.act); } catch (err) { status(err.message, true); }
});
$("#playlists").addEventListener("change", async e => {
  const s = e.target.closest('select[data-act="more"]'), row = e.target.closest(".row"); if (!s || !row) return;
  const v = s.value; s.value = ""; if (!v) return;
  try { await plAction(+row.dataset.id, v); } catch (err) { status(err.message, true); }
});

// ---------- effects ----------
let libFxSel = null;      // effect previewed at the top of the card
const effColsHtml = cs => `<span class="dcols">${(cs || []).map(c => `<i style="background:${c === "off" ? "#000" : c}"></i>`).join("")}</span>`;
function effRowMeta(e) {
  const mo = MOTIONS.find(m => m[0] === e.motion), n = e.frames?.length || genFrames(effFull(e)).length;
  const inst = installOf(e), gone = inst && Object.keys(presets).length && !presets[inst.pl];
  const used = (typeof L !== "undefined" ? L : []).filter(l => l.kind === "custom" && l.custom?.effectId === e.id).length;
  return [mo ? mo[1] : "", `${n} frames`, used ? `on ${used} layer${used === 1 ? "" : "s"}` : "",
    inst ? (gone ? `<span class="warn">missing on the controller</span>` : inst.pl === fxPlayingPl ? `<span class="playing">Playing by itself</span>` : "on the controller") : ""]
    .filter(Boolean).join(" · ");
}
function renderEffects() {
  const el = $("#efflist"); if (!el) return;
  const sel = typeof selectedLayers === "function" ? selectedLayers() : [];
  $("#effselnote").textContent = "";
  $("#effnote").textContent = SERVER_MODE
    ? "Custom effects are kept in the studio, not on the controller, so they don't use up its storage. Apply one to layers, or put it on the lights to play by itself (that stores its frames on the controller)."
    : "Custom effects are stored on this controller (open the studio from the server to keep them in the studio instead).";
  renderLibTabs();
  const list = libEffList().sort((a, b) => a.name.localeCompare(b.name));
  el.innerHTML = list.map(e => {
    const inst = installOf(e);
    return `<div class="row librow${libFxSel === e.id ? " focus" : ""}" data-eid="${esc(e.id)}">
      ${effColsHtml(e.colors)}
      <span class="nm" data-act="prev" title="Preview it at the top of this card">${esc(e.name)}</span>
      <span class="meta">${effRowMeta(e)}</span>
      <span class="libacts">
        <button class="mini primary" data-act="apply" title="Choose which layers play this effect">Apply…</button>
        <button class="mini" data-act="edit" title="Open it in the effect editor">Edit</button>
        <select class="mini mv" data-act="more" title="More" aria-label="More for ${esc(e.name)}">
          <option value="" disabled selected>⋯</option>
          <option value="play">${inst ? "▶ Play it by itself" : "▶ Put on the lights to play by itself"}</option>
          ${inst ? `<option value="update">Update it on the controller</option><option value="uninstall">Remove it from the controller</option>` : ""}
          ${SERVER_MODE ? `<option value="dup">Duplicate</option>` : ""}
          <option value="del">Delete…</option>
        </select>
      </span></div>`;
  }).join("") || `<p class="muted libempty">${SERVER_MODE && !effLibLoaded ? "Loading effects…" : libQ ? "No effects match." : "No custom effects yet. Press + New effect to make one."}</p>`;
  // effects still kept in the controller's studio file (made before the studio library)
  const leg = SERVER_MODE ? (store.effects || []).filter(x => libMatch(x.name)) : [];
  $("#effleg").innerHTML = leg.length ? `<div class="libbar"><span class="px-label">Older effects on this controller</span></div>
    <p class="muted libnote">Made before effects were kept in the studio. Move them to the library to apply them to layers; they keep playing on the controller as they do now.</p>
    <div class="list liblist">${leg.map(x => `<div class="row librow" data-pl="${x.pl}">
      ${effColsHtml(x.def?.colors)}<span class="nm">${esc(x.name)}</span>
      ${x.pl === fxPlayingPl ? `<span class="playing">Playing</span>` : ""}
      <span class="meta">${x.frames.length} frames${Object.keys(presets).length && !presets[x.pl] ? ` · <span class="warn">missing on the controller</span>` : ""}</span>
      <span class="libacts"><button class="mini" data-lact="play" title="Start it on the lights">▶ Play</button>
      <button class="mini primary" data-lact="move" title="Keep it in the studio's library (it stays on the controller too)">Move to library</button>
      <button class="mini danger" data-lact="del" title="Delete it and its frames from the controller">×</button></span></div>`).join("")}</div>` : "";
}
$("#effnew").onclick = () => {
  if (!eff.id && eff.edited && !confirm("Start a new effect? The unsaved one you were building will be cleared.")) return;
  eff = effDefault(); cacheSet("eff", null);
  const sel = typeof selectedLayers === "function" ? selectedLayers() : [];
  libDlg.close();
  openEffectEditor({ layerId: sel.length === 1 ? sel[0].id : null });
};
async function effAction(e, a) {
  if (a === "prev") { libFxSel = libFxSel === e.id ? null : e.id; renderEffects(); libFxPrevStart(); return; }
  if (a === "apply") { openApplyChooser(e); return; }
  if (a === "edit") { libDlg.close(); const sel = typeof selectedLayers === "function" ? selectedLayers() : []; openEffectEditor({ effectId: e.id, layerId: sel.length === 1 ? sel[0].id : null }); return; }
  if (a === "play") {
    const inst = installOf(e);
    if (inst && presets[inst.pl]) { await api("/json/state", { on: true, ps: inst.pl }); setPlaying(inst.pl); dirty = true; sentSnap = null; if (typeof renderSendState === "function") renderSendState(); status("Playing " + e.name + " on the lights"); }
    else { await installEffect(e); status(`${e.name} is on the controller and playing. It keeps running with this page closed, and shows up as a playlist in WLED's app`); }
    return;
  }
  if (a === "update") { await installEffect(effById(e.id) || e, { play: false }); status("Updated " + e.name + " on the controller"); return; }
  if (a === "uninstall") { if (!confirm(`Remove “${e.name}” from the controller? It stays in the studio's library.`)) return; await uninstallEffect(e); status("Removed " + e.name + " from the controller"); return; }
  if (a === "dup") { const d = await libSave({ ...effFull(e), id: null, updatedAt: null, name: (e.name + " copy").slice(0, 60), installs: {} }); libFxSel = d.id; status("Made " + d.name); renderEffects(); return; }
  if (a === "del") {
    const used = L.filter(l => l.kind === "custom" && l.custom?.effectId === e.id).length, inst = installOf(e);
    if (!confirm(`Delete effect “${e.name}”?${inst ? " It's also removed from this controller." : ""}${used ? ` ${used} layer${used === 1 ? "" : "s"} in your build use${used === 1 ? "s" : ""} it and will show still colors.` : ""}`)) return;
    if (inst) await uninstallEffect(e);
    if (SERVER_MODE && !e.legacy) await libDelete(e.id);
    if (libFxSel === e.id) libFxSel = null;
    if (eff.id === e.id) eff = effDefault();
    status("Deleted " + e.name);
  }
}
$("#efflist").addEventListener("click", async e => {
  const b = e.target.closest("[data-act]"), row = e.target.closest(".row"); if (!b || !row || b.tagName === "SELECT") return;
  const ent = effById(row.dataset.eid); if (!ent) return;
  try { await effAction(ent, b.dataset.act); } catch (err) { status(err.message, true); }
});
$("#efflist").addEventListener("change", async e => {
  const s = e.target.closest('select[data-act="more"]'), row = e.target.closest(".row"); if (!s || !row) return;
  const v = s.value; s.value = "";
  const ent = effById(row.dataset.eid); if (!ent || !v) return;
  try { await effAction(ent, v); } catch (err) { status(err.message, true); }
});
$("#effleg").addEventListener("click", async e => {
  const b = e.target.closest("[data-lact]"), row = e.target.closest(".row"); if (!b || !row) return;
  const x = (store.effects || []).find(y => y.pl === +row.dataset.pl); if (!x) return;
  try {
    if (b.dataset.lact === "play") { await api("/json/state", { on: true, ps: x.pl }); setPlaying(x.pl); dirty = true; sentSnap = null; if (typeof renderSendState === "function") renderSendState(); status("Playing " + x.name); }
    if (b.dataset.lact === "move") {
      const d = await libSave({ ...effDefault(), ...structuredClone(x.def || {}), id: null, name: x.name, installs: { [INSTALL_KEY()]: { pl: x.pl, frames: x.frames, at: new Date().toISOString() } } });
      updateStore(st => { st.effects = st.effects.filter(y => y.pl !== x.pl); });
      libFxSel = d.id; status(`Moved ${x.name} to the studio's library`);
    }
    if (b.dataset.lact === "del") {
      if (!confirm(`Delete effect “${x.name}” and its ${x.frames.length} frames from the controller?`)) return;
      await rewritePresets(file => { for (const id of [x.pl, ...x.frames]) delete file[id]; }, "Deleting " + x.name);
      updateStore(st => { st.effects = st.effects.filter(y => y.pl !== x.pl); });
      status("Deleted " + x.name);
    }
  } catch (err) { status(err.message, true); }
});
// ---- Apply…: pick which layers play the effect ----
// The build's layers, top-most first (the selected ones ticked), or a new
// layer for all the lights or for the bulbs selected on the drawing.
const applyDlg = (() => {
  const d = document.createElement("dialog");
  d.id = "applydlg"; d.className = "dlg applydlg"; d.setAttribute("aria-labelledby", "applytitle");
  d.innerHTML = `<div class="dlghead"><h2 id="applytitle">Apply effect</h2><span class="grow"></span><button type="button" class="mini" data-ap="close" title="Close (Esc)">✕</button></div>
    <div class="dlgbody">
      <div class="px-label aplabel" id="aplayhead">Your layers</div>
      <div id="aplayers" class="aplayers" role="group" aria-label="Layers"></div>
      <div class="px-label aplabel">Or a new layer</div>
      <div class="apnew">
        <button type="button" data-ap="newall" title="Add a layer on top that covers all the lights and plays this effect">＋ New layer · all lights</button>
        <button type="button" data-ap="newsel" title="Add a layer on top for the bulbs selected on the drawing">＋ New layer · <span data-apn></span></button>
      </div>
      <p class="muted apnote" id="apnote"></p>
    </div>
    <div class="apfoot"><button type="button" data-ap="close">Cancel</button><span class="grow"></span><button type="button" class="primary" data-ap="go" id="apgo">Apply</button></div>`;
  document.body.append(d);
  if (typeof dlgObserver !== "undefined") dlgObserver.observe(d, { attributes: true, attributeFilter: ["open"] });
  d.addEventListener("click", ev => {
    if (ev.target === d) return d.close();
    const b = ev.target.closest("[data-ap]"); if (!b) return;
    const a = b.dataset.ap, e = applyFor && effById(applyFor); if (a === "close" || !e) return d.close();
    if (a === "go") {
      const ids = [...d.querySelectorAll("#aplayers input:checked")].map(x => x.value);
      if (!ids.length) return;
      applyEffectToLayers(e.id, ids);
      if (typeof selectLayers === "function") selectLayers(ids, ids[0]);
      d.close(); libDlg.close();
      status(`${e.name} is on ${ids.length === 1 ? layerLabel(layerById(ids[0])) : ids.length + " layers"}. Send to lights to see it`);
    }
    if (a === "newall" || a === "newsel") {
      const leds = a === "newsel" ? stageSel() : [];
      if (a === "newsel" && !leds.length) return;
      const target = leds.length ? [{ k: "leds", ranges: typeof ledsToRanges === "function" ? ledsToRanges(leds) : leds.map(x => [x, x + 1]) }] : [];
      addLayer({ n: e.name, kind: "custom", custom: { effectId: e.id }, target }, { above: null });
      d.close(); libDlg.close();
      status(`New layer “${e.name}” plays it on ${leds.length ? leds.length + " bulb" + (leds.length === 1 ? "" : "s") : "all the lights"}. Send to lights to see it`);
      warnCustomCount();
    }
  });
  d.addEventListener("change", () => renderApplyFoot());
  return d;
})();
let applyFor = null;
const stageSel = () => { try { return window.studioStage?.selection?.() || []; } catch { return []; } };
function warnCustomCount() {
  const n = L.filter(l => l.on && l.kind === "custom").length;
  if (n > 1) status(`${n} layers now play custom effects. Only one can play on the lights at a time, so the build won't send until just one is on`, true);
}
function renderApplyFoot() {
  const n = applyDlg.querySelectorAll("#aplayers input:checked").length, go = applyDlg.querySelector("#apgo");
  go.disabled = !n; go.textContent = n ? `Apply to ${n} layer${n === 1 ? "" : "s"}` : "Apply";
  const others = L.filter(l => l.on && l.kind === "custom" && l.custom?.effectId !== applyFor && ![...applyDlg.querySelectorAll("#aplayers input:checked")].some(x => x.value === l.id)).length;
  applyDlg.querySelector("#apnote").textContent = others ? "Only one custom effect can play on the lights at a time: other layers already play one." : "";
}
function openApplyChooser(e) {
  applyFor = e.id;
  const d = applyDlg, sel = new Set(typeof selIds !== "undefined" ? [...selIds] : []);
  d.querySelector("#applytitle").textContent = `Apply “${e.name}”`;
  const rows = L.map((l, i) => ({ l, i })).reverse();
  const sw = l => typeof swatchCss === "function" ? swatchCss(l) : hex(l.col?.[0] || [0, 0, 0]);
  const what = l => l.kind === "custom" ? (l.custom?.effectId === e.id ? "plays this effect" : "custom effect") : l.kind === "paint" ? "paint" : l.kind === "pattern" ? "pattern" : fxName(l.fx);
  d.querySelector("#aplayhead").hidden = !rows.length;
  d.querySelector("#aplayers").innerHTML = rows.map(({ l, i }) => `<label class="aprow${l.on ? "" : " off"}">
      <input type="checkbox" value="${esc(l.id)}"${sel.has(l.id) ? " checked" : ""}>
      <span class="lsw" style="background:${sw(l)}"></span>
      <span class="nm">${esc(layerLabel(l))}</span>
      <span class="meta">${esc(what(l))}${l.on ? "" : " · off"}</span></label>`).join("");
  const bulbs = stageSel().length, nb = d.querySelector('[data-ap="newsel"]');
  nb.hidden = !bulbs; d.querySelector("[data-apn]").textContent = `${bulbs} selected bulb${bulbs === 1 ? "" : "s"}`;
  renderApplyFoot();
  d.showModal();
  (d.querySelector("#aplayers input:checked") || d.querySelector("#aplayers input") || d.querySelector('[data-ap="newall"]')).focus();
}

/** Save the current build as a new scene (used by the "Save it as a scene?" card after Send). Resolves to the preset id. */
async function saveCurrentAsScene(name, folder) {
  name = String(name || "").trim().slice(0, 60); if (!name) throw new Error("the scene needs a name");
  if (!presetsOk) await loadPresets();
  if (!presetsOk) throw new Error("couldn't read the controller's presets");
  const id = await saveScene(0, name);
  if (folder && store.folders.scenes.includes(folder)) updateStore(st => { st.inFolder.scenes[id] = folder; });
  return id;
}

// preview strip at the top of the Effects tab (the picked effect, on the length of the lights)
let libFxRaf = 0, libFxT0 = 0, libFxLast = 0;
function libFxPrevStart() {
  if (libFxRaf || !libDlg.open) return;
  libFxT0 = performance.now();
  const tick = ts => {
    libFxRaf = 0;
    if (!libDlg.open || libDlg.querySelector('[data-libpane="effects"]').hidden) return;
    libFxRaf = requestAnimationFrame(tick);
    if (ts - libFxLast < 33) return;                // ~30 fps, like the other previews
    libFxLast = ts;
    const src = libFxSel && effById(libFxSel), cv = $("#cvLibFx");
    cv.hidden = !src; if (!src) return;
    const e = customEffCached({ custom: { effectId: src.id } }) || effFull(src), n = Math.max(30, Math.min(COUNT || 150, 300)), P = e.block + e.gap;
    const mix = effMixer(e, (performance.now() - libFxT0) / 1000)[2];
    const [ctx, W] = sizeCanvas(cv, 22), px = W / n;
    ctx.fillStyle = tok("strip"); ctx.fillRect(0, 0, W, 22);
    for (let p = 0; p < n; p++) { const c = gam(mix(p % P)); if (c) { ctx.fillStyle = `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`; ctx.fillRect(p * px, 0, Math.max(px - (px > 3 ? 1 : 0), 1), 22); } }
  };
  libFxRaf = requestAnimationFrame(tick);
}
function libFxPrevStop() { if (libFxRaf) cancelAnimationFrame(libFxRaf); libFxRaf = 0; }

setLibTab(ui.libTab || "scenes");
