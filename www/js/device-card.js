// Dashboard card for a Home Assistant device (docs/ARCHITECTURE.md, "Home
// Assistant devices"). Lights: power, brightness, color swatches + picker,
// white temperature, effects/scenes, and per-part targeting for devices made of
// several entities (Govee segments). Switches, plugs, toggles, fans: power.
//
//   const card = makeDeviceCard(device, { onEdit, colorSets: () => sets });
//   card.setStatus(deviceStatus); card.setDevice(device); card.power(on) → Promise; card.destroy()
//
// Optimistic: a command changes the card at once; server updates (SSE `device`)
// are held back until every command in flight has answered, then the last
// answer wins. Sliders send at most one request at a time while dragging (and
// the final value on release).
import { api } from "./api.js";
import { icon, esc, h, toast, sliderFill } from "./ui.js";
import { view, statusLabel, caps, entityColor, deviceIcon, entityIcon, shortNames, rgbToHex, hexToRgb, kelvinToRgb, kelvinGradient,
  QUICK_COLORS, WARM_WHITE_K, COOL_WHITE_K, domainOf, liveSender } from "./device-util.js";

// write only what changed: status events arrive often (every HA state change)
const setHTML = (box, html) => { if (box._html !== html) { box._html = html; box.innerHTML = html; } };
const setText = (box, t) => { if (box.textContent !== t) box.textContent = t; };

let seq = 0;
export function makeDeviceCard(device, { onEdit, colorSets = () => [] } = {}) {
  let dev = device, st = null, shown = null, inflight = 0, target = null;
  const uid = "dv" + (++seq);
  const el = h("article", { class: "card dev-card", "data-id": device.id, "aria-labelledby": uid + "-n" });
  el.innerHTML = `
    <div class="dev-head">
      <span class="dev-glow" aria-hidden="true"></span>
      <div class="dev-ident">
        <h3 class="dev-name truncate" id="${uid}-n"></h3>
        <div class="dev-sub"><span class="status-dot"></span><span class="dev-state truncate"></span></div>
      </div>
      <button class="icon-btn icon-btn-sm ghost dev-edit" type="button" data-edit>${icon("edit")}</button>
      <label class="ctl-power"><span class="sr-only">Power</span><input type="checkbox" class="switch switch-lg switch-good" role="switch" data-power></label>
    </div>
    <div class="dev-body">
      <div class="dev-parts" role="group" hidden></div>
      <div class="dev-ctl dev-bri" hidden>
        <span class="dim" aria-hidden="true">${icon("sun")}</span>
        <input type="range" class="slider" min="1" max="255" value="128" data-bri>
        <output class="tnum small dim">—</output>
      </div>
      <div class="dev-ctl dev-white" hidden>
        <span class="dim" aria-hidden="true">${icon("thermo")}</span>
        <input type="range" class="slider slider-kelvin" min="2000" max="6500" step="50" value="2700" data-kelvin>
        <output class="tnum small dim">—</output>
      </div>
      <div class="dev-colors" role="group" hidden></div>
      <div class="dev-sets" hidden></div>
      <div class="dev-ctl dev-fx" hidden>
        <span class="dim" aria-hidden="true" data-tip="Effects and scenes from Home Assistant" data-tip-pos="start">${icon("sparkle")}</span>
        <select class="select select-sm" data-fx></select>
      </div>
      <div class="dev-unavail" hidden><span class="ctl-off-ic" aria-hidden="true">${icon("hub", { size: 24 })}</span>
        <span><b>Unavailable in Home Assistant</b><span class="dev-unavail-sub">Check that it's powered and online in Home Assistant.</span></span></div>
    </div>`;
  const q = s => el.querySelector(s);
  const sw = q("[data-power]"), bri = q("[data-bri]"), kel = q("[data-kelvin]"), fx = q("[data-fx]");
  const parts = q(".dev-parts"), colors = q(".dev-colors"), sets = q(".dev-sets");

  /* ---------------------------------------------- commands (optimistic) */
  function applyLocal(body) {
    if (!shown) return;
    const ids = new Set(body.entity_id ? [body.entity_id] : shown.entities.map(e => e.entity_id));
    shown = structuredClone(shown);
    for (const e of shown.entities) {
      if (!ids.has(e.entity_id) || e.available === false) continue;
      const c = caps(e), lightish = body.brightness != null || body.rgb || body.kelvin || body.effect;
      if (body.on === false) { e.on = false; continue; }
      if (body.on === true || (lightish && domainOf(e.entity_id) === "light")) e.on = true;
      if (body.brightness != null && c.brightness) e.brightness = body.brightness;
      if (body.rgb && c.rgb) { e.rgb = body.rgb; e.kelvin = null; e.effect = null; }
      if (body.kelvin && c.kelvin) { e.kelvin = body.kelvin; e.rgb = null; e.effect = null; }
      if (body.effect && c.effect) e.effect = body.effect;
    }
    const av = shown.entities.filter(e => e.available !== false);
    shown.on = av.length ? av.some(e => e.on) : null;
  }
  async function command(body, { what = "change it", quiet = false } = {}) {
    applyLocal(body); inflight++; render();
    try {
      const s = await api.devices.command(dev.id, body);
      if (s?.id) st = s;
      return true;
    } catch (e) {
      if (!quiet) toast(`${dev.name}: couldn't ${what} (${e.message})`, { kind: "error", action: { label: "Retry", onClick: () => command(body, { what }) } });
      return false;
    } finally {
      inflight--;
      if (!inflight) { shown = st; render(); }
    }
  }

  /* ---------------------------------------------- render */
  const v = () => view(shown, target);
  function render() {
    const s = shown;
    if (el.style.getPropertyValue("--dev") !== (dev.color || "#6aa8ff")) el.style.setProperty("--dev", dev.color || "#6aa8ff");
    setText(q(".dev-name"), dev.name);
    q("[data-edit]").setAttribute("aria-label", `Edit ${dev.name}`);
    q("[data-edit]").title = "Edit device";
    const kind = s?.kind || (dev.entities.every(id => domainOf(id) === "light") ? "light" : "switch");
    el.dataset.kind = kind;
    const [state, label] = inflight && s ? (s.on ? ["online", statusLabel(s)[1]] : ["off", "Off"]) : statusLabel(s);
    q(".status-dot").dataset.state = state;
    setHTML(q(".dev-state"), `<b>${esc(label)}</b>`);
    el.classList.toggle("is-unavailable", !!s && !s.available);
    el.classList.toggle("is-off", !s?.on);
    // the glow: what the light looks like now
    const all = view(s), col = s?.on ? (kind === "light" ? (all.rgb ? rgbToHex(all.rgb) : all.kelvin ? rgbToHex(kelvinToRgb(all.kelvin)) : "#ffd9a0") : "var(--good)") : null;
    const glow = q(".dev-glow");
    setHTML(glow, icon(deviceIcon(dev, s), { size: 24 }));
    if (glow.style.getPropertyValue("--glow") !== (col || "var(--faint)")) glow.style.setProperty("--glow", col || "var(--faint)");
    glow.classList.toggle("is-lit", !!col);
    // power
    sw.checked = !!s?.on;
    sw.disabled = !s || !s.available;
    sw.setAttribute("aria-label", `Power ${dev.name}`);
    sw.toggleAttribute("aria-busy", !!inflight && pendingPower);
    sw.title = !s ? "" : !s.available ? "Unavailable in Home Assistant" : s.on ? "Turn off" : "Turn on";
    q(".dev-unavail").hidden = !s || s.available;
    if (s && !s.available) {
      // HA itself unreachable / not set up (status.error) reads differently from one device being offline
      q(".dev-unavail b").textContent = s.error ? "Home Assistant isn't answering" : "Unavailable in Home Assistant";
      q(".dev-unavail-sub").textContent = s.error ? (/set up/i.test(s.error) ? "Connect it in Settings → Home Assistant." : s.error) : "Check that it's powered and online in Home Assistant.";
    }
    renderParts(kind);
    renderLight(kind);
  }
  let pendingPower = false;

  function renderParts(kind) {
    const ents = shown?.entities || [];
    if (ents.length < 2 || !shown?.available) { parts.hidden = true; target = null; return; }
    if (target && !ents.some(e => e.entity_id === target)) target = null;
    parts.hidden = false;
    const names = shortNames(ents.map(e => e.name || e.entity_id));
    const light = kind === "light";
    parts.setAttribute("aria-label", light ? `Parts of ${dev.name}: choose which to change` : `Parts of ${dev.name}`);
    const dot = e => { const c = entityColor(e); return `<span class="part-dot${c ? " is-lit" : ""}" style="${c ? `--c:${esc(c)}` : ""}"></span>`; };
    const sig = JSON.stringify([target, light, ents.map(e => [e.entity_id, e.on, e.available, entityColor(e)]), names]);
    if (parts.dataset.sig === sig) return;
    parts.dataset.sig = sig;
    if (light) {
      parts.innerHTML = `<button type="button" class="chip part-chip" data-t="" aria-pressed="${!target}" title="Change every part together">${icon("layers")}<span>All</span></button>`
        + ents.map((e, i) => `<button type="button" class="chip part-chip" data-t="${esc(e.entity_id)}" aria-pressed="${target === e.entity_id}" ${e.available === false ? "disabled" : ""}
            title="${esc(e.available === false ? `${e.name}: unavailable` : `Change only ${e.name}`)}">${dot(e)}<span>${esc(names[i])}</span></button>`).join("")
        + (target ? `<label class="part-power" title="Switch just this part"><span class="sr-only">Power ${esc(names[ents.findIndex(e => e.entity_id === target)])}</span>
            <input type="checkbox" class="switch" role="switch" data-part-power ${ents.find(e => e.entity_id === target)?.on ? "checked" : ""}></label>` : "");
    } else {
      // a switch made of several entities: each chip switches its own entity
      parts.innerHTML = ents.map((e, i) => `<button type="button" class="chip part-chip" data-toggle="${esc(e.entity_id)}" aria-pressed="${!!e.on}" ${e.available === false ? "disabled" : ""}
          title="${esc(e.available === false ? `${e.name}: unavailable` : `${e.on ? "Turn off" : "Turn on"} only ${e.name}`)}">${icon(entityIcon(e))}<span>${esc(names[i])}</span></button>`).join("");
    }
  }

  function renderLight(kind) {
    const s = shown, on = kind === "light" && !!s?.available;
    const x = v();
    // brightness
    q(".dev-bri").hidden = !on || !x.supports.brightness;
    bri.setAttribute("aria-label", `Brightness${target ? " of the selected part" : ""}, ${dev.name}`);
    if (x.brightness != null && !dragging.has(bri) && bri._v !== x.brightness) { bri._v = x.brightness; bri.value = x.brightness; sliderFill(bri); }
    setText(q(".dev-bri output"), x.on && x.brightness != null ? Math.round(+bri.value / 255 * 100) + "%" : "Off");
    // white temperature
    q(".dev-white").hidden = !on || !x.supports.kelvin;
    if (x.supports.kelvin) {
      kel.min = x.min_kelvin; kel.max = x.max_kelvin;
      const track = kelvinGradient(x.min_kelvin, x.max_kelvin);
      if (kel._track !== track) { kel._track = track; kel.style.setProperty("--track", track); }
      if (x.kelvin && !dragging.has(kel)) kel.value = x.kelvin;
      kel.setAttribute("aria-label", `White temperature, ${dev.name}`);
      kel.setAttribute("aria-valuetext", `${kel.value} kelvin`);
      setText(q(".dev-white output"), x.on && x.kelvin ? `${Math.round(+kel.value / 50) * 50} K` : "—");
    }
    renderColors(on && x.supports.rgb, x);
    renderSets(on && x.supports.rgb);
    // effects
    q(".dev-fx").hidden = !on || !x.supports.effect;
    if (x.supports.effect && document.activeElement !== fx) {
      const sig = JSON.stringify([x.effect_list, x.effect]);
      if (fx.dataset.sig !== sig) {
        fx.dataset.sig = sig;
        fx.innerHTML = `<option value="" ${x.effect ? "" : "selected"} disabled>${x.effect_list.length} effects &amp; scenes…</option>`
          + x.effect_list.map(n => `<option${n === x.effect ? " selected" : ""}>${esc(n)}</option>`).join("")
          + (x.effect && !x.effect_list.includes(x.effect) ? `<option selected>${esc(x.effect)}</option>` : "");
      }
      fx.setAttribute("aria-label", `Effect or scene, ${dev.name}`);
    }
  }

  function renderColors(show, x) {
    colors.hidden = !show;
    if (!show) return;
    const cur = x.on && x.rgb ? rgbToHex(x.rgb) : null;
    const whites = x.supports.kelvin ? [["Warm white", WARM_WHITE_K], ["Cool white", COOL_WHITE_K]] : [["Warm white", [255, 170, 90]], ["White", [255, 255, 255]]];
    const sig = JSON.stringify([cur, x.supports.kelvin, x.kelvin]);
    if (colors.dataset.sig === sig) return;
    colors.dataset.sig = sig;
    colors.setAttribute("aria-label", `Color, ${dev.name}`);
    const sw_ = (label, hex, attrs, pressed) => `<button type="button" class="dev-swatch" ${attrs} style="--c:${hex}" aria-label="${esc(label)}" title="${esc(label)}" aria-pressed="${!!pressed}"></button>`;
    colors.innerHTML = whites.map(([label, v]) => Array.isArray(v)
        ? sw_(label, rgbToHex(v), `data-rgb="${v.join(",")}"`, cur === rgbToHex(v))
        : sw_(label, rgbToHex(kelvinToRgb(v)), `data-k="${v}"`, x.on && !x.rgb && x.kelvin && Math.abs(x.kelvin - v) < 150)).join("")
      + QUICK_COLORS.filter(([n]) => n !== "Pink").map(([label, rgb]) => sw_(label, rgbToHex(rgb), `data-rgb="${rgb.join(",")}"`, cur === rgbToHex(rgb))).join("")
      + `<label class="dev-swatch dev-swatch-pick" title="Pick any color" style="--c:${cur || "#6aa8ff"}">${icon("palette")}<input type="color" class="sr-only" data-pick value="${cur || "#6aa8ff"}" aria-label="Pick any color, ${esc(dev.name)}"></label>`;
  }

  // the user's color sets (next holiday first, then teams): one stripe per color;
  // on a device with several parts (and "All" chosen) a set spreads over the parts
  function renderSets(show) {
    const list = show ? colorSets() : [];
    sets.hidden = !list.length;
    if (!list.length) return;
    const spread = (shown?.entities?.length || 0) > 1 && !target;
    const sig = JSON.stringify([spread, list]);
    if (sets.dataset.sig === sig) return;
    sets.dataset.sig = sig;
    sets.innerHTML = `<span class="dev-sets-l" aria-hidden="true" data-tip="Your color sets${spread ? ": one color per part" : ""}" data-tip-pos="start">${icon("star")}</span>` + list.map(cs => spread
      ? `<button type="button" class="dev-set" data-spread="${esc(cs.colors.join(","))}" title="${esc(cs.name)}: spread over the parts" aria-label="${esc(cs.name)}, spread over the parts">${cs.colors.map(c => `<i style="--c:${esc(c)}"></i>`).join("")}</button>`
      : `<span class="dev-set" role="group" aria-label="${esc(cs.name)}" title="${esc(cs.name)}">${cs.colors.map(c => `<button type="button" data-rgb="${hexToRgb(c).join(",")}" style="--c:${esc(c)}" aria-label="${esc(cs.name)}: ${esc(c)}"></button>`).join("")}</span>`).join("");
  }

  /* ---------------------------------------------- events */
  sw.addEventListener("change", async () => {
    const on = sw.checked;
    pendingPower = true;
    const ok = await command({ on }, { what: on ? "turn it on" : "turn it off" });
    pendingPower = false;
    if (!ok) render();
  });
  const dragging = new Set();
  for (const r of [bri, kel]) {
    r.addEventListener("pointerdown", () => dragging.add(r));
    r.addEventListener("change", () => { dragging.delete(r); });
    r.addEventListener("blur", () => dragging.delete(r));
  }
  const sendBri = liveSender(b => command({ brightness: b, ...(target ? { entity_id: target } : {}) }, { what: "set the brightness" }));
  bri.addEventListener("input", () => {
    bri._v = null; sliderFill(bri); q(".dev-bri output").textContent = Math.round(+bri.value / 255 * 100) + "%";
    sendBri(+bri.value);
  });
  const sendK = liveSender(k => command({ kelvin: k, ...(target ? { entity_id: target } : {}) }, { what: "set the white temperature" }));
  kel.addEventListener("input", () => {
    q(".dev-white output").textContent = `${Math.round(+kel.value / 50) * 50} K`;
    kel.setAttribute("aria-valuetext", `${kel.value} kelvin`);
    sendK(+kel.value);
  });
  const sendRgb = liveSender(rgb => command({ rgb, ...(target ? { entity_id: target } : {}) }, { what: "set the color" }), 400);
  el.addEventListener("click", e => {
    const t = e.target.closest("[data-t]");
    if (t) { target = t.dataset.t || null; render(); el.querySelector(`[data-t="${CSS.escape(t.dataset.t)}"]`)?.focus(); return; }
    const tg = e.target.closest("[data-toggle]");
    if (tg) { const ent = shown?.entities.find(x => x.entity_id === tg.dataset.toggle); command({ on: !ent?.on, entity_id: tg.dataset.toggle }, { what: "switch it" }); return; }
    const c = e.target.closest("[data-rgb]");
    if (c) { command({ rgb: c.dataset.rgb.split(",").map(Number), ...(target ? { entity_id: target } : {}) }, { what: "set the color" }); return; }
    const k = e.target.closest("[data-k]");
    if (k) { command({ kelvin: +k.dataset.k, ...(target ? { entity_id: target } : {}) }, { what: "set the white" }); return; }
    const sp = e.target.closest("[data-spread]");
    if (sp) {
      const cols = sp.dataset.spread.split(",").map(hexToRgb), ents = (shown?.entities || []).filter(x => x.available !== false);
      ents.forEach((x, i) => command({ rgb: cols[i % cols.length], entity_id: x.entity_id }, { what: "set the colors" }));
      return;
    }
  });
  el.addEventListener("input", e => { if (e.target.matches("[data-pick]")) sendRgb(hexToRgb(e.target.value)); });
  el.addEventListener("change", e => {
    if (e.target.matches("[data-pick]")) sendRgb(hexToRgb(e.target.value));
    if (e.target.matches("[data-part-power]")) command({ on: e.target.checked, entity_id: target }, { what: "switch that part" });
  });
  fx.addEventListener("change", () => { if (fx.value) command({ effect: fx.value, ...(target ? { entity_id: target } : {}) }, { what: "start that effect" }); fx.blur(); });
  q("[data-edit]").onclick = () => onEdit?.(dev);

  const api_ = {
    el,
    get device() { return dev; },
    get status() { return shown; },
    setDevice(d) { dev = d; render(); },
    setStatus(s) { if (!s) return; st = s; if (!inflight) { shown = s; render(); } },
    /** All on / All off: → true | false (error already counted by the caller) */
    async power(on) { if (!shown?.available) return null; pendingPower = true; const ok = await command({ on }, { quiet: true }); pendingPower = false; render(); return ok; },
    refresh() { render(); },
    destroy() { el.remove(); },
  };
  render();
  return api_;
}
