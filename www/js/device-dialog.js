// Add / edit a Home Assistant device (a light, a strip made of several segment
// entities, a plug, a toggle, a fan): pick entities from /api/ha/entities with
// search + domain filters, name + color.
//
//   import { openDeviceDialog, loadHaEntities } from "./device-dialog.js";
//   openDeviceDialog({ device?, entities?: [entity_id], name?, onSaved?(device), haHref? })
//   (entities / name preselect a new device, e.g. one picked from the setup wizard's list)

import { api } from "./api.js";
import { icon, esc, h, openDialog, withBusy, toast } from "./ui.js";
import { COLORS } from "./controller-dialog.js";
import { FILTERS, DOMAINS, ENTITY_DOMAINS, MAX_ENTITIES, domainOf, entityIcon, capIcons, findGroups, commonName } from "./device-util.js";

const DOMAIN_ORDER = Object.fromEntries(DOMAINS.map((d, i) => [d, i]));
const sortEntities = list => list.slice().sort((a, b) => (DOMAIN_ORDER[domainOf(a.entity_id)] ?? 9) - (DOMAIN_ORDER[domainOf(b.entity_id)] ?? 9)
  || String(a.name || a.entity_id).localeCompare(String(b.name || b.entity_id), undefined, { numeric: true }));

/**
 * → { state: "ok", entities, devices } | { state: "no-ha" } | { state: "error", error }
 * Entities come sorted (lights first), with `usedBy` = names of devices that already use them.
 */
export async function loadHaEntities() {
  let s;
  try { s = await api.settings.get(); } catch (e) { return { state: "error", error: e.message }; }
  if (!s.ha?.url || !s.ha?.tokenSet) return { state: "no-ha" };
  try {
    const [{ entities }, { devices }] = await Promise.all([api.ha.entities(ENTITY_DOMAINS), api.devices.list().catch(() => ({ devices: [] }))]);
    const used = new Map();
    for (const d of devices) for (const id of d.entities) { if (!used.has(id)) used.set(id, []); used.get(id).push(d); }
    return { state: "ok", devices, entities: sortEntities(entities.filter(e => DOMAINS.includes(e.domain || domainOf(e.entity_id))))
      .map(e => ({ ...e, domain: e.domain || domainOf(e.entity_id), usedBy: used.get(e.entity_id) || [] })) };
  } catch (e) {
    return { state: "error", error: e.status === 502 || e.status === 503 || e.status === 504 || e.offline ? "Home Assistant didn't answer. Check it's running, then try again." : e.message };
  }
}
/** a not-connected / error callout for the picker (link to where HA is set up) */
export function haCallout(res, haHref = "settings.html#ha") {
  if (res.state === "no-ha") return `<div class="callout callout-warn">${icon("hub")}<div><b>Home Assistant isn't connected.</b> Devices are switched through Home Assistant.
    <div class="callout-actions"><a class="btn btn-sm" href="${esc(haHref)}" data-ha-link>${icon("link")}<span>Connect Home Assistant</span></a></div></div></div>`;
  return `<div class="callout callout-bad">${icon("warning")}<div><b>Couldn't load from Home Assistant.</b> ${esc(res.error || "")}
    <div class="callout-actions"><button class="btn btn-sm" type="button" data-ha-retry>${icon("refresh")}<span>Try again</span></button></div></div></div>`;
}
/** one entity line (shared by the picker and the setup wizard's list) */
export function entityLine(e, { short } = {}) {
  const st = e.state === "unavailable" ? `<span class="badge badge-bad">Unavailable</span>` : `<span class="ent-state" data-on="${e.state === "on"}">${esc(e.state || "")}</span>`;
  return `<span class="ent-ic" aria-hidden="true">${icon(entityIcon(e))}</span>
    <span class="ent-main"><span class="ent-name">${esc(short || e.name || e.entity_id)}</span><span class="ent-id mono">${esc(e.entity_id)}</span></span>
    <span class="ent-end">${capIcons(e)}${st}</span>`;
}

export function openDeviceDialog({ device = null, entities: pre = null, name: preName = "", onSaved, haHref = "settings.html#ha" } = {}) {
  const editing = !!device;
  const sel = new Set(device?.entities || pre || []);
  let color = device?.color || null, nameTouched = editing || !!preName, filter = "all", query = "", res = null;
  const d = h("dialog", { class: "dialog sheet dev-dialog", "aria-labelledby": "dd-title" });
  d.innerHTML = `
    <div class="dialog-head"><h2 id="dd-title">${editing ? "Edit device" : "Add a device"}</h2>
      <button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <div class="dialog-body stack gap-5">
      <section class="stack gap-3" aria-labelledby="dd-ents-l">
        <div class="row"><h3 id="dd-ents-l" class="grow field-label" style="font-size:var(--fs-sm)">From Home Assistant</h3><span class="small dim" data-count aria-live="polite"></span></div>
        <div data-picker class="stack gap-3">
          <div class="search-input">${icon("search")}<input class="input" type="search" placeholder="Search lights, plugs, fans…" aria-label="Search Home Assistant entities" data-q autocomplete="off" spellcheck="false"></div>
          <div class="dev-filters" role="group" aria-label="Show">${FILTERS.map(([id, label]) => `<button type="button" class="chip" data-f="${id}" aria-pressed="${id === "all"}">${esc(label)}</button>`).join("")}</div>
          <div class="ent-list" data-list aria-busy="true" role="group" aria-labelledby="dd-ents-l">${[0, 1, 2].map(() => `<div class="ent-row"><span class="sk-block" style="width:16px;height:16px"></span><span class="sk-line" style="width:${40 + Math.random() * 30}%"></span></div>`).join("")}</div>
        </div>
      </section>
      <section class="stack gap-4" data-details>
        <div class="field">
          <label class="field-label" for="dd-name">Name</label>
          <input id="dd-name" class="input" maxlength="40" placeholder="Porch strip" value="${esc(device?.name || preName)}" autocomplete="off">
        </div>
        <div class="field">
          <span class="field-label" id="dd-color-l">Color</span>
          <div class="color-dots" role="radiogroup" aria-labelledby="dd-color-l">
            ${COLORS.map(col => `<button type="button" class="color-dot" role="radio" data-color="${col}" style="background:${col}" aria-label="${col}"></button>`).join("")}
            <label class="color-dot" style="display:grid;place-items:center;background:var(--panel-2);color:var(--dim)" title="Custom color">${icon("palette")}<input type="color" class="sr-only" data-custom value="${esc(color || COLORS[0])}" aria-label="Custom color"></label>
          </div>
        </div>
      </section>
      <p class="field-error" data-err role="alert" hidden></p>
    </div>
    <div class="dialog-foot">
      <button class="btn btn-subtle" type="button" data-close>Cancel</button>
      <button class="btn btn-primary" type="button" data-save>${editing ? "Save changes" : "Add device"}</button>
    </div>`;
  document.body.append(d);
  const $ = s => d.querySelector(s);
  const list = $("[data-list]"), nameIn = $("#dd-name"), err = $("[data-err]");
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => d.remove());

  const setColor = col => { color = col; d.querySelectorAll("[data-color]").forEach(b => { const on = String(b.dataset.color === col); b.setAttribute("aria-checked", on); b.setAttribute("aria-pressed", on); }); };
  d.querySelectorAll("[data-color]").forEach(b => b.onclick = () => setColor(b.dataset.color));
  $("[data-custom]").oninput = e => setColor(e.target.value);
  nameIn.addEventListener("input", () => { nameTouched = !!nameIn.value.trim(); nameIn.removeAttribute("aria-invalid"); });

  const byId = id => res?.entities?.find(e => e.entity_id === id);
  function suggestName() {
    if (nameTouched) return;
    const ents = [...sel].map(byId).filter(Boolean);
    if (!ents.length) { nameIn.value = ""; return; }
    const g = ents.length > 1 && findGroups(res.entities).find(g => g.entities.length === ents.length && g.entities.every(e => sel.has(e.entity_id)));
    nameIn.value = (ents.length === 1 ? ents[0].name : g?.name || commonName(ents.map(e => e.name || e.entity_id)) || ents[0].name || "").slice(0, 40);
  }
  function renderCount() {
    const n = sel.size, ents = [...sel].map(byId).filter(Boolean);
    const kind = n && ents.length === n && ents.every(e => e.domain === "light") ? "light" : "switch";
    $("[data-count]").textContent = n ? `${n} selected${n > 1 ? kind === "light" ? " · one light card" : " · switched together" : ""}` : "";
  }

  function matches(e) {
    const f = FILTERS.find(x => x[0] === filter)[2];
    if (!f.includes(e.domain)) return false;
    if (!query) return true;
    // the name and the id without its domain ("light" would match every light)
    const hay = `${e.name || ""} ${e.entity_id.slice(e.entity_id.indexOf(".") + 1).replace(/_/g, " ")} ${e.group_name || ""}`.toLowerCase();
    return query.split(/\s+/).every(w => hay.includes(w));
  }
  const row = (e, inGroup) => {
    const id = "dd-e-" + e.entity_id.replace(/[^a-z0-9_]/gi, "_");
    const used = e.usedBy.filter(x => x.id !== device?.id);
    return `<label class="ent-row${inGroup ? " in-group" : ""}${e.state === "unavailable" ? " is-unavailable" : ""}" for="${id}" data-e="${esc(e.entity_id)}">
      <input type="checkbox" id="${id}" value="${esc(e.entity_id)}" ${sel.has(e.entity_id) ? "checked" : ""}>
      ${entityLine(e)}
      ${used.length ? `<span class="ent-used" title="Already on the dashboard as ${esc(used.map(x => x.name).join(", "))}">${icon("check", { size: 16 })}<span>${esc(used[0].name)}</span></span>` : ""}
    </label>`;
  };
  function renderList() {
    list.setAttribute("aria-busy", "false");
    if (!res) return;
    if (res.state !== "ok") {
      list.innerHTML = haCallout(res, haHref);
      list.querySelector("[data-ha-retry]")?.addEventListener("click", e => withBusy(e.currentTarget, load()));
      $("[data-details]").hidden = !editing;
      d.querySelector("[data-picker] .search-input").hidden = d.querySelector(".dev-filters").hidden = true;
      return;
    }
    d.querySelector("[data-picker] .search-input").hidden = d.querySelector(".dev-filters").hidden = false;
    $("[data-details]").hidden = false;
    // filters with nothing in them are hidden
    d.querySelectorAll("[data-f]").forEach(b => { const doms = FILTERS.find(x => x[0] === b.dataset.f)[2]; b.hidden = b.dataset.f !== "all" && !res.entities.some(e => doms.includes(e.domain)); });
    const shown = res.entities.filter(matches);
    // a device being edited keeps entities HA no longer has
    const missing = [...sel].filter(id => !byId(id));
    const groups = findGroups(shown), inGroup = new Map();
    groups.forEach(g => g.entities.forEach(e => inGroup.set(e.entity_id, g)));
    const done = new Set(), parts = [];
    for (const e of shown) {
      if (done.has(e.entity_id)) continue;
      const g = inGroup.get(e.entity_id);
      if (!g) { parts.push(row(e)); done.add(e.entity_id); continue; }
      const all = g.entities.every(x => sel.has(x.entity_id));
      parts.push(`<div class="ent-group" data-g="${esc(g.key)}">
        <div class="ent-group-head"><span class="ent-ic" aria-hidden="true">${icon("layers")}</span>
          <span class="ent-main"><span class="ent-name">${esc(g.name)}</span><span class="ent-id">${g.entities.length} parts in Home Assistant</span></span>
          <button type="button" class="btn btn-xs ${all ? "btn-subtle" : "btn-primary"}" data-group="${esc(g.key)}" aria-pressed="${all}">${all ? `${icon("check")}<span>All ${g.entities.length} selected</span>` : `${icon("plus")}<span>Add all ${g.entities.length} as one device</span>`}</button></div>
        ${g.entities.map(x => row(x, true)).join("")}</div>`);
      g.entities.forEach(x => done.add(x.entity_id));
    }
    list.innerHTML = missing.map(id => `<label class="ent-row is-unavailable" data-e="${esc(id)}"><input type="checkbox" value="${esc(id)}" checked>
        <span class="ent-ic" aria-hidden="true">${icon("warning")}</span><span class="ent-main"><span class="ent-name">Not found in Home Assistant</span><span class="ent-id mono">${esc(id)}</span></span></label>`).join("")
      + (parts.join("") || `<div class="ent-empty small dim">${res.entities.length ? `Nothing matches “${esc(query)}”.` : "Home Assistant has no lights, switches, toggles or fans."}</div>`);
    renderCount();
  }
  list.addEventListener("change", e => {
    const cb = e.target.closest("input[type=checkbox]"); if (!cb) return;
    if (cb.checked) sel.add(cb.value); else sel.delete(cb.value);
    err.hidden = true; suggestName(); renderList();
    list.querySelector(`input[value="${CSS.escape(cb.value)}"]`)?.focus();
  });
  list.addEventListener("click", e => {
    const b = e.target.closest("[data-group]"); if (!b) return;
    const g = findGroups(res.entities).find(x => x.key === b.dataset.group); if (!g) return;
    const all = g.entities.every(x => sel.has(x.entity_id));
    if (all) g.entities.forEach(x => sel.delete(x.entity_id));
    else {
      // "as one device": the group replaces whatever else was picked
      if (!editing) sel.clear();
      g.entities.forEach(x => sel.add(x.entity_id));
      if (!editing) { nameTouched = false; }
    }
    err.hidden = true; suggestName(); renderList();
    list.querySelector(`[data-group="${CSS.escape(g.key)}"]`)?.focus();
  });
  $("[data-q]").addEventListener("input", e => { query = e.target.value.trim().toLowerCase(); renderList(); });
  d.querySelector(".dev-filters").addEventListener("click", e => {
    const b = e.target.closest("[data-f]"); if (!b) return;
    filter = b.dataset.f; d.querySelectorAll("[data-f]").forEach(x => x.setAttribute("aria-pressed", String(x === b))); renderList();
  });

  async function load() {
    res = await loadHaEntities();
    if (res.state === "ok" && !color) {
      const usedColors = new Set(res.devices.map(x => x.color));
      setColor(COLORS.find(c => !usedColors.has(c)) || COLORS[res.devices.length % COLORS.length]);
    }
    if (res.state === "ok" && !editing && sel.size) suggestName();
    renderList();
  }
  setColor(color || COLORS[1]);

  // save
  $("[data-save]").onclick = async e => {
    err.hidden = true;
    const fail = (m, el) => { err.textContent = m; err.hidden = false; el?.focus(); };
    if (res && res.state !== "ok" && !editing) return fail(res.state === "no-ha" ? "Connect Home Assistant first." : "Home Assistant didn't answer. Try again.");
    const entities = [...sel], name = nameIn.value.trim();
    if (!entities.length) return fail("Choose at least one light, switch, toggle or fan.", list.querySelector("input"));
    if (entities.length > MAX_ENTITIES) return fail(`A device can have at most ${MAX_ENTITIES} entities.`);
    if (!name) { nameIn.setAttribute("aria-invalid", "true"); return fail("Give the device a name.", nameIn); }
    await withBusy(e.currentTarget, async () => {
      try {
        const body = { name, entities, color };
        const saved = editing ? await api.devices.update(device.id, body) : await api.devices.create(body);
        toast(editing ? `Saved ${name}` : `Added ${name}`, { kind: "success" });
        d.close(); onSaved?.(saved);
      } catch (ex) { fail(ex.status === 0 ? ex.message : ex.message || "Couldn't save the device."); }
    });
  };

  openDialog(d);
  load();
  if (editing) nameIn.focus(); else $("[data-q]").focus({ preventScroll: true });
  return d;
}
