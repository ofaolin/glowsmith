// Glowsmith — app shell: a collapsible sidebar (pixel logo, nav, controller
// switcher, connection status, theme + collapse buttons), a slim top bar and a
// bottom tab bar on phones, and the page heading.
//
//   import { mountShell } from "./js/shell.js";
//   const main = mountShell({
//     page: "dashboard" | "layouts" | "schedules" | "shows" | "settings" | "studio",
//     title: "Dashboard",                 // page heading (also the document title)
//     subtitle?: "…",                     // line under the heading
//     actions?: Node | Node[] | html string,   // buttons right of the heading
//     controllerSwitcher?: true | { current: id, href?: id => url },  // sidebar menu of controllers
//     server?: true,                      // false: no server (studio ?host= mode) → no status/switcher
//     pageHead?: true,                    // false: no heading block (page draws its own)
//     wide?: false,                       // true: content uses the full window width
//   });
//   // `main` is the element to render the page into (an existing <main id="main"> is reused,
//   // keeping its children; otherwise one is created).
//
//   setPageTitle(title, subtitle?)  setPageActions(nodes)  setSwitcherCurrent(id)
//
// The sidebar's collapsed state and the theme live in js/theme.js; both are put on
// <html> before first paint by the inline script in each page's <head>.

import { icon, esc, h, openDialog } from "./ui.js";
import { onConnection, subscribe } from "./sse.js";
import { api } from "./api.js";
import { THEMES, getTheme, setTheme, isCollapsed, setCollapsed } from "./theme.js";

// Running from the pre-rename image: say where Glowsmith lives now (hidden for a week when dismissed)
const MOVED_KEY = "glowsmith:movedNoticeHidden";
async function movedNotice(main) {
  let r; try { r = await api.health(); } catch { return; }
  if (!r?.oldImage) return;
  try { if (Date.now() - (+localStorage.getItem(MOVED_KEY) || 0) < 7 * 864e5) return; } catch {}
  const el = h("div", { class: "moved-note", role: "status" });
  el.innerHTML = `<div><b>Glowsmith has a new home.</b> This server runs the old image, <code>${esc(r.oldImage)}</code>, which will stop getting
    updates. Change the image to <code>${esc(r.image)}</code> and pull again: keep your volume and settings as they are, and everything stays.
    <a href="${GITHUB_URL}#upgrading-from-the-old-name-30" target="_blank" rel="noopener">How to switch</a></div>
    <button class="btn btn-sm btn-ghost" type="button" aria-label="Hide for a week">Later</button>`;
  el.querySelector("button").onclick = () => { try { localStorage.setItem(MOVED_KEY, String(Date.now())); } catch {} el.remove(); };
  main.prepend(el);
}
// the Studio link goes straight back to the controller used last (studio.html alone picks one too)
const lastStudioHref = () => { let c = null; try { c = localStorage.getItem("glowsmith:lastStudio"); } catch {} return c ? "studio.html?c=" + encodeURIComponent(c) : "studio.html"; };
const navHref = (k, href) => (k === "studio" ? lastStudioHref() : href);
const NAV = [
  ["dashboard", "Dashboard", "index.html", "house"],
  ["studio", "Forge", "studio.html", "anvil"],     // studio.html without ?c= opens the controller you used last
  ["layouts", "Layouts", "layout.html", "layout"],
  ["schedules", "Schedules", "schedules.html", "clock"],
  ["shows", "Shows", "shows.html", "music"],
  ["settings", "Settings", "settings.html", "settings"],
];
const phone = matchMedia("(max-width: 760px)");
export const GITHUB_URL = "https://github.com/ofaolin/glowsmith";
export const COFFEE_NAME = "tylerphalen";
const COFFEE_URL = "https://buymeacoffee.com/" + COFFEE_NAME;
let headEl = null, switcher = null;

export function mountShell({ page = "", title = "", subtitle = "", actions = null, controllerSwitcher = false, server = true, pageHead = true, wide = false } = {}) {
  document.body.classList.add("has-tabbar", "page-" + (page || "x"));
  if (title) document.title = title + " · Glowsmith";
  const root = document.documentElement;
  if (!root.dataset.sidebar) root.dataset.sidebar = innerWidth < 1100 ? "collapsed" : "expanded";   // page without the head script
  const brand = `<a class="brand" href="index.html" aria-label="Glowsmith for WLED, dashboard">
        <img class="brand-mark" src="anvil.svg" alt="" width="36" height="24">
        <span class="brand-word"><b><span>GLOW</span>SMITH</b><small>for WLED</small></span></a>`;

  // sidebar (tablets + desktop)
  const side = h("nav", { class: "sidebar", id: "app-sidebar", "aria-label": "Main" });
  side.innerHTML = `
    <div class="sb-head">${brand}</div>
    <div class="sb-section">${NAV.map(([k, label, href0, ic], _, __, href = navHref(k, href0)) =>
      `<a class="sb-item" href="${href}" data-sb-tip="${label}"${k === page ? ' aria-current="page"' : ""}>${icon(ic)}<span class="sb-text">${label}</span></a>`).join("")}</div>
    <div class="sb-section sb-ctx" hidden><span class="sb-label" aria-hidden="true">Controller</span></div>
    <div class="sb-foot"></div>`;
  const foot = side.querySelector(".sb-foot"), ctx = side.querySelector(".sb-ctx");

  // phone top bar
  const header = h("header", { class: "app-header" });
  header.innerHTML = `<div class="app-header-inner">${brand}<div class="header-tools"></div></div>`;
  const tools = header.querySelector(".header-tools");

  const skip = h("a", { class: "skip-link", href: "#main" }, "Skip to content");
  document.body.prepend(skip, side, header);

  // phone tab bar
  const tabbar = h("nav", { class: "tabbar", "aria-label": "Main" });
  tabbar.innerHTML = NAV.map(([k, label, href0, ic], _, __, href = navHref(k, href0)) =>
    `<a class="tab-link" href="${href}"${k === page ? ' aria-current="page"' : ""}><span class="tab-ind"></span>${icon(ic, { size: 16 })}<span>${label}</span></a>`).join("");
  document.body.append(tabbar);

  // the tools live in the sidebar, or in the top bar on phones (one copy of each)
  const conn = server ? makeConn() : null;
  if (server && controllerSwitcher) switcher = makeSwitcher(controllerSwitcher === true ? {} : controllerSwitcher);
  const theme = makeThemeButton();
  const collapse = h("button", { class: "sb-item sb-collapse", type: "button", "aria-controls": "app-sidebar", "aria-keyshortcuts": "Control+\\ Meta+\\" });
  const syncCollapse = () => {
    const c = isCollapsed(), label = c ? "Expand sidebar" : "Collapse sidebar";
    collapse.setAttribute("aria-expanded", String(!c));
    collapse.innerHTML = `${icon("sidebar")}<span class="sb-text">${label}</span>`;
    collapse.dataset.sbTip = label + " (Ctrl+\\)";
  };
  syncCollapse();
  collapse.onclick = () => { setCollapsed(!isCollapsed()); };
  document.addEventListener("sidebarchange", syncCollapse);
  addEventListener("keydown", e => {
    if (e.key === "\\" && (e.ctrlKey || e.metaKey) && !e.altKey && !phone.matches) { e.preventDefault(); setCollapsed(!isCollapsed()); }
  });
  // the project's GitHub page, and Buy me a coffee (a pop-over with the payment page): one row of icons
  // under Collapse sidebar, stacked in the collapsed rail
  const links = h("div", { class: "sb-links" });
  links.innerHTML = `<a class="sb-item" href="${GITHUB_URL}" target="_blank" rel="noopener" aria-label="Glowsmith on GitHub" data-sb-tip="Glowsmith on GitHub">${icon("github")}</a>
    <button class="sb-item sb-coffee" type="button" aria-label="Buy me a coffee" data-sb-tip="Buy me a coffee">${icon("coffee")}</button>`;
  links.querySelector(".sb-coffee").onclick = openCoffee;
  const place = () => {
    closeMenus();
    if (phone.matches) tools.append(...[switcher?.el, conn, theme.el].filter(Boolean));
    else {
      if (switcher) { ctx.append(switcher.el); ctx.hidden = false; }
      foot.append(...[conn, theme.el, collapse, links].filter(Boolean));
    }
  };
  place();
  phone.addEventListener("change", place);
  railTips(side);

  // main
  let main = document.getElementById("main");
  if (!main) { main = h("main", { id: "main" }); document.body.insertBefore(main, tabbar); }
  main.classList.add("app-main"); if (wide) main.classList.add("wide");
  main.tabIndex = -1;
  if (pageHead) {
    headEl = h("div", { class: "page-head" });
    headEl.innerHTML = `<div class="titles"><h1></h1><p class="sub"></p></div><div class="page-actions"></div>`;
    main.prepend(headEl);
    setPageTitle(title, subtitle);
    setPageActions(actions);
    if (server) movedNotice(main);
  }
  return main;
}

export function setPageTitle(title, subtitle = "") {
  if (!headEl) return;
  headEl.querySelector("h1").textContent = title || "";
  const sub = headEl.querySelector(".sub"); sub.textContent = subtitle || ""; sub.hidden = !subtitle;
}
export function setPageActions(actions) {
  if (!headEl) return;
  const box = headEl.querySelector(".page-actions");
  box.replaceChildren();
  if (typeof actions === "string") box.innerHTML = actions;
  else if (actions) box.append(...[].concat(actions));
  box.hidden = !box.childNodes.length;
}
export function setSwitcherCurrent(id) { switcher?.setCurrent(id); }

/* ---------------- tooltips for the collapsed rail ---------------- */
function railTips(side) {
  let tip = null, on = null;
  const hide = () => { tip?.remove(); tip = null; on = null; };
  const show = el => {
    if ((!isCollapsed() && !el.closest(".sb-links")) || el === on) return;      // icon-only links: a tip either way
    hide(); on = el;
    const r = el.getBoundingClientRect();
    tip = h("div", { class: "sb-tip", "aria-hidden": "true" }, el.dataset.sbTip);
    tip.style.left = (r.right + 10) + "px"; tip.style.top = (r.top + r.height / 2) + "px";
    document.body.append(tip);
  };
  side.addEventListener("pointerover", e => { const el = e.target.closest("[data-sb-tip]"); el ? show(el) : hide(); });
  side.addEventListener("pointerleave", hide);
  side.addEventListener("focusin", e => { const el = e.target.closest("[data-sb-tip]"); if (el?.matches(":focus-visible")) show(el); });
  side.addEventListener("focusout", hide);
  side.addEventListener("scroll", hide, { passive: true });
  side.addEventListener("click", hide);
  document.addEventListener("sidebarchange", hide);
}

/* ---------------- popover menus (fixed to the viewport, so the sidebar can't clip them) ---------------- */
let openMenu = null;
function closeMenus(focusBtn) { openMenu?.close(focusBtn); }
export function popover(btn, html, { onKey } = {}) {
  closeMenus();
  const menu = h("div", { class: "menu shell-menu", role: "menu" });
  menu.innerHTML = html;
  document.body.append(menu);
  const r = btn.getBoundingClientRect(), mw = menu.offsetWidth, mh = menu.offsetHeight, inSide = !!btn.closest(".sidebar");
  let left, top;
  if (inSide && isCollapsed()) { left = r.right + 10; top = r.top; }
  else if (inSide) { left = r.left; top = r.bottom + 6; if (top + mh > innerHeight - 8) top = r.top - mh - 6; }
  else { left = r.right - mw; top = r.bottom + 6; }
  menu.style.left = Math.max(8, Math.min(left, innerWidth - mw - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(top, innerHeight - mh - 8)) + "px";
  btn.setAttribute("aria-expanded", "true");
  const outside = e => { if (!menu.contains(e.target) && !btn.contains(e.target)) close(); };
  const onResize = () => close();
  function close(focusBtn) {
    if (openMenu?.menu !== menu) return;
    openMenu = null; menu.remove(); btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", outside, true);
    removeEventListener("resize", onResize);
    if (focusBtn) btn.focus();
  }
  openMenu = { menu, btn, close };
  document.addEventListener("pointerdown", outside, true);
  addEventListener("resize", onResize);
  menu.addEventListener("keydown", e => {
    const items = [...menu.querySelectorAll(".menu-item[href], button.menu-item")], i = items.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); close(true); }
    else if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === "Home") { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); items.at(-1)?.focus(); }
    else if (e.key === "Tab") close();
    else onKey?.(e);
  });
  (menu.querySelector('[aria-current="true"], [aria-checked="true"]') || menu.querySelector(".menu-item[href], button.menu-item"))?.focus();
  return openMenu;
}

/* ---------------- theme quick switch ---------------- */
function makeThemeButton() {
  const btn = h("button", { class: "sb-item sb-theme", type: "button", "aria-haspopup": "menu", "aria-expanded": "false" });
  const render = () => {
    const t = THEMES.find(x => x.id === getTheme());
    btn.innerHTML = `${icon("contrast")}<span class="sb-text">Theme</span><span class="sb-meta">${esc(t.name)}</span>`;
    btn.setAttribute("aria-label", "Theme: " + t.name + ". Change theme");
    btn.dataset.sbTip = "Theme: " + t.name;
  };
  render();
  document.addEventListener("themechange", render);
  btn.onclick = () => {
    if (openMenu?.btn === btn) return closeMenus();
    const cur = getTheme();
    const m = popover(btn, `<div class="menu-label px-label">Theme</div>` + THEMES.map(t =>
      `<button class="menu-item" type="button" role="menuitemradio" aria-checked="${t.id === cur}" data-theme-id="${t.id}">
        <span class="theme-swatch" style="--sw-bg:${t.chrome};--sw-accent:${t.accent}"><i></i><i></i></span><span class="grow">${t.name}</span>${t.id === cur ? icon("check") : ""}</button>`).join("") +
      `<div class="menu-sep"></div><a class="menu-item" role="menuitem" href="settings.html#appearance">${icon("settings")}<span>Appearance settings</span></a>`);
    m.menu.addEventListener("click", e => {
      const it = e.target.closest("[data-theme-id]"); if (!it) return;
      setTheme(it.dataset.themeId); m.close(true);
    });
  };
  return { el: btn };
}

/* ---------------- connection indicator ---------------- */
function makeConn() {
  const el = h("div", { class: "conn", role: "status", "aria-live": "polite" });
  el.innerHTML = `<span class="status-dot" data-state="connecting"></span><span class="conn-text">Connecting…</span>`;
  const dot = el.firstElementChild, text = el.lastElementChild;
  let t = 0, t2 = 0, wasOpen = false;
  const show = s => {
    const [st, label, tip] = s === "open" ? ["live", "Live", "Connected to the Glowsmith server: changes show up live"]
      : s === "connecting" ? ["connecting", "Connecting…", "Connecting to the Glowsmith server…"]
      : ["error", "Offline", "Can't reach the Glowsmith server. Retrying…"];
    dot.dataset.state = st; text.textContent = label; el.title = tip; el.setAttribute("aria-label", tip);
    el.dataset.sbTip = "Server: " + label;
  };
  el.dataset.sbTip = "Server: Connecting…";
  onConnection(s => {
    clearTimeout(t); clearTimeout(t2);
    if (s === "open") { wasOpen = true; show("open"); return; }
    // a short blip while reconnecting shouldn't flash red…
    t = setTimeout(() => show(s), s === "closed" ? 1500 : 800);
    // …but the browser keeps an EventSource "connecting" forever while the server is down:
    // after losing a connection, 5 s without getting it back is offline
    if (s === "connecting" && wasOpen) t2 = setTimeout(() => show("closed"), 5000);
  });
  return el;
}

/* ---------------- controller switcher ---------------- */
function makeSwitcher({ current = null, href = id => "studio.html?c=" + encodeURIComponent(id) } = {}) {
  const wrap = h("div", { class: "switcher", style: { position: "relative", minWidth: "0" } });
  const btn = h("button", { class: "btn btn-subtle btn-sm switcher-btn", type: "button", "aria-haspopup": "menu", "aria-expanded": "false" });
  wrap.append(btn);
  let list = [], cur = current;
  const render = () => {
    const c = list.find(x => x.id === cur);
    btn.innerHTML = `<span class="swatch" style="background:${esc(c?.color || "var(--faint)")}"></span><span class="truncate" style="max-width:150px">${esc(c ? c.name : "Controllers")}</span>${icon("chevron-down")}`;
    btn.setAttribute("aria-label", (c ? "Controller: " + c.name : "Choose a controller") + ". Switch controller");
    btn.dataset.sbTip = c ? "Controller: " + c.name : "Choose a controller";
  };
  render();
  const load = () => api.controllers.list().then(d => { list = d.controllers.slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); render(); }).catch(() => {});
  load();
  subscribe("controllers", d => { list = (Array.isArray(d) ? d : d?.controllers || list).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); render(); });

  btn.onclick = () => {
    if (openMenu?.btn === btn) return closeMenus();
    popover(btn, `<div class="menu-label px-label">Controllers</div>` +
      (list.map(c => `<a class="menu-item" role="menuitem" href="${esc(href(c.id))}"${c.id === cur ? ' aria-current="true"' : ""}>
        <span class="swatch" style="background:${esc(c.color || "var(--accent)")}"></span><span class="truncate grow">${esc(c.name)}</span>${c.id === cur ? icon("check") : ""}</a>`).join("")
      || `<div class="menu-item dim" style="cursor:default">No controllers yet</div>`) +
      // pinned under the list: with many controllers only the list scrolls
      `<div class="menu-foot"><div class="menu-sep"></div><a class="menu-item" role="menuitem" href="index.html">${icon("house")}<span>All controllers</span></a>
       <a class="menu-item" role="menuitem" href="settings.html#controllers">${icon("plus")}<span>Add a controller</span></a></div>`);
  };
  return { el: wrap, setCurrent(id) { cur = id; render(); }, reload: load };
}

/* ---------------- Buy me a coffee ---------------- */
// Buy Me a Coffee's embeddable page (the profile page itself can't be shown in a frame), loaded
// only when opened: nothing goes to buymeacoffee.com until someone taps the button.
let coffeeDlg = null;
export function openCoffee() {
  if (!coffeeDlg) {
    coffeeDlg = h("dialog", { class: "dialog coffee-dialog", "aria-labelledby": "coffee-t" });
    coffeeDlg.innerHTML = `<div class="dialog-head"><h2 id="coffee-t">${icon("coffee")} Buy me a coffee</h2>
        <button class="icon-btn icon-btn-sm ghost" type="button" data-close aria-label="Close">${icon("x")}</button></div>
      <div class="dialog-body coffee-body"><p class="coffee-load dim small">Loading Buy Me a Coffee…</p></div>
      <div class="dialog-foot"><span class="dim small coffee-thanks">Thanks for keeping the lights on.</span>
        <a class="btn btn-sm btn-subtle" href="${COFFEE_URL}" target="_blank" rel="noopener">Open in a new tab ${icon("external")}</a>
        <button class="btn btn-sm btn-primary" type="button" data-close>Done</button></div>`;
    coffeeDlg.addEventListener("click", e => { if (e.target.closest("[data-close]")) coffeeDlg.close(); });
    document.body.append(coffeeDlg);
  }
  const body = coffeeDlg.querySelector(".coffee-body");
  if (!body.querySelector("iframe")) {
    const f = h("iframe", { title: "Buy me a coffee", src: `https://buymeacoffee.com/widget/page/${COFFEE_NAME}?description=${encodeURIComponent("Support Glowsmith")}&color=%235F7FFF`,
      allow: "payment", referrerpolicy: "strict-origin-when-cross-origin" });
    f.addEventListener("load", () => body.classList.add("loaded"), { once: true });
    body.append(f);
  }
  openDialog(coffeeDlg);
}

