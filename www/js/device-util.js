// Home Assistant devices (docs/ARCHITECTURE.md, "Home Assistant devices"):
// pure helpers shared by the dashboard, the add/edit dialog, Settings, Setup
// and Schedules. No DOM work here except small HTML snippets.
import { icon, esc } from "./ui.js";

export const DOMAINS = ["light", "switch", "input_boolean", "fan"];
export const ENTITY_DOMAINS = DOMAINS.join(",");
/** filter chips in the picker: [id, label, domains] */
export const FILTERS = [
  ["all", "All", DOMAINS],
  ["light", "Lights", ["light"]],
  ["switch", "Switches & plugs", ["switch"]],
  ["input_boolean", "Toggles", ["input_boolean"]],
  ["fan", "Fans", ["fan"]],
];
export const MAX_ENTITIES = 16;

/** latest-value sender for sliders: one request at a time, at most one every `gap` ms,
 *  and the last value is always sent (a drag follows on the lights without flooding them) */
export function liveSender(fn, gap = 350) {
  let busy = false, has = false, next, last = 0;
  async function pump() {
    if (busy || !has) return;
    busy = true;
    const wait = last + gap - Date.now(); if (wait > 0) await new Promise(r => setTimeout(r, wait));
    const v = next; has = false; last = Date.now();
    try { await fn(v); } catch { /* fn reports its own errors */ } finally { busy = false; pump(); }
  }
  return v => { next = v; has = true; pump(); };
}

export const domainOf = id => String(id || "").split(".")[0];
/** "light" when every entity is a light, otherwise "switch" (same rule as the server) */
export const kindOf = ids => ids.length && ids.every(id => domainOf(id) === "light") ? "light" : "switch";

export function entityIcon(e) {
  const d = domainOf(e?.entity_id || e);
  if (d === "light") return "bulb";
  if (d === "fan") return "fan";
  if (d === "input_boolean") return "toggle";
  return "plug";
}
export function deviceIcon(device, status) {
  const ids = device?.entities || [];
  if (kindOf(ids) === "light") return "bulb";
  const ds = new Set(ids.map(domainOf));
  return ds.size === 1 ? entityIcon(ids[0]) : "power";
}
export const domainLabel = d => ({ light: "Light", switch: "Switch", input_boolean: "Toggle", fan: "Fan" }[d] || d);

/** capability flags of an entity (from /api/ha/entities or a DeviceStatus entity) */
export function caps(e) {
  const s = e?.supports || {};
  return { brightness: !!s.brightness, rgb: !!s.rgb, kelvin: !!s.kelvin, effect: !!s.effect && (e.effect_list?.length ?? 1) > 0 };
}
const CAP_INFO = [["brightness", "sun", "Dimmable"], ["rgb", "palette", "Color"], ["kelvin", "thermo", "White temperature"], ["effect", "sparkle", "Effects / scenes"]];
/** small capability icons (with an accessible label) */
export function capIcons(e) {
  const c = caps(e), on = CAP_INFO.filter(([k]) => c[k]);
  if (!on.length) return "";
  return `<span class="cap-icons">${on.map(([, ic, label]) => `<span class="cap" data-tip="${esc(label)}">${icon(ic, { size: 16, label })}</span>`).join("")}</span>`;
}
export const capText = e => CAP_INFO.filter(([k]) => caps(e)[k]).map(x => x[2]).join(" · ");

/* ------------------------------------------------------------ colors */
export const hex2 = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
export const rgbToHex = rgb => rgb ? "#" + rgb.map(hex2).join("") : null;
export const hexToRgb = hex => { const m = /^#?([0-9a-f]{6})$/i.exec(hex || ""); if (!m) return null; const n = parseInt(m[1], 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
/** approximate color of a white temperature (Tanner Helland), for swatches and dots */
export function kelvinToRgb(k) {
  const t = Math.max(1000, Math.min(40000, k || 2700)) / 100;
  const r = t <= 66 ? 255 : 329.698727446 * Math.pow(t - 60, -0.1332047592);
  const g = t <= 66 ? 99.4708025861 * Math.log(t) - 161.1195681661 : 288.1221695283 * Math.pow(t - 60, -0.0755148492);
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  return [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))));
}
/** what an entity looks like right now, as a CSS color (null = off/unknown) */
export function entityColor(e) {
  if (!e?.on) return null;
  if (e.rgb) return rgbToHex(e.rgb);
  if (e.kelvin) return rgbToHex(kelvinToRgb(e.kelvin));
  return domainOf(e.entity_id) === "light" ? "#ffd9a0" : null;
}
/** a CSS gradient for a white-temperature slider track */
export function kelvinGradient(min = 2000, max = 6500) {
  const stops = [0, .25, .5, .75, 1].map(f => rgbToHex(kelvinToRgb(min + (max - min) * f)) + " " + f * 100 + "%");
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}
/** quick colors for the swatch rows: [label, rgb] */
export const QUICK_COLORS = [
  ["Red", [255, 0, 0]], ["Orange", [255, 110, 0]], ["Yellow", [255, 200, 0]], ["Green", [0, 255, 40]],
  ["Cyan", [0, 220, 255]], ["Blue", [0, 60, 255]], ["Purple", [150, 0, 255]], ["Pink", [255, 40, 160]],
];
export const WARM_WHITE_K = 2700, COOL_WHITE_K = 5000;

/* ------------------------------------------------------------ names */
/** shorten sibling names: ["Govee strip segment 1", "Govee strip segment 2"] → ["Segment 1", "Segment 2"] */
export function shortNames(names) {
  if (names.length < 2) return names.slice();
  const words = names.map(n => String(n || "").split(/\s+/));
  let k = 0;
  while (words.every(w => w.length > k + 1 && w[k].toLowerCase() === words[0][k].toLowerCase())) k++;
  return words.map((w, i) => {
    // "1" alone says little: keep the word before it ("Segment 1")
    const s = w.slice(/^\d+$/.test(w.slice(k).join(" ")) && k > 0 ? k - 1 : k).join(" ");
    return s ? s[0].toUpperCase() + s.slice(1) : names[i];
  });
}
/** the words every name starts with ("Govee strip"), or "" */
export function commonName(names) {
  if (!names.length) return "";
  if (names.length === 1) return names[0];
  const words = names.map(n => String(n || "").split(/\s+/));
  let k = 0;
  while (words.every(w => w.length > k && w[k].toLowerCase() === words[0][k].toLowerCase())) k++;
  return words[0].slice(0, k).join(" ").replace(/\b(seg(ment)?|part|zone|light|lights)$/i, "").trim();
}

/* ------------------------------------------------------------ grouping */
// Entities HA exposes as siblings (Govee segments: light.govee_strip_seg_1..3). The
// server sends `group` (the HA device id, with `group_name`) when it knows it;
// otherwise siblings are found by a numbered id suffix.
const SIB = /^(.*?)(?:_(?:seg(?:ment)?|part|zone|section|light))?_?(\d{1,2})$/i;
export function groupKey(e) {
  if (e.group) return "g:" + e.group;
  const id = e.entity_id, m = SIB.exec(id.slice(id.indexOf(".") + 1));
  return m && m[1] ? `s:${domainOf(id)}.${m[1]}` : null;
}
/** → [{ key, name, entities: [entity] }] for keys shared by 2+ entities, in list order */
export function findGroups(entities) {
  const by = new Map();
  for (const e of entities) { const k = groupKey(e); if (!k) continue; if (!by.has(k)) by.set(k, []); by.get(k).push(e); }
  return [...by].filter(([, l]) => l.length > 1 && l.length <= MAX_ENTITIES).map(([key, l]) => ({
    key, entities: l, name: l.find(e => e.group_name)?.group_name || commonName(l.map(e => e.name || e.entity_id)) || l[0].name,
  }));
}

/* ------------------------------------------------------------ status */
/**
 * A view of a DeviceStatus for one target: null = every entity together, or one entity_id.
 * → { on, available, brightness, rgb, kelvin, effect, supports, effect_list, min_kelvin, max_kelvin, entities }
 */
export function view(status, target = null) {
  const all = status?.entities || [];
  const ents = target ? all.filter(e => e.entity_id === target) : all;
  const av = ents.filter(e => e.available !== false);
  const lit = av.filter(e => e.on);
  const first = k => lit.map(e => e[k]).find(v => v != null) ?? null;
  const any = k => av.some(e => caps(e)[k]);
  const effects = [...new Set(av.flatMap(e => caps(e).effect ? e.effect_list || [] : []))];
  const effs = [...new Set(lit.map(e => e.effect || ""))];
  const ks = av.filter(e => caps(e).kelvin);
  return {
    entities: ents, available: av.length > 0, on: av.length ? lit.length > 0 : null,
    brightness: lit.length ? Math.max(...lit.map(e => e.brightness ?? 0)) || null : null,
    rgb: first("rgb"), kelvin: first("kelvin"), effect: effs.length === 1 && effs[0] ? effs[0] : null,
    supports: { brightness: any("brightness"), rgb: any("rgb"), kelvin: any("kelvin"), effect: effects.length > 0 },
    effect_list: effects,
    min_kelvin: ks.length ? Math.min(...ks.map(e => e.min_kelvin || 2000)) : 2000,
    max_kelvin: ks.length ? Math.max(...ks.map(e => e.max_kelvin || 6500)) : 6500,
  };
}
/** "On · 80%", "Off", "Unavailable in Home Assistant", … */
export function statusLabel(status) {
  if (!status) return ["unknown", "Checking…"];
  if (!status.available) return ["offline", "Unavailable"];
  const v = view(status);
  const some = status.entities.filter(e => e.available !== false && e.on).length, n = status.entities.length;
  if (!v.on) return ["off", "Off"];
  const bits = [n > 1 && some < n ? `${some} of ${n} on` : "On"];
  if (v.brightness != null) bits.push(Math.round(v.brightness / 255 * 100) + "%");
  if (v.effect) bits.push(v.effect);
  return ["online", bits.join(" · ")];
}
