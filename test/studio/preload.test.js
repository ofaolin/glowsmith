// The editor's <link rel="modulepreload"> list (www/timeline.html): every module named exists and is
// in the editor's import graph (a stale one would fetch for nothing; a missing deep one loads a level late).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WWW = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../www");
const IMPORT = /(?:^|\n)\s*import\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g;

// the static import graph from an entry (relative specifiers only), as paths relative to www/
function graph(entry) {
  const seen = new Set();
  const walk = file => {
    const rel = path.relative(WWW, file);
    if (seen.has(rel) || !fs.existsSync(file)) return;
    seen.add(rel);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(IMPORT)) if (m[1].startsWith(".")) walk(path.resolve(path.dirname(file), m[1]));
  };
  walk(entry);
  return seen;
}

test("timeline.html preloads modules the editor imports, and the deep ones", () => {
  const html = fs.readFileSync(path.join(WWW, "timeline.html"), "utf8");
  const hrefs = [...html.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map(m => m[1]);
  assert.ok(hrefs.length >= 10);
  const g = graph(path.join(WWW, "js/timeline.js"));
  for (const h of hrefs) {
    assert.ok(fs.existsSync(path.join(WWW, h)), `${h} exists`);
    assert.ok(g.has(h), `${h} is imported by the editor`);
  }
  for (const deep of ["js/layout/view.js", "js/live.js", "js/stems-analysis.js", "js/house-map.js"]) assert.ok(hrefs.includes(deep), `${deep} preloaded`);
  assert.ok(!hrefs.includes("js/beats-worker.js"), "a module worker can't be preloaded as a module");
});
