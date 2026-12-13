// Color-set pickers: which holidays and which sports teams get color sets in the
// studio. Used by the setup wizard (setup.html) and Settings → Color sets.
// Styles: css/setup.css (.csp-*).
//
//   import { holidayPicker, teamPicker, saveColorSets } from "./colorset-picker.js";
//   const hp = holidayPicker(el, { selected: ["christmas", ...], onChange: ids => … });
//   hp.get() → ids   hp.set(ids)
//   const tp = teamPicker(el, { selected: ["nfl-den"], onChange: ids => … });
//   saveColorSets({ holidays, teams }) → Promise (debounce it yourself)
import { icon, esc, debounce } from "./ui.js";
import { api } from "./api.js";
import { HOLIDAYS, TEAMS, LEAGUES, MONTHS, ledColors, matchTeam, usDefaultHolidays, monthOf } from "./colorsets/index.js";

const fold = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const pref = (k, v) => { try { if (v === undefined) return localStorage.getItem("glowsmith:" + k); localStorage.setItem("glowsmith:" + k, v); } catch {} return null; };

/** a row of LED "pixels" */
export const ledStrip = (colors, max = 6) => `<span class="csp-strip" aria-hidden="true">${colors.slice(0, max).map(c => `<i style="--c:${esc(c)}"></i>`).join("")}</span>`;

export function saveColorSets(cs) { return api.settings.put({ colorSets: { holidays: [...cs.holidays], teams: [...cs.teams] } }); }

/* ================================================================ holidays */
const REGION_ORDER = ["United States", "Worldwide", "Christian", "Jewish", "Muslim", "Hindu, Sikh & Buddhist", "East Asian", "Middle East & Central Asia",
  "Latin America", "Canada", "UK & Ireland", "Europe", "Australia & New Zealand", "Seasons & causes"];
const firstColors = hd => Object.values(hd.sets)[0] || [];

export function holidayPicker(root, { selected = [], onChange } = {}) {
  let sel = new Set(selected), q = "", view = pref("holidayView") === "tradition" ? "tradition" : "month";
  const uid = "hp" + Math.random().toString(36).slice(2, 7);
  root.classList.add("csp");
  root.innerHTML = `
    <div class="csp-tools">
      <label class="search-input csp-search">${icon("search")}<span class="sr-only">Search holidays</span>
        <input type="search" class="input" placeholder="Search holidays, e.g. Diwali or Jewish" autocomplete="off" spellcheck="false" data-q></label>
      <div class="segmented" role="group" aria-label="Group holidays">
        <button type="button" data-view="month">By month</button><button type="button" data-view="tradition">By tradition</button></div>
    </div>
    <div class="csp-bar">
      <span class="csp-count" aria-live="polite" id="${uid}-count"></span><span class="spacer"></span>
      <button type="button" class="btn btn-xs btn-ghost" data-act="us">US defaults</button>
      <button type="button" class="btn btn-xs btn-ghost" data-act="all">Select all</button>
      <button type="button" class="btn btn-xs btn-ghost" data-act="none">Clear</button>
    </div>
    <div class="csp-groups" data-groups></div>`;
  const $ = s => root.querySelector(s);
  const groupsEl = $("[data-groups]");

  function groups() {
    const words = fold(q).split(/\s+/).filter(Boolean);
    const list = HOLIDAYS.filter(hd => !words.length || words.every(w => fold([hd.name, hd.when, hd.region, ...hd.tags, ...Object.keys(hd.sets)].join(" ")).includes(w)));
    const out = new Map();
    if (view === "month") {
      const sorted = list.slice().sort((a, b) => (a.date || "00") < (b.date || "00") ? -1 : (a.date || "00") > (b.date || "00") ? 1 : 0);
      for (const hd of sorted) { const k = monthOf(hd) < 0 ? "Year-round" : MONTHS[monthOf(hd)]; if (!out.has(k)) out.set(k, []); out.get(k).push(hd); }
    } else {
      for (const r of REGION_ORDER) out.set(r, []);
      for (const hd of list) { if (!out.has(hd.region)) out.set(hd.region, []); out.get(hd.region).push(hd); }
      for (const [k, v] of out) if (!v.length) out.delete(k); else v.sort((a, b) => (a.date || "") < (b.date || "") ? -1 : 1);
    }
    return out;
  }
  function render() {
    root.querySelectorAll("[data-view]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.view === view)));
    const gs = groups();
    groupsEl.innerHTML = [...gs].map(([name, list], gi) => {
      const n = list.filter(hd => sel.has(hd.id)).length, gid = `${uid}-g${gi}`;
      return `<section class="csp-group" aria-labelledby="${gid}" data-group="${esc(name)}">
        <div class="csp-ghead"><h3 class="px-label" id="${gid}">${esc(name)}</h3><span class="csp-gcount">${n}/${list.length}</span><span class="spacer"></span>
          <button type="button" class="btn btn-xs btn-ghost" data-gall="${gi}" aria-label="Select all in ${esc(name)}" ${n === list.length ? "disabled" : ""}>All</button>
          <button type="button" class="btn btn-xs btn-ghost" data-gnone="${gi}" aria-label="Select none in ${esc(name)}" ${n === 0 ? "disabled" : ""}>None</button></div>
        <div class="csp-chips">${list.map(hd => `<button type="button" class="csp-chip" data-id="${esc(hd.id)}" aria-pressed="${sel.has(hd.id)}" title="${esc(hd.when)} · ${esc(Object.keys(hd.sets).join(", "))}">
            ${ledStrip(firstColors(hd), 5)}<span class="csp-chip-text"><span class="csp-chip-name">${esc(hd.name)}</span><span class="csp-chip-sub">${esc(hd.when)}</span></span>
            <span class="csp-check" aria-hidden="true">${icon("check")}</span></button>`).join("")}</div></section>`;
    }).join("") || `<div class="csp-empty">${icon("search", { size: 32 })}<p>No holidays match “${esc(q)}”.</p></div>`;
    groupsEl._groups = [...gs.values()];
    renderCount();
  }
  function renderCount() {
    $(`#${uid}-count`).innerHTML = `<b>${sel.size}</b> of ${HOLIDAYS.length} selected`;
    const us = usDefaultHolidays();
    $('[data-act="us"]').disabled = us.length === sel.size && us.every(id => sel.has(id));
    $('[data-act="all"]').disabled = sel.size === HOLIDAYS.length;
    $('[data-act="none"]').disabled = !sel.size;
  }
  const changed = () => { onChange?.([...sel]); };
  function setMany(ids, on) { for (const id of ids) on ? sel.add(id) : sel.delete(id); }

  root.addEventListener("click", e => {
    const chip = e.target.closest(".csp-chip");
    if (chip) {
      const id = chip.dataset.id, on = !sel.has(id);
      setMany([id], on); chip.setAttribute("aria-pressed", String(on));
      const sec = chip.closest(".csp-group"), list = groupsEl._groups[[...groupsEl.children].indexOf(sec)];
      if (list) {
        const n = list.filter(hd => sel.has(hd.id)).length;
        sec.querySelector(".csp-gcount").textContent = `${n}/${list.length}`;
        sec.querySelector("[data-gall]").disabled = n === list.length; sec.querySelector("[data-gnone]").disabled = n === 0;
      }
      renderCount(); changed(); return;
    }
    const v = e.target.closest("[data-view]");
    if (v) { view = v.dataset.view; pref("holidayView", view); render(); return; }
    const ga = e.target.closest("[data-gall],[data-gnone]");
    if (ga) {
      const list = groupsEl._groups[+(ga.dataset.gall ?? ga.dataset.gnone)];
      setMany(list.map(hd => hd.id), ga.dataset.gall !== undefined);
      render(); changed();
      groupsEl.querySelectorAll(".csp-group")[+(ga.dataset.gall ?? ga.dataset.gnone)]?.querySelector(ga.dataset.gall !== undefined ? "[data-gnone]" : "[data-gall]")?.focus();
      return;
    }
    const a = e.target.closest("[data-act]");
    if (a) {
      if (a.dataset.act === "us") sel = new Set(usDefaultHolidays());
      if (a.dataset.act === "all") { const shown = groupsEl._groups.flat(); setMany(q ? shown.map(hd => hd.id) : HOLIDAYS.map(hd => hd.id), true); }
      if (a.dataset.act === "none") sel = new Set();
      render(); changed();
    }
  });
  const search = debounce(() => render(), 80);
  $("[data-q]").addEventListener("input", e => { q = e.target.value; search(); });
  render();
  return { get: () => [...sel], set(ids) { sel = new Set(ids); render(); }, el: root };
}

/* ================================================================ teams */
const leagueName = id => LEAGUES.find(l => l.id === id)?.name || id.toUpperCase();
const teamSub = t => [leagueName(t.league), t.league === "ncaa" || t.league === "intl" ? t.conf : null, t.city].filter(Boolean).join(" · ");
const teamById = new Map(TEAMS.map(t => [t.id, t]));

export function teamPicker(root, { selected = [], onChange } = {}) {
  // ids this catalog doesn't know (a newer/older version saved them) are kept, not shown
  let sel = selected.filter(id => teamById.has(id)), extra = selected.filter(id => !teamById.has(id)), q = "", league = "";
  const uid = "tp" + Math.random().toString(36).slice(2, 7);
  root.classList.add("csp");
  root.innerHTML = `
    <div class="csp-mine" aria-labelledby="${uid}-mine">
      <div class="csp-ghead"><h3 class="px-label" id="${uid}-mine">Your teams</h3><span class="csp-gcount" data-mine-n></span></div>
      <div class="csp-mine-list" data-mine aria-live="polite"></div>
    </div>
    <div class="csp-tools">
      <label class="search-input csp-search">${icon("search")}<span class="sr-only">Search teams</span>
        <input type="search" class="input" placeholder="Search a team, city or league" autocomplete="off" spellcheck="false" data-q></label>
    </div>
    <div class="csp-leagues" role="group" aria-label="League">
      <button type="button" class="chip" data-league="" aria-pressed="true">All</button>
      ${LEAGUES.map(l => `<button type="button" class="chip" data-league="${l.id}" aria-pressed="false">${esc(l.name)}</button>`).join("")}
    </div>
    <div class="csp-results" data-results aria-live="polite"></div>`;
  const $ = s => root.querySelector(s);

  function renderMine() {
    const box = $("[data-mine]");
    $("[data-mine-n]").textContent = sel.length ? String(sel.length) : "";
    box.innerHTML = sel.length ? sel.map(id => { const t = teamById.get(id); return `<span class="csp-team-pill" data-id="${esc(id)}">${ledStrip(ledColors(t), 4)}<span class="truncate">${esc(t.full)}</span>
        <button type="button" class="csp-x" data-remove="${esc(id)}" aria-label="Remove ${esc(t.full)}">${icon("x")}</button></span>`; }).join("")
      : `<p class="csp-hint">No teams yet. Search below, or pick a league, and tap a team to add its colors.</p>`;
  }
  const card = t => `<button type="button" class="csp-team" data-id="${esc(t.id)}" aria-pressed="${sel.includes(t.id)}">
      <span class="csp-jersey" aria-hidden="true">${ledColors(t).slice(0, 4).map(c => `<i style="--c:${esc(c)}"></i>`).join("")}</span>
      <span class="csp-team-text"><span class="csp-team-name">${esc(t.full)}</span><span class="csp-team-sub">${esc(teamSub(t))}</span></span>
      <span class="csp-add" aria-hidden="true">${icon(sel.includes(t.id) ? "check" : "plus")}</span></button>`;
  function renderResults() {
    root.querySelectorAll("[data-league]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.league === league)));
    const box = $("[data-results]");
    if (!q.trim() && !league) {
      box.innerHTML = `<div class="csp-league-grid">${LEAGUES.map(l => { const n = TEAMS.filter(t => t.league === l.id).length;
        return `<button type="button" class="csp-league" data-league="${l.id}"><span class="csp-league-name">${esc(l.name)}</span><span class="csp-league-sub">${esc(l.sport)} · ${n} teams</span>${icon("chevron-right")}</button>`; }).join("")}</div>`;
      return;
    }
    const list = TEAMS.filter(t => (!league || t.league === league) && matchTeam(t, q));
    if (!list.length) { box.innerHTML = `<div class="csp-empty">${icon("search", { size: 32 })}<p>No teams match “${esc(q)}”${league ? ` in ${esc(leagueName(league))}` : ""}.</p></div>`; return; }
    const byLeague = new Map();
    for (const t of list) { const k = t.league === "ncaa" ? `${leagueName("ncaa")} · ${t.conf}` : leagueName(t.league); if (!byLeague.has(k)) byLeague.set(k, []); byLeague.get(k).push(t); }
    box.innerHTML = [...byLeague].map(([k, ts], i) => `<section class="csp-group" aria-labelledby="${uid}-r${i}"><div class="csp-ghead"><h3 class="px-label" id="${uid}-r${i}">${esc(k)}</h3><span class="csp-gcount">${ts.length}</span></div>
      <div class="csp-team-grid">${ts.sort((a, b) => a.full.localeCompare(b.full)).map(card).join("")}</div></section>`).join("");
  }
  const changed = () => onChange?.([...sel, ...extra]);
  function toggle(id) {
    sel = sel.includes(id) ? sel.filter(x => x !== id) : [...sel, id];
    renderMine();
    root.querySelectorAll(`.csp-team[data-id="${CSS.escape(id)}"]`).forEach(b => { const on = sel.includes(id); b.setAttribute("aria-pressed", String(on)); b.querySelector(".csp-add").innerHTML = icon(on ? "check" : "plus"); });
    changed();
  }
  root.addEventListener("click", e => {
    const rm = e.target.closest("[data-remove]");
    if (rm) {
      const pills = [...root.querySelectorAll(".csp-team-pill")], i = pills.findIndex(p => p.contains(rm));
      toggle(rm.dataset.remove);
      const next = root.querySelectorAll(".csp-team-pill [data-remove]");
      (next[Math.min(i, next.length - 1)] || $("[data-q]")).focus();
      return;
    }
    const t = e.target.closest(".csp-team"); if (t) return toggle(t.dataset.id);
    const l = e.target.closest("[data-league]");
    if (l) { league = l.dataset.league; renderResults(); if (l.classList.contains("csp-league")) root.querySelector(`.chip[data-league="${league}"]`)?.focus(); }
  });
  const search = debounce(() => renderResults(), 80);
  $("[data-q]").addEventListener("input", e => { q = e.target.value; search(); });
  $("[data-q]").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); const first = root.querySelector(".csp-team"); if (first && root.querySelectorAll(".csp-team").length === 1) first.click(); else first?.focus(); }
  });
  renderMine(); renderResults();
  return { get: () => [...sel, ...extra], set(ids) { sel = ids.filter(id => teamById.has(id)); extra = ids.filter(id => !teamById.has(id)); renderMine(); renderResults(); }, el: root };
}
