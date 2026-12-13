// Glowsmith — themes and the sidebar's collapsed state, per browser.
//
// Both are applied before first paint by the inline script in each page's <head>
// (it sets <html data-theme> and, on pages with the app shell, <html data-sidebar>);
// this module changes them later and keeps open tabs in sync.
//
//   THEMES                     [{ id, name, note, light?, chrome, accent }]
//   getTheme() → id            setTheme(id)  (persists, dispatches "themechange")
//   themeChosen() → bool       false until the user picks one (until then: Ember, DEFAULT_THEME)
//   onThemeChange(fn) → unsub  fn(id)
//   cssVar(name, fallback)     a token's current value on <html>
//   isCollapsed() / setCollapsed(bool)  (persists; dispatches "sidebarchange")
//
// Canvases: read tokens with cssVar("--canvas-bg") etc. and redraw on
//   document.addEventListener("themechange", e => e.detail.theme)

export const THEMES = [
  { id: "ember", name: "Ember", note: "Warm charcoal, amber accent.", chrome: "#14110e", accent: "#ff9e45" },
  { id: "midnight", name: "Midnight", note: "Deep navy, blue accent. The original look.", chrome: "#0f121a", accent: "#6aa8ff" },
  { id: "graphite", name: "Graphite", note: "Neutral near-black, violet accent.", chrome: "#0f0f10", accent: "#a594ff" },
  { id: "aurora", name: "Aurora", note: "Teal night, cyan-teal accent.", chrome: "#0b1518", accent: "#3ddbc6" },
  { id: "daylight", name: "Daylight", note: "Light, with the lights still on dark.", light: true, chrome: "#eceef2", accent: "#2463d8" },
];
const IDS = THEMES.map(t => t.id);
const KEY_THEME = "wledStudio:theme", KEY_SIDEBAR = "wledStudio:sidebar";
const root = document.documentElement;

const read = k => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode: this tab only */ } };
export const DEFAULT_THEME = "ember";      // Glowsmith's warm look; the inline <head> scripts use the same default

export const getTheme = () => IDS.includes(root.dataset.theme) ? root.dataset.theme : DEFAULT_THEME;
export const themeChosen = () => IDS.includes(read(KEY_THEME));

function apply(id) {
  if (!IDS.includes(id)) id = DEFAULT_THEME;
  if (root.dataset.theme === id) return;
  // switch colors at once: no half-second of buttons fading between themes
  root.classList.add("theme-switching");
  root.dataset.theme = id;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = THEMES.find(t => t.id === id).chrome;
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("theme-switching")));
  document.dispatchEvent(new CustomEvent("themechange", { detail: { theme: id } }));
}
export function setTheme(id) { write(KEY_THEME, id); apply(id); }
export function onThemeChange(fn) { const f = e => fn(e.detail.theme); document.addEventListener("themechange", f); return () => document.removeEventListener("themechange", f); }
export const cssVar = (name, fallback = "") => getComputedStyle(root).getPropertyValue(name).trim() || fallback;

export const isCollapsed = () => root.dataset.sidebar === "collapsed";
export function setCollapsed(on, { persist = true } = {}) {
  if (persist) write(KEY_SIDEBAR, on ? "collapsed" : "expanded");
  if (isCollapsed() === on) return;
  root.classList.add("sb-anim");
  root.dataset.sidebar = on ? "collapsed" : "expanded";
  clearTimeout(setCollapsed.t); setCollapsed.t = setTimeout(() => root.classList.remove("sb-anim"), 400);
  document.dispatchEvent(new CustomEvent("sidebarchange", { detail: { collapsed: on } }));
}

// other tabs of the studio
addEventListener("storage", e => {
  if (e.key === KEY_THEME) apply(IDS.includes(e.newValue) ? e.newValue : DEFAULT_THEME);
  if (e.key === KEY_SIDEBAR && root.dataset.sidebar && (e.newValue === "collapsed" || e.newValue === "expanded")) setCollapsed(e.newValue === "collapsed", { persist: false });
});

// Animated effect previews in the studio (its drawing/strip and the effect picker).
// On unless turned off in Settings → Appearance (or the device asks for reduced motion).
const KEY_ANIM = "wledStudio:animate";
export const getAnimatePreviews = () => { const v = read(KEY_ANIM); return v === "on" ? true : v === "off" ? false : !matchMedia("(prefers-reduced-motion: reduce)").matches; };
export function setAnimatePreviews(on) { write(KEY_ANIM, on ? "on" : "off"); }

