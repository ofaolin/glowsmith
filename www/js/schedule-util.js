// Human-readable schedule triggers and actions (shared by Dashboard and Schedules).
import { fmt, DAYS } from "./ui.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function daysText(days = []) {
  const d = [...new Set(days)].sort();
  if (d.length === 7) return "Every day";
  if (!d.length) return "No days";
  if (d.join() === "1,2,3,4,5") return "Weekdays";
  if (d.join() === "0,6") return "Weekends";
  return d.map(i => DAYS[i]).join(", ");
}
export function triggerText(t) {
  if (!t) return "";
  if (t.type === "sun") {
    const ev = t.event === "sunrise" ? "sunrise" : "sunset";
    const off = +t.offsetMin || 0;
    return off ? `${fmt.offset(off)} ${ev}` : `At ${ev}`;
  }
  return fmt.hhmm(t.time);
}
export function seasonText(s) {
  if (!s) return "";
  const f = ([m, d]) => `${MONTHS[(+m || 1) - 1]} ${+d}`;
  return `${f(s.from.split("-"))} – ${f(s.to.split("-"))}`;
}
/** presetName(ps) → string|undefined; showName(showId) → string|undefined */
export function actionText(a, presetName, showName) {
  if (!a) return "";
  if (a.type === "show") {
    const names = (a.shows || []).map(id => showName?.(id)).filter(Boolean);
    const what = a.shows?.length === 1 ? (names[0] ? `Play “${names[0]}”` : "Play a show") : `Play ${a.shows?.length || 0} shows`;
    return what + (a.loop ? " on repeat" : "") + (a.until ? ` until ${fmt.hhmm(a.until)}` : "");
  }
  if (a.type === "show-stop") return "Stop the show";
  if (a.type === "power") return a.on ? "Turn on" : "Turn off";
  if (a.type === "brightness") return `Brightness ${fmt.pct(a.bri ?? 128)}`;
  if (a.type === "preset") { const n = presetName?.(a.ps); return n ? `Play “${n}”` : `Play preset ${a.ps}`; }
  if (a.type === "state") return "Set a state";
  if (a.type === "light") {
    const what = a.effect ? `Scene “${a.effect}”` : a.kelvin ? `White ${a.kelvin} K` : a.rgb ? `Color ${colorName(a.rgb)}` : "Lights on";
    return a.bri != null ? `${what} at ${fmt.pct(a.bri)}` : what;
  }
  return a.type;
}
export function actionIcon(a) {
  return !a ? "dot" : a.type === "show" ? "music" : a.type === "show-stop" ? "stop" : a.type === "power" ? "power" : a.type === "brightness" ? "sun" : a.type === "preset" ? "play" : a.type === "light" ? "bulb" : "sparkle";
}
const NAMED = [["red", [255, 0, 0]], ["orange", [255, 110, 0]], ["yellow", [255, 200, 0]], ["green", [0, 255, 40]], ["cyan", [0, 220, 255]], ["blue", [0, 60, 255]],
  ["purple", [150, 0, 255]], ["pink", [255, 40, 160]], ["white", [255, 255, 255]], ["warm white", [255, 170, 90]]];
/** a friendly name for an RGB color: the nearest named one if it's close, else #rrggbb */
export function colorName(rgb) {
  let best = null, bd = Infinity;
  for (const [n, c] of NAMED) { const d = Math.hypot(c[0] - rgb[0], c[1] - rgb[1], c[2] - rgb[2]); if (d < bd) { bd = d; best = n; } }
  return bd < 40 ? best : "#" + rgb.map(v => Math.round(v).toString(16).padStart(2, "0")).join("");
}
/** the targets of a schedule as text: "Roofline", "Roofline + Porch strip", "3 controllers + 2 devices" */
export function targetsText(s, ctlName, devName) {
  if (s.action?.type === "show" || s.action?.type === "show-stop") return "Shows";
  const c = s.controllers || [], d = s.devices || [];
  const names = [...c.map(ctlName), ...d.map(devName)];
  if (names.length <= 2) return names.join(" + ") || "Nothing";
  const parts = [];
  if (c.length) parts.push(c.length === 1 ? ctlName(c[0]) : `${c.length} controllers`);
  if (d.length) parts.push(d.length === 1 ? devName(d[0]) : `${d.length} devices`);
  return parts.join(" + ");
}
export function triggerIcon(t) { return t?.type === "sun" ? (t.event === "sunrise" ? "sunrise" : "sunset") : "clock"; }
