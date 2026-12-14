// Glowsmith — studio page: color sets and the pattern editor (a layer's
// "Pattern" look, shown in the layer editor). Classic script: the studio files
// share one global scope and load in order (see studio.html).
"use strict";
// Ready-made color sets for the pattern builder, grouped for the dropdown.
// "Off" can't be a color (black LEDs are just dark); use Quick fill's gaps
// for black. Only "Everyday" is built in: the holiday and team groups come
// from the catalog (js/colorsets/) for the holidays and teams chosen in setup /
// Settings → Color sets (settings.colorSets), loaded after the first paint by
// loadColorSets() below. Order: Everyday, holidays with the next one first,
// Teams, then ★ My sets.
const SETS = {
  "Everyday": {
    "Rainbow": ["#ff0000", "#ff8000", "#ffff00", "#00ff00", "#0060ff", "#8000ff"],
    "Warm white": ["#ffb060", "#ff9a40"],
    "Cool white": ["#ffffff", "#c8dcff"],
    "Pastel": ["#ff9ad5", "#9ad0ff", "#b8ffb0", "#fff3a0"],
    "Sunset": ["#ff2a00", "#ff6a00", "#ff0060", "#a000ff"],
    "Ocean": ["#0030ff", "#00a0ff", "#00ffd0", "#0000a0"],
    "Forest": ["#00a000", "#40ff20", "#806000"],
    "Fire": ["#ff2000", "#ff6000", "#ffa000", "#ff0000"],
    "Ice": ["#ffffff", "#80d0ff", "#0060ff"],
    "Neon": ["#ff00a0", "#00ffff", "#a0ff00", "#ff6000"],
    "Northern lights": ["#00ff60", "#00c0a0", "#6000ff", "#a000ff"],
  },
};
let setsLoaded = false;
// The holidays and teams picked in setup (the server's settings.colorSets; the US
// holidays when it has none, or in direct ?host= mode without the server).
function loadColorSets() {
  const pick = SERVER_MODE ? fetch("/api/settings", { headers: { Accept: "application/json" } }).then(r => r.ok ? r.json() : null).then(s => s && s.colorSets).catch(() => null) : Promise.resolve(null);
  return Promise.all([import(new URL("js/colorsets/index.js", location.href).href), pick]).then(([cat, cs]) => {
    for (const [g, sets] of cat.studioGroups(cs, new Date())) SETS[g] = sets;
    setsLoaded = true;
    if (!SETS[setGroup] && setGroup !== "★ My sets") setGroup = Object.keys(SETS)[1] || "Everyday";
    renderSetGroups(); renderSetList();
  }).catch(e => { setsLoaded = true; console.warn("color sets:", e); renderSetList(); });
}
setTimeout(loadColorSets, 0);

// ---- color-set picker: groups on the left, that group's sets on the right ----
// Opened from the Look section's 🎨 Color sets button, for every kind of look:
//   Pattern  the pattern is redrawn with the set's colors (Quick fill numbers)
//   Effect   the set fills the effect's color slots (and stays on the layer as
//            l.cset, so a new effect gets the same colors and the color pickers
//            offer the set as a quick palette)
//   Paint    the set becomes the quick brush colors
//   Custom   opens the custom effect editor with the set's colors
// Effects that draw from a palette also get a "WLED palettes" group: WLED's
// built-in palettes, with previews (this replaced the Palette dropdown).
// "★ My sets" are your own (shared, in the studio file). The chosen group is
// remembered in this browser. The same catalog is used by the custom effect
// editor (custom-effects.js renders its own #esetgroups / #esetlist with these helpers).
let setGroup = ui.setGroup || "Everyday", setPicked = null;
const phoneMQ = matchMedia("(max-width:760px)");
const WLED_PALS = "WLED palettes";
const groupSets = g => g === "★ My sets" ? Object.fromEntries(store.mySets.map(x => [x.name, x.colors])) : (SETS[g] || {});
const strip = cs => `<span class="strip">${cs.map(c => `<i style="background:${c}"></i>`).join("")}</span>`;
// the selected layers use a palette somewhere (an effect with a palette, also a pattern's effect)
const selUsesPalette = () => { const sel = typeof edSel === "function" ? edSel() : []; return sel.some(l => kindOf(l) !== "paint" && kindOf(l) !== "custom" && meta(l.fx).pal); };
const groupsHtml = (withPal = false) => [...Object.keys(SETS), "★ My sets", ...(withPal ? [WLED_PALS] : [])].map(g => `<button class="gi${g === setGroup ? " sel" : ""}${g === WLED_PALS ? " palg" : ""}" type="button" data-g="${esc(g)}" title="${g === WLED_PALS ? "WLED's built-in palettes: ready-made gradients the effect draws its colors from" : `Show the ${esc(g)} color sets`}">${esc(g)}<span class="n">${g === WLED_PALS ? palList().length : Object.keys(groupSets(g)).length}</span></button>`).join("");
// ★ on any set keeps it under "★ My sets" (store.mySets: { name, colors }); ★ again takes it out
const sameCols = (a, b) => a.length === b.length && a.every((c, i) => String(c).toLowerCase() === String(b[i]).toLowerCase());
const isStarred = cs => store.mySets.some(x => sameCols(x.colors, cs));
function setsHtml(isSel, emptyMine) {
  const sets = groupSets(setGroup), mine = setGroup === "★ My sets";
  return Object.entries(sets).map(([n, cs]) => { const on = isStarred(cs);
    return `<div class="si${isSel(n, cs) ? " sel" : ""}" role="button" tabindex="0" data-set="${esc(n)}" title="Use these colors: ${esc(n)}">${strip(cs)}<span class="nm">${esc(n)}</span><button type="button" class="star sstar${on ? " on" : ""}" data-starset="${esc(n)}" aria-pressed="${on}" title="${on ? "Remove from ★ My sets" : "Add to ★ My sets"}" aria-label="${on ? "Unstar" : "Star"} ${esc(n)}">${on ? "★" : "☆"}</button></div>`; }).join("") ||
    `<p class="muted" style="padding:6px">${mine ? emptyMine : setsLoaded ? "No sets." : "Loading color sets…"}</p>`;
}
// a ★ click in a set list (this picker or the custom effect editor's) → true if handled
function starSetClick(e) {
  const st = e.target.closest("[data-starset]"); if (!st) return false;
  e.stopPropagation();
  const n = st.dataset.starset, cs = groupSets(setGroup)[n]; if (!cs) return true;
  if (isStarred(cs)) updateStore(x => { x.mySets = x.mySets.filter(m => !sameCols(m.colors, cs)); });
  else updateStore(x => { let name = n; if (x.mySets.some(m => m.name === name)) name = `${n} (${setGroup})`; x.mySets.push({ name, colors: cs.slice() }); });
  return true;
}
// WLED's palettes in its own order (Default first, then the ones made from your colors, then the gradients)
const palList = () => PAL.map((n, i) => [n, i]).filter(([n]) => n && n !== "-");
const palMine = i => /^\* (Color|Colors)/.test(PAL[i] || "");
function palHtml() {
  const f = edSel()[0]; if (!f) return "";
  const cur = same(edSel(), l => l.pal) ? f.pal : -1;
  const row = ([n, i]) => {
    let css = null; try { css = WledSim.paletteCss({ ...f, pal: i }); } catch {}
    if (i === 0) { const dp = fxDefaultPal(f.fx); try { css = dp ? WledSim.paletteCss({ ...f, pal: dp }) : null; } catch {} if (!css) css = `linear-gradient(90deg,${f.col.map(hex).join(",")})`; }
    const tip = i === 0 ? "Default: what WLED gives this effect (often the layer's own colors)" : palMine(i) ? "Made from this layer's color slots" : "A ready-made WLED gradient";
    return `<button class="si${i === cur ? " sel" : ""}" type="button" data-pal="${i}" title="${esc(tip)}"><span class="strip pstrip${css ? "" : " loading"}" style="${css ? "background:" + css : ""}"></span><span class="nm">${esc(n)}</span>${palMine(i) ? `<span class="tag mine" title="Made from your colors">yours</span>` : ""}</button>`;
  };
  const all = palList();
  return `<div class="palsec">From your colors</div>${all.filter(([, i]) => i === 0 || palMine(i)).map(row).join("")}
    <div class="palsec">Gradients</div>${all.filter(([, i]) => i > 0 && !palMine(i)).map(row).join("")}
    ${simPalx ? "" : `<p class="muted" style="padding:6px">Loading palette previews…</p>`}`;
}
function renderSetGroups() { const el = $("#setgroups"); if (el) el.innerHTML = groupsHtml(selUsesPalette()); }
// the colors the selection is using now (to mark the matching set, and for Save current as my set…)
function curColors() {
  const f = typeof edSel === "function" ? edSel()[0] : null; if (!f) return null;
  const k = kindOf(f);
  if (k === "pattern") return f.pattern?.colors || null;
  if (k === "paint") return f.cset?.colors || (typeof paintColors === "function" ? paintColors(f) : null);
  if (k === "custom") return (customEffect(f)?.colors || []).filter(c => c && c !== "off");
  return f.cset?.colors || f.col.filter((c, i) => i === 0 || !isBlack(c)).map(hex);
}
function renderSetList() {
  const el = $("#setlist"); if (!el) return;
  if (setGroup === WLED_PALS) { if (selUsesPalette()) { el.innerHTML = palHtml(); return; } setGroup = "Everyday"; renderSetGroups(); }
  const f = typeof edSel === "function" ? edSel()[0] : null, cur = curColors();
  el.innerHTML = setsHtml((n, cs) => setPicked === setGroup + "|" + n || (f?.cset?.name === n && kindOf(f) !== "pattern") ||
      (!!cur && cs.length === cur.length && cs.every((c, i) => c.toLowerCase() === String(cur[i]).toLowerCase())),
    "No starred sets yet. Tap ☆ on any set to keep it here.");
}
function renderSetsHint() {
  const el = $("#psethint"); if (!el) return;
  const kinds = new Set(edSel().map(kindOf)), k = kinds.size === 1 ? [...kinds][0] : "mixed";
  el.textContent = setGroup === WLED_PALS ? "Pick a palette: the effect draws its colors from it. The ones marked “yours” are made from the layer's colors."
    : { pattern: "Pick a set: the pattern is redrawn with its colors, using the Quick fill numbers.",
        effect: "Pick a set: its colors go into the effect's color slots. They stay with the layer, so other effects you try use them too.",
        paint: "Pick a set: painted bulbs take its colors, and it becomes your quick paint colors.",
        custom: "Pick a set: the custom effect editor opens with its colors, ready to save.",
        mixed: "Pick a set: each selected layer uses its colors in its own way." }[k];
}
function pickGroup(e) {
  const b = e.target.closest("[data-g]"); if (!b) return;
  setGroup = ui.setGroup = b.dataset.g; saveUi(); renderSetGroups(); renderSetList(); renderSetsHint();
}
// How many color slots an effect fills from a set (palette effects: all three, for the "* Colors" palettes)
function csetSlotCount(fx) {
  if (colorMode(fx) === "palette") return 3;
  const cs = meta(fx).colors; let n = 0; cs.forEach((c, i) => { if (c) n = i + 1; });
  return clamp(n, 1, 3);
}
// An effect with fewer color slots than the set, that draws from a palette (e.g. Colorwaves: one
// slot): fill all three and use the palette made from them, so more of the set shows
const csetViaPal = (fx, n) => colorMode(fx) === "palette" || (meta(fx).pal && csetSlotCount(fx) < Math.min(3, n));
// how many of a set's colors an effect layer shows (0: the effect has built-in colors)
function csetShown(l, n = l.cset?.colors.length || 0) {
  if (colorMode(l.fx) === "fixed") return 0;
  return csetViaPal(l.fx, n) ? 3 : csetSlotCount(l.fx);
}
// Several effect layers with one set: each takes the next colors of the set, in strip order
// (l.cset.at), so a set with more colors than one effect shows is spread over the layers
// instead of every layer showing just its first colors (6 Solid layers + Rainbow: one color each).
function spreadSet(layers) {
  const first = l => { const rs = typeof resolveTarget === "function" ? resolveTarget(l, typeof LIGHTS === "undefined" ? null : LIGHTS, COUNT) : []; return rs.length ? rs[0][0] : Infinity; };
  const fx = layers.filter(l => l.cset && kindOf(l) === "effect").sort((a, b) => first(a) - first(b));
  if (fx.length < 2) return [];      // one layer keeps its place in the set (a new effect on it doesn't change its colors)
  let k = 0; const moved = [];
  for (const l of fx) {
    const n = l.cset.colors.length, shown = csetShown(l, n), was = l.cset.at || 0;
    if (shown && n > shown) { l.cset.at = k % n; k += shown; if (!l.cset.at) delete l.cset.at; }
    else delete l.cset.at;
    if ((l.cset.at || 0) !== was) moved.push(l);
  }
  return moved;      // the layers whose start in the set changed
}
// an effect layer takes its color set: slots filled, and a palette that shows them
function csetToEffect(l) {
  if (!l.cset || colorMode(l.fx) === "fixed") return;
  const viaPal = csetViaPal(l.fx, l.cset.colors.length);
  l.col = csetSlots(l.cset.colors, viaPal ? 3 : csetSlotCount(l.fx), l.col, l.cset.at || 0);
  if (viaPal) { const p = myColorsPal(l); if (p > 0) l.pal = p; }
  else if (l.pal && !MYPALS().includes(l.pal)) l.pal = 0;          // Default: the effect uses the layer's colors
  else if (MYPALS().includes(l.pal)) { const p = myColorsPal(l); if (p > 0) l.pal = p; }
}
// a paint layer takes a set: each color it's painted with becomes the next color of the set
// (in the order they first appear along the strip)
function csetToPaint(l, cs) {
  const pm = l.paint || {}, keys = Object.keys(pm).map(Number).sort((a, b) => a - b), order = [];
  for (const k of keys) { const h = String(pm[k]).toLowerCase(); if (!order.includes(h)) order.push(h); }
  if (!order.length) return;
  const to = new Map(order.map((h, i) => [h, cs[i % cs.length].replace(/^#/, "").toLowerCase()]));
  const out = {}; for (const k of keys) out[k] = to.get(String(pm[k]).toLowerCase());
  l.paint = out;
}
// Use a color set on the selected layers (each in the way its kind of look uses colors)
function applySet(name, cs) {
  const sel = edSel(); if (!sel.length) return;
  const kinds = new Set(sel.map(kindOf));
  if (kinds.size === 1 && kinds.has("custom")) {
    closeSets(true);
    edEdit(forSel(l => { l.cset = { name, colors: cs.slice() }; }), { merge: false });
    if (!isFn("openEffectEditor")) return status("The custom effect editor isn't available", true);
    openEffectEditor({ effectId: sel[0].custom?.effectId, layerId: sel[0].id, use: true });
    if (typeof okToRedraw === "function" && !okToRedraw(`Using the “${name}” colors`)) return;
    eff.colors = cs.slice(); effPaint = 0; eff.edited = false; effChanged();
    status(`Using the ${name} colors: save the effect to keep them`);
    return;
  }
  ED.patPaint = 0;
  edEdit(() => {
    const ls = edSel();
    for (const l of ls) {
      l.cset = { name, colors: cs.slice() };
      const k = kindOf(l);
      if (k === "pattern") l.pattern = { colors: cs.slice(), cells: quickCells(cs.length) };
      else if (k === "paint") csetToPaint(l, cs);
    }
    spreadSet(ls);
    for (const l of ls) if (kindOf(l) === "effect") csetToEffect(l);
  }, { merge: false, rerender: true });
  if (kinds.has("paint")) setBrush(cs[0].slice(1));
  const fixed = sel.filter(l => kindOf(l) === "effect" && colorMode(l.fx) === "fixed").length, custom = sel.filter(l => kindOf(l) === "custom").length;
  const notes = [];
  if (fixed) notes.push(`${fixed === sel.length ? "this effect has" : fixed === 1 ? "1 effect has" : fixed + " effects have"} built-in colors, so the set shows when you pick another effect`);
  if (custom) notes.push(`${custom === 1 ? "1 custom effect keeps" : custom + " custom effects keep"} its own colors: edit ${custom === 1 ? "it" : "them"} to change those`);
  status(`Using the ${name} colors` + (notes.length ? ` (${notes.join("; ")})` : ""));
}
$("#setgroups").addEventListener("click", pickGroup);
$("#setlist").addEventListener("keydown", e => { if ((e.key === "Enter" || e.key === " ") && e.target.matches?.("[data-set]")) { e.preventDefault(); e.target.click(); } });
$("#setlist").addEventListener("click", e => {
  if (starSetClick(e)) return;
  const pb = e.target.closest("[data-pal]");
  if (pb) { const i = +pb.dataset.pal; edEdit(forSel(l => { if (kindOf(l) !== "paint" && kindOf(l) !== "custom") l.pal = i; }), { merge: false, rerender: true }); renderSetList(); renderPicked(PAL[i] || "palette"); return; }
  const b = e.target.closest("[data-set]"); if (!b) return;
  const cs = groupSets(setGroup)[b.dataset.set]; if (!cs) return;
  setPicked = setGroup + "|" + b.dataset.set;
  applySet(b.dataset.set, cs);
  if ($("#psetdlg").open) { renderSetList(); renderPicked(b.dataset.set, cs); }
});
// Picks apply right away (you see them on the drawing). Done keeps them; Cancel, ✕, Esc or a
// click outside put the selected layers back the way they were when the picker opened.
let setsBefore = null;          // [layer clone] of the selected layers at open
function renderPicked(name, cs) {
  const el = $("#psetpicked"); if (!el) return;
  el.innerHTML = name ? `${cs ? strip(cs) : ""}<span>Using <b>${esc(name)}</b></span>` : "Tap a set to try it on the layer";
  el.classList.toggle("muted", !name);
}
function closeSets(keep) {
  const d = $("#psetdlg"); if (!d.open) return;
  const before = setsBefore; setsBefore = null;
  d.close();
  if (keep || !before) return;
  const changed = before.some(b => { const l = layerById(b.id); return l && JSON.stringify(l) !== JSON.stringify(b); });
  if (changed) { edit(() => { for (const b of before) { const l = layerById(b.id); if (l) Object.assign(l, structuredClone(b)); } }, { merge: false }); status("Color sets: no changes"); }
}
$("#psetclose").onclick = () => closeSets(false);
$("#psetcancel").onclick = () => closeSets(false);
$("#psetdone").onclick = () => closeSets(true);
$("#psetdlg").addEventListener("cancel", e => { e.preventDefault(); closeSets(false); });     // Esc
$("#psetdlg").addEventListener("click", e => { if (e.target.id === "psetdlg") closeSets(false); });
// group: open on this group (e.g. WLED_PALS from the effect's Palette button)
function openSets(group) {
  if (!edSel().length) return;
  if (group) setGroup = group;
  else if (setGroup === WLED_PALS && !selUsesPalette()) setGroup = "Everyday";
  setPicked = null;
  const sel = edSel();
  if (!$("#psetdlg").open) setsBefore = sel.map(l => structuredClone(l));
  renderPicked(null);
  $("#psettitle").textContent = group === WLED_PALS ? "Palettes" : "Color sets" + (sel.length > 1 ? ` · ${sel.length} layers` : ` · ${lname(sel[0])}`);
  renderSetGroups(); renderSetList(); renderSetsHint();
  if (!$("#psetdlg").open) $("#psetdlg").showModal();
  $("#setgroups .gi.sel")?.scrollIntoView({ block: "nearest", inline: "center" });
  $("#setlist .si.sel")?.scrollIntoView({ block: "nearest" });
}

// ---------- the pattern editor (layer kind "pattern") ----------
// A pattern is one repeat of cells, each a color index or -1 (off), repeated
// along everything the layer covers (each piece starting with the first cell).
// Each run of same-colored cells becomes one WLED segment (model.js), so a
// 3-color pattern over 2 pieces uses 6 segments. Changes apply to every
// selected pattern layer.
const ERASER = `<svg viewBox="0 0 12 12" width="22" height="22" shape-rendering="crispEdges" aria-hidden="true">
  <rect x="5" y="1" width="2" height="1" fill="#ffd0e0"/><rect x="4" y="2" width="4" height="1" fill="#ff8fb4"/><rect x="3" y="3" width="5" height="1" fill="#ff8fb4"/>
  <rect x="8" y="2" width="1" height="2" fill="#d05a85"/><rect x="2" y="4" width="5" height="1" fill="#ff8fb4"/><rect x="7" y="4" width="1" height="1" fill="#d05a85"/>
  <rect x="1" y="5" width="4" height="1" fill="#f2f4f8"/><rect x="5" y="5" width="2" height="1" fill="#d05a85"/><rect x="1" y="6" width="3" height="1" fill="#f2f4f8"/>
  <rect x="4" y="6" width="2" height="1" fill="#a8b0bc"/><rect x="1" y="7" width="2" height="1" fill="#f2f4f8"/><rect x="3" y="7" width="2" height="1" fill="#a8b0bc"/>
  <rect x="2" y="8" width="2" height="1" fill="#a8b0bc"/><rect x="1" y="10" width="10" height="1" fill="#5a6478"/></svg>`;
function patCur() { const f = typeof edSel === "function" ? edSel()[0] : null; return f && f.pattern ? f.pattern : null; }
function patSet(p, rerender) {
  edEdit(forSel(l => { if (kindOf(l) === "pattern") l.pattern = structuredClone(p); }), { rerender: !!rerender, merge: !rerender });
  if (!rerender) { renderPatCells(); renderPatInfo(); }
}
const qw = () => clamp(+ui.qw || 1, 1, 32), qg = () => clamp(+ui.qg || 0, 0, 32);
function quickCells(n, w = qw(), g = qg()) { return Array.from({ length: n }, (_, i) => Array(w).fill(i).concat(Array(g).fill(-1))).flat().slice(0, 64); }
function patternHtml(sel) {
  const p = sel[0].pattern || { colors: ["#ff0000"], cells: [0] }, mixed = !same(sel, l => l.pattern);
  if (ED.patPaint >= p.colors.length) ED.patPaint = p.colors.length - 1;
  return `<div class="pat">
    ${mixed ? `<p class="cnote">These layers have different patterns. Changing it here gives all of them this one.</p>` : ""}
    <div class="pat-paints" title="Your pattern's colors: tap one to paint with it, tap it again to change it">
      ${p.colors.map((c, i) => `<div class="pw"><button class="paint${i === ED.patPaint ? " sel" : ""}" type="button" data-pp="${i}" style="background:${c}" title="${i === ED.patPaint ? "Painting with this color: tap again to change it" : "Paint with this color"}"></button>${i === ED.patPaint ? `<input type="color" class="pick" data-ppick="1" value="${c}" title="Change this color (its boxes change too)">` : ""}${p.colors.length > 1 ? `<span class="px" data-pdel="${i}" title="Remove this color (its boxes turn off)">×</span>` : ""}</div>`).join("")}
      <div class="pw"><button class="paint add" type="button" data-paddc="1" title="Add a color">+</button></div>
      <span class="pat-sep"></span>
      <div class="pw"><button class="paint offc${ED.patPaint === -1 ? " sel" : ""}" type="button" data-pp="-1" title="Eraser: paint boxes off (dark)">${ERASER}</button></div>
    </div>
    <div class="cells-wrap"><div class="cells" id="patcells"></div></div>
    <div class="inl pat-len"><button class="mini" type="button" data-plen="-1" title="One LED shorter" aria-label="Shorter">−</button><input type="number" data-pk="len" data-fkey="plen" min="1" max="64" value="${p.cells.length}" aria-label="LEDs in one repeat"><button class="mini" type="button" data-plen="1" title="One LED longer" aria-label="Longer">+</button><span class="muted">LEDs per repeat</span><span class="grow"></span><span class="muted" id="patinfo"></span></div>
    <div class="qfill" title="Redraw the boxes: every color in order, this many LEDs each, with this many off between colors">
      <div class="qhead">Quick fill</div>
      <div class="stepper"><span class="sl1">Each color</span><button type="button" data-pq="qw" data-d="-1" aria-label="Fewer">−</button><input type="number" data-pqv="qw" min="1" max="32" value="${qw()}" aria-label="LEDs per color"><button type="button" data-pq="qw" data-d="1" aria-label="More">+</button><span class="sl2">LEDs</span></div>
      <div class="stepper"><span class="sl1">Then off</span><button type="button" data-pq="qg" data-d="-1" aria-label="Fewer">−</button><input type="number" data-pqv="qg" min="0" max="32" value="${qg()}" aria-label="Dark LEDs between colors"><button type="button" data-pq="qg" data-d="1" aria-label="More">+</button><span class="sl2">LEDs</span></div>
    </div>
    <div class="f"><label title="Your favorite colors: tap one to add it to the pattern">Favorites</label><div class="favs edfavs" data-favmode="pattern"></div></div>
  </div>`;
}
function renderPatCells() {
  const el = $("#patcells"), p = patCur(); if (!el || !p) return;
  el.innerHTML = p.cells.map((c, i) => `<div class="cell${c < 0 ? " offc" : ""}" data-c="${i}" style="${c >= 0 ? "background:" + (p.colors[c] || "#000") : ""}" title="LED ${i + 1} of the repeat: click or drag to paint">${i % 5 === 0 || i === p.cells.length - 1 ? `<span>${i + 1}</span>` : ""}</div>`).join("");
  renderPatInfo();
}
function renderPatInfo() {
  const el = $("#patinfo"), p = patCur(); if (!el || !p) return;
  const lit = p.cells.filter(c => c >= 0).length;
  el.textContent = `${lit} lit, ${p.cells.length - lit} off`;
}
function patAddColor(c) {
  const p = structuredClone(patCur()); if (!p) return;
  p.colors.push(c); ED.patPaint = p.colors.length - 1; patSet(p, true);
}
let patPainting = false;
function patPaintCell(el) {
  const p = patCur(); if (!p) return;
  const i = +el.dataset.c, v = ED.patPaint < p.colors.length ? ED.patPaint : -1; if (p.cells[i] === v) return;
  const np = structuredClone(p); np.cells[i] = v; patSet(np, false);
}
const edEl = $("#editor");
edEl.addEventListener("pointerdown", e => { const el = e.target.closest("#patcells .cell"); if (!el) return; patPainting = true; e.preventDefault(); patPaintCell(el); });
edEl.addEventListener("pointermove", e => {
  if (!patPainting) return;
  const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.("#patcells .cell"); if (el) patPaintCell(el);
});
addEventListener("pointerup", () => { if (patPainting) { patPainting = false; renderAll(); } });
edEl.addEventListener("click", e => {
  const p = patCur(); if (!p || !e.target.closest(".pat")) return;
  const del = e.target.closest("[data-pdel]");
  if (del) {
    const k = +del.dataset.pdel, np = { colors: p.colors.filter((_, i) => i !== k), cells: p.cells.map(c => c === k ? -1 : c > k ? c - 1 : c) };
    ED.patPaint = ED.patPaint === k ? Math.min(k, np.colors.length - 1) : ED.patPaint > k ? ED.patPaint - 1 : ED.patPaint;
    return patSet(np, true);
  }
  if (e.target.closest("[data-paddc]")) {
    patAddColor("#ffffff");
    const pk = $("#editor .pick"); try { pk.showPicker(); } catch { pk?.click(); }
    return;
  }
  const pp = e.target.closest("[data-pp]"); if (pp) { ED.patPaint = +pp.dataset.pp; return renderEditor(); }
  const pl = e.target.closest("[data-plen]"); if (pl) return patLen(p.cells.length + +pl.dataset.plen);
  const pq = e.target.closest("[data-pq]");
  if (pq) { const k = pq.dataset.pq, el = $(`#editor [data-pqv="${k}"]`); ui[k] = clamp((+el.value || 0) + +pq.dataset.d, +el.min, +el.max); el.value = ui[k]; saveUi(); return patSet({ colors: p.colors, cells: quickCells(p.colors.length) }, false); }
});
edEl.addEventListener("input", e => {
  const p = patCur(); if (!p) return;
  if (e.target.dataset.ppick) { const np = structuredClone(p); np.colors[ED.patPaint] = e.target.value; e.target.previousElementSibling.style.background = e.target.value; return patSet(np, false); }
  const q = e.target.dataset.pqv;
  if (q) { if (e.target.value === "") return; ui[q] = clamp(+e.target.value, +e.target.min, +e.target.max); saveUi(); return patSet({ colors: p.colors, cells: quickCells(p.colors.length) }, false); }
});
edEl.addEventListener("change", e => {
  if (e.target.dataset.pk === "len") return patLen(+e.target.value);
  if (e.target.dataset.ppick) renderAll();
});
function patLen(n) {
  const p = patCur(); if (!p) return;
  n = clamp(n | 0, 1, 64);
  const cells = n > p.cells.length ? p.cells.concat(Array(n - p.cells.length).fill(-1)) : p.cells.slice(0, n);
  patSet({ colors: p.colors, cells }, true);
}
