// The timeline editor's house preview: your layouts, placed as on the
// dashboard's layout view (the saved view "main", or side by side), lit by the
// preview engines' frames. Only layouts with a controller of this show.
//
//   const house = await housePreview(el, { controllerIds });   // null: no layout has these controllers
//   house.setFrame(controllerId, rgb, leds);  house.destroy();
import { api } from "./api.js";
import { LayoutView } from "./layout/view.js";
import { normalizeLayout } from "./layout/model.js";
import { composeView, defaultItems } from "./layout/compose.js";

export async function housePreview(el, { controllerIds, controllerColors = {} }) {
  const want = new Set(controllerIds);
  const [{ layouts: list }, { views }] = await Promise.all([api.layouts.list(), api.views.list().catch(() => ({ views: [] }))]);
  const mine = list.filter(l => (l.controllers || []).some(id => want.has(id)));
  if (!mine.length) return null;
  const byId = new Map();
  await Promise.all(mine.map(async l => { try { byId.set(l.id, normalizeLayout(await api.layouts.get(l.id))); } catch {} }));
  if (!byId.size) return null;
  const saved = views.find(v => v.id === "main");
  let items = saved?.items?.filter(it => byId.has(it.layoutId)) || [];
  if (!items.length) items = defaultItems([...byId.values()]);
  const comp = composeView(items, byId, { name: "Your house" });
  const view = new LayoutView(el, { panZoom: true, showPaths: false, controllerColors, padding: 12 });
  view.setLayout(comp);
  view.setMode("preview");
  view.fit();
  const ro = new ResizeObserver(() => view.fit());
  ro.observe(el);
  return {
    layouts: [...byId.values()].map(l => l.name),
    setFrame: (id, rgb, leds) => view.setFrame(id, rgb, leds),
    destroy() { ro.disconnect(); view.destroy(); },
  };
}
