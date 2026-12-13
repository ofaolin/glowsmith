// Real test photos (JPEG, see photos/SOURCES.md) decoded to RGBA for Node tests.
// JPEG → PNG conversion uses macOS `sips` (cached in the OS temp dir); returns
// null where `sips` is unavailable so photo tests can skip.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decodePNG } from "./png.js";

export const PHOTO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "photos");

export function listPhotos() {
  return fs.readdirSync(PHOTO_DIR).filter(f => /\.jpe?g$/i.test(f)).sort();
}

export function loadPhoto(name) {
  const src = path.join(PHOTO_DIR, name), st = fs.statSync(src);
  const cache = path.join(os.tmpdir(), "glowsmith-vision", `${name}.${st.size}.png`);
  if (!fs.existsSync(cache)) {
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    try { execFileSync("sips", ["-s", "format", "png", src, "--out", cache], { stdio: "ignore" }); }
    catch { return null; }
  }
  return decodePNG(fs.readFileSync(cache));
}
