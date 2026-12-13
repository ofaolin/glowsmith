// Add / edit a controller: discover on the network or type an address, check
// it (probe), name + color, optional Home Assistant outlet.
//
//   import { openControllerDialog } from "./controller-dialog.js";
//   openControllerDialog({ controller?, onSaved?(controller), host?, name? })
//   (host / name prefill a new controller, e.g. one picked from a discovery list; it is checked at once)

import { api } from "./api.js";
import { icon, esc, h, toast, openDialog, withBusy } from "./ui.js";

export const COLORS = ["#6aa8ff", "#4cc38a", "#f0b44c", "#ef5b6b", "#c04dff", "#2bd4ff", "#ff8a3d", "#ff5fa8", "#a3e635", "#e8ebf1"];

export function openControllerDialog({ controller = null, onSaved, host: preHost = "", name: preName = "" } = {}) {
  const editing = !!controller;
  const c = controller ? structuredClone(controller) : { name: preName, host: preHost, color: COLORS[0], outlet: null };
  const d = h("dialog", { class: "dialog sheet", "aria-labelledby": "cd-title" });
  d.innerHTML = `
    <div class="dialog-head"><h2 id="cd-title">${editing ? "Edit controller" : "Add a controller"}</h2>
      <button class="icon-btn ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
    <form class="dialog-body stack gap-5" novalidate>
      ${editing || preHost ? "" : `
      <section class="stack gap-2" aria-labelledby="cd-find">
        <div class="row"><h3 id="cd-find" class="grow" style="font-size:var(--fs-md)">On your network</h3>
          <button class="btn btn-sm btn-ghost" type="button" data-discover>${icon("refresh")}<span>Search again</span></button></div>
        <div class="list" data-found aria-live="polite"></div>
      </section>`}
      <section class="stack gap-3">
        <div class="field">
          <label class="field-label" for="cd-host">Address</label>
          <div class="input-group">
            <input id="cd-host" name="host" class="input" placeholder="192.168.1.50 or wled-roof.local" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(c.host)}" required>
            <button class="btn" type="button" data-probe>Check</button>
          </div>
          <div class="field-hint">The controller's IP address or hostname (add <code>:port</code> if it isn't 80). A DHCP reservation keeps it from changing.</div>
          <div data-probe-result></div>
        </div>
        <div class="field">
          <label class="field-label" for="cd-name">Name</label>
          <input id="cd-name" name="name" class="input" placeholder="Roofline" value="${esc(c.name)}" maxlength="40" required>
        </div>
        <div class="field">
          <span class="field-label" id="cd-color-l">Color</span>
          <div class="color-dots" role="radiogroup" aria-labelledby="cd-color-l">
            ${COLORS.map(col => `<button type="button" class="color-dot" role="radio" data-color="${col}" style="background:${col}" aria-label="${col}" aria-checked="${col === c.color}" aria-pressed="${col === c.color}"></button>`).join("")}
            <label class="color-dot" style="display:grid;place-items:center;background:var(--panel-2);color:var(--dim)" title="Custom color">${icon("palette")}<input type="color" class="sr-only" data-custom value="${esc(c.color)}" aria-label="Custom color"></label>
          </div>
          <div class="field-hint">Used for this controller in lists and layouts.</div>
        </div>
      </section>
      <section class="stack gap-3" data-outlet-sec>
        <div class="form-row" style="min-height:0">
          <div class="form-row-text"><div class="form-row-title">Smart outlet</div>
            <div class="form-row-sub">A Home Assistant switch that powers this controller. Glowsmith turns it on before using the lights and off after.</div></div>
          <input type="checkbox" class="switch" role="switch" data-outlet-on aria-label="Use a smart outlet" ${c.outlet ? "checked" : ""}>
        </div>
        <div class="stack gap-3" data-outlet-fields ${c.outlet ? "" : "hidden"}>
          <div class="field">
            <label class="field-label" for="cd-entity">Home Assistant entity</label>
            <select id="cd-entity" class="select" data-entity><option value="">Loading entities…</option></select>
            <div class="field-hint" data-entity-hint></div>
          </div>
          <div class="form-grid">
            <div class="field"><label class="field-label" for="cd-boot">Boot wait</label>
              <div class="input-group"><input id="cd-boot" type="number" class="input" min="5" max="180" value="${c.outlet?.bootWaitSec ?? 30}"><span class="input-addon">s</span></div>
              <div class="field-hint">How long it may take to start.</div></div>
            <div class="field"><label class="field-label" for="cd-off">Off delay</label>
              <div class="input-group"><input id="cd-off" type="number" class="input" min="0" max="120" value="${c.outlet?.offDelaySec ?? 5}"><span class="input-addon">s</span></div>
              <div class="field-hint">Fade-out time before the outlet switches off.</div></div>
          </div>
        </div>
      </section>
      <p class="field-error" data-err role="alert" hidden></p>
    </form>
    <div class="dialog-foot">
      <button class="btn btn-subtle" type="button" data-close>Cancel</button>
      <button class="btn btn-primary" type="button" data-save>${editing ? "Save changes" : "Add controller"}</button>
    </div>`;
  document.body.append(d);
  const $ = s => d.querySelector(s);
  const hostIn = $("#cd-host"), nameIn = $("#cd-name");
  let probed = editing ? c.host : null;

  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  d.addEventListener("close", () => d.remove());

  // colors
  const setColor = col => { c.color = col; d.querySelectorAll("[data-color]").forEach(b => { const on = b.dataset.color === col; b.setAttribute("aria-checked", on); b.setAttribute("aria-pressed", on); }); };
  d.querySelectorAll("[data-color]").forEach(b => b.onclick = () => setColor(b.dataset.color));
  $("[data-custom]").oninput = e => setColor(e.target.value);

  // probe
  async function probe() {
    const host = hostIn.value.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const out = $("[data-probe-result]");
    if (!host) { hostIn.setAttribute("aria-invalid", "true"); hostIn.focus(); return false; }
    hostIn.value = host; hostIn.removeAttribute("aria-invalid");
    out.innerHTML = `<div class="callout" style="margin-top:8px"><span class="spinner"></span><div>Checking ${esc(host)}…</div></div>`;
    try {
      const r = await withBusy($("[data-probe]"), api.probe(host));
      if (!r.ok) throw new Error(r.error || "No WLED answered");
      probed = host;
      const i = r.info || {};
      out.innerHTML = `<div class="callout callout-good" style="margin-top:8px">${icon("check")}<div><b>${esc(i.name || "WLED")}</b> answered · WLED ${esc(i.ver || "?")}${i.leds?.count ? ` · ${i.leds.count} LEDs` : ""}</div></div>`;
      if (!nameIn.value.trim() && i.name) nameIn.value = i.name;
      return true;
    } catch (e) {
      probed = null;
      out.innerHTML = `<div class="callout callout-bad" style="margin-top:8px">${icon("warning")}<div>${esc(e.message)}</div></div>`;
      return false;
    }
  }
  $("[data-probe]").onclick = probe;
  hostIn.addEventListener("input", () => { probed = null; });
  hostIn.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); probe(); } });

  // discovery
  async function discover() {
    const box = $("[data-found]"); if (!box) return;
    box.innerHTML = [0, 1].map(() => `<div class="list-item"><div class="sk-circle" style="width:28px;height:28px"></div><div class="list-item-main"><div class="sk-line" style="width:40%"></div><div class="sk-line" style="width:25%;margin-top:6px"></div></div></div>`).join("") +
      `<div class="list-item dim small">${icon("search")}<span>Looking for WLED controllers…</span></div>`;
    try {
      const [{ found }, { controllers }] = await Promise.all([api.discover(), api.controllers.list()]);
      const known = new Set(controllers.map(x => x.host));
      const fresh = found.filter(f => !known.has(f.host));
      box.innerHTML = fresh.map(f => `<button type="button" class="list-item" data-pick="${esc(f.host)}" data-name="${esc(f.name || "")}">
          <span class="center" style="width:28px;height:28px;border-radius:6px;background:var(--panel-3);color:var(--accent)">${icon("chip")}</span>
          <span class="list-item-main"><span class="list-item-title">${esc(f.name || "WLED")}</span><span class="list-item-sub mono">${esc(f.host)}</span></span>
          <span class="list-item-end dim">${icon("plus")}</span></button>`).join("")
        || `<div class="list-item dim small">${icon("info")}<span>${found.length ? "Every controller found is already added." : "None found. Discovery needs the server on the same network; type the address below instead."}</span></div>`;
    } catch (e) {
      box.innerHTML = `<div class="list-item small"><span class="bad">${icon("warning")}</span><span class="grow">Couldn't search: ${esc(e.message)}</span></div>`;
    }
  }
  d.querySelector("[data-discover]")?.addEventListener("click", discover);
  d.querySelector("[data-found]")?.addEventListener("click", e => {
    const b = e.target.closest("[data-pick]"); if (!b) return;
    hostIn.value = b.dataset.pick; if (!nameIn.value.trim()) nameIn.value = b.dataset.name;
    probe(); nameIn.focus();
  });

  // outlet
  const outletOn = $("[data-outlet-on]"), fields = $("[data-outlet-fields]"), sel = $("[data-entity]");
  let haReady = null;
  async function loadEntities() {
    if (haReady) return haReady;
    haReady = (async () => {
      try {
        const s = await api.settings.get();
        if (!s.ha?.url || !s.ha?.tokenSet) {
          sel.innerHTML = `<option value="">Home Assistant isn't set up</option>`; sel.disabled = true;
          $("[data-entity-hint]").innerHTML = `Connect Home Assistant in <a href="settings.html#ha">Settings</a> first.`;
          return;
        }
        const { entities } = await api.ha.entities();
        const cur = c.outlet?.entity_id || "";
        sel.innerHTML = `<option value="">Choose a switch…</option>` + entities.map(e => `<option value="${esc(e.entity_id)}"${e.entity_id === cur ? " selected" : ""}>${esc(e.name || e.entity_id)} · ${esc(e.entity_id)} (${esc(e.state)})</option>`).join("")
          + (cur && !entities.some(e => e.entity_id === cur) ? `<option value="${esc(cur)}" selected>${esc(cur)} (not found)</option>` : "");
        sel.disabled = false;
        $("[data-entity-hint]").textContent = "Switches, lights and input booleans from Home Assistant.";
      } catch (e) {
        sel.innerHTML = `<option value="${esc(c.outlet?.entity_id || "")}">${esc(c.outlet?.entity_id || "Couldn't load entities")}</option>`;
        $("[data-entity-hint]").innerHTML = `<span class="bad">Couldn't load entities: ${esc(e.message)}</span>`;
      }
    })();
    return haReady;
  }
  outletOn.onchange = () => { fields.hidden = !outletOn.checked; if (outletOn.checked) loadEntities(); };
  if (c.outlet) loadEntities();

  // save
  const err = $("[data-err]");
  $("[data-save]").onclick = async e => {
    err.hidden = true;
    const host = hostIn.value.trim(), name = nameIn.value.trim();
    if (!host) { hostIn.setAttribute("aria-invalid", "true"); hostIn.focus(); return; }
    if (!name) { nameIn.setAttribute("aria-invalid", "true"); nameIn.focus(); err.textContent = "Give the controller a name."; err.hidden = false; return; }
    nameIn.removeAttribute("aria-invalid");
    let outlet = null;
    if (outletOn.checked) {
      if (!sel.value) { err.textContent = "Choose the outlet's Home Assistant entity, or turn Smart outlet off."; err.hidden = false; sel.focus(); return; }
      outlet = { entity_id: sel.value, bootWaitSec: +$("#cd-boot").value || 30, offDelaySec: +$("#cd-off").value || 0 };
    }
    await withBusy(e.currentTarget, async () => {
      try {
        if (probed !== host && !(await probe())) {
          // let people add a controller that's switched off right now
          if (!outlet) { err.textContent = "That address didn't answer. Check it, or turn the controller on first."; err.hidden = false; return; }
        }
        const body = { name, host, color: c.color, outlet };
        const saved = editing ? await api.controllers.update(controller.id, body) : await api.controllers.create(body);
        toast(editing ? `Saved ${name}` : `Added ${name}`, { kind: "success" });
        d.close(); onSaved?.(saved);
      } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    });
  };

  openDialog(d);
  if (editing) nameIn.focus();
  else if (preHost) { probe(); nameIn.focus(); }
  else { discover(); hostIn.focus(); }
  return d;
}
