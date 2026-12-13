#!/usr/bin/env node
// Renders the PNG icons from www/icon.svg (run tools/make-icon.py first):
//   favicon-32.png (from favicon.svg), apple-touch-icon.png (180), icon-192.png, icon-512.png
// Uses the headless Chromium from the e2e tests (cd test/e2e && npm install).
//   node tools/render-icons.mjs
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(path.join(ROOT, "test/e2e/package.json"))("playwright");
const data = f => "data:image/svg+xml;base64," + fs.readFileSync(path.join(ROOT, "www", f)).toString("base64");

const b = await chromium.launch();
// the favicon is the bare anvil (favicon.svg, transparent); the app icons are icon.svg
for (const [file, size, src] of [["favicon-32.png", 32, "favicon.svg"], ["apple-touch-icon.png", 180, "icon.svg"], ["icon-192.png", 192, "icon.svg"], ["icon-512.png", 512, "icon.svg"]]) {
  const p = await b.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await p.setContent(`<body style="margin:0"><img src="${data(src)}" width="${size}" height="${size}" style="display:block;image-rendering:pixelated"></body>`);
  await p.waitForFunction(() => document.images[0].complete);
  await p.screenshot({ path: path.join(ROOT, "www", file), omitBackground: true });
  await p.close();
  console.log("wrote www/" + file);
}
await b.close();
