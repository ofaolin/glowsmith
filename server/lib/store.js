// JSON file storage.
//
// - writes are atomic: write <file>.tmp-*, fsync, keep the old file as
//   <file>.bak (hard link, else copy), rename the tmp file over <file>;
// - writes to one file are serialized (one at a time, in call order);
// - a file that exists but can't be parsed is never overwritten: it is
//   loaded from <file>.bak if that parses (read-only), and every write is
//   refused with a clear error until someone fixes or removes the file.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

let tmpSeq = 0;

export class StoreError extends Error {}

export class JsonFile {
  // shallow: update() copies only the top level and its arrays, not every
  // object in them (structuredClone of a file full of layout photos blocks
  // the event loop for ~100 ms per save). Only for stores whose update
  // functions never mutate an existing item in place, they replace, push or
  // splice items (layouts, effects). compact: no indentation (big files).
  constructor(file, defaults, { log, shallow = false, compact = false } = {}) {
    this.file = file;
    this.defaults = defaults;
    this.log = log;
    this.shallow = shallow;
    this.compact = compact;
    this.data = structuredClone(defaults);
    this.corrupt = null;          // message when the file failed to parse
    this.chain = Promise.resolve();
  }

  get name() { return path.basename(this.file); }

  // Loads synchronously (called once at startup).
  load() {
    const main = tryRead(this.file);
    if (main.ok) { this.data = this.#merge(main.value); return this; }
    if (main.missing) {
      // A crash between "copy to .bak" and "rename" can't lose the file (the
      // rename is atomic), but if someone deleted the main file and a backup
      // is around, use it.
      const bak = tryRead(this.file + ".bak");
      if (bak.ok) {
        this.log?.warn(`${this.name} missing, restoring from ${this.name}.bak`);
        this.data = this.#merge(bak.value);
      }
      return this;
    }
    this.corrupt = `${this.name} could not be read (${main.error}); refusing to overwrite it. Fix or remove ${this.file} and restart.`;
    this.log?.error(this.corrupt);
    const bak = tryRead(this.file + ".bak");
    if (bak.ok) {
      this.log?.warn(`using ${this.name}.bak read-only until ${this.name} is fixed`);
      this.data = this.#merge(bak.value);
    }
    return this;
  }

  #merge(v) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return structuredClone(this.defaults);
    return { ...structuredClone(this.defaults), ...v };
  }

  get() { return this.data; }

  // Applies `fn` to a copy of the data and writes it; the in-memory data only
  // changes once the write succeeded. Returns fn's return value.
  update(fn) {
    const run = async () => {
      if (this.corrupt) throw new StoreError(this.corrupt);
      const next = this.shallow ? shallowCopy(this.data) : structuredClone(this.data);
      const ret = await fn(next);
      await writeAtomic(this.file, this.compact ? JSON.stringify(next) : JSON.stringify(next, null, 1));
      this.data = next;
      return ret;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  // Waits for pending writes.
  flush() { return this.chain; }
}

function shallowCopy(d) {
  const o = {};
  for (const [k, v] of Object.entries(d)) o[k] = Array.isArray(v) ? v.slice() : v;
  return o;
}

function tryRead(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); }
  catch (e) { return e.code === "ENOENT" ? { missing: true } : { error: e.message }; }
  try { return { ok: true, value: JSON.parse(text) }; }
  catch (e) { return { error: "invalid JSON: " + e.message }; }
}

export async function writeAtomic(file, text) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++tmpSeq}`;
  let fh;
  try {
    fh = await fsp.open(tmp, "w", 0o644);
    await fh.writeFile(text, "utf8");
    await fh.sync();
    await fh.close(); fh = null;
    await keepBackup(file);
    await fsp.rename(tmp, file);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await fsp.unlink(tmp).catch(() => {});
    throw new StoreError(`could not write ${path.basename(file)}: ${e.message}`);
  }
  // Make the rename durable (best effort; not supported everywhere).
  try { const d = await fsp.open(dir, "r"); try { await d.sync(); } finally { await d.close(); } } catch {}
}

// <file>.bak = the current <file>. A hard link (no copy: layouts.json can be
// tens of MB of photos); the rename that follows gives <file> a new inode, so
// the link keeps the old content. Filesystems without hard links: a copy.
// (Linked under a tmp name first, then renamed over <file>.bak: an existing
// backup is only replaced, never lost, e.g. when <file> itself is missing.)
async function keepBackup(file) {
  const bak = file + ".bak", tmp = `${file}.tmp-${process.pid}-${++tmpSeq}`;
  try { await fsp.link(file, tmp); }
  catch (e) {
    if (e.code === "ENOENT") return;               // no current file: keep the old backup
    try { await fsp.copyFile(file, bak); return; }
    catch (e2) { if (e2.code === "ENOENT") return; throw e2; }
  }
  try { await fsp.rename(tmp, bak); }
  catch (e) { await fsp.unlink(tmp).catch(() => {}); throw e; }
}

// Removes leftover tmp files from a crash.
export function cleanTmp(dir) {
  try {
    for (const f of fs.readdirSync(dir)) if (/\.json\.tmp-\d+-\d+$/.test(f)) fs.rmSync(path.join(dir, f), { force: true });
  } catch {}
}
