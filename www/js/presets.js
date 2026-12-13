// Preset/playlist names per controller (from /c/:id/presets.json), cached in
// this browser and fetched one controller at a time (ESP32s are fragile and
// presets.json can be large).
//
//   import { presetList, cachedPresets } from "./presets.js";
//   const list = await presetList(id)          // [{ id, name, playlist: bool }], fresh
//   cachedPresets(id)                           // last seen list or null (instant)

import { wled } from "./api.js";

const KEY = "glowsmith:presetNames:";
let chain = Promise.resolve();
const inflight = new Map();

export function cachedPresets(id) {
  try { return JSON.parse(localStorage.getItem(KEY + id) || "null"); } catch { return null; }
}
function summarize(file) {
  const out = [];
  for (const [k, p] of Object.entries(file || {})) {
    const id = +k;
    if (!id || !p || !p.n) continue;
    if (/ · \d+$/.test(p.n) && !p.playlist) continue;      // frames of studio custom effects
    out.push({ id, name: p.n, playlist: !!p.playlist, ql: p.ql || null });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
export function presetList(id, { maxAgeMs = 0 } = {}) {
  const c = cachedPresets(id);
  if (maxAgeMs && c && Date.now() - (c.at || 0) < maxAgeMs) return Promise.resolve(c.list);
  if (inflight.has(id)) return inflight.get(id);
  const run = () => wled(id).presets().then(file => {
    const list = summarize(file);
    try { localStorage.setItem(KEY + id, JSON.stringify({ at: Date.now(), list })); } catch {}
    return list;
  });
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  inflight.set(id, p);
  p.finally(() => inflight.delete(id)).catch(() => {});
  return p;
}
export function presetName(id, ps) {
  const c = cachedPresets(id); return c?.list?.find(x => x.id === ps)?.name;
}
