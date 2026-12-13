import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JsonFile, StoreError, cleanTmp } from "../lib/store.js";
import { tmpDir, silent } from "./helpers.js";

test("missing file → defaults; update writes atomically and keeps a .bak", async () => {
  const dir = tmpDir();
  const f = path.join(dir, "a.json");
  const s = new JsonFile(f, { items: [] }, { log: silent }).load();
  assert.deepEqual(s.get(), { items: [] });
  await s.update(d => { d.items.push(1); });
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { items: [1] });
  assert.equal(fs.existsSync(f + ".bak"), false);
  await s.update(d => { d.items.push(2); });
  assert.deepEqual(JSON.parse(fs.readFileSync(f + ".bak", "utf8")), { items: [1] });
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { items: [1, 2] });
  assert.deepEqual(fs.readdirSync(dir).filter(x => x.includes(".tmp-")), []);
});

test("writes are serialized in call order, none lost", async () => {
  const f = path.join(tmpDir(), "b.json");
  const s = new JsonFile(f, { n: [] }, { log: silent }).load();
  await Promise.all(Array.from({ length: 50 }, (_, i) => s.update(d => { d.n.push(i); })));
  const data = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(data.n, Array.from({ length: 50 }, (_, i) => i));
  const s2 = new JsonFile(f, { n: [] }, { log: silent }).load();
  assert.equal(s2.get().n.length, 50);
});

test("a failing update changes nothing and later updates still run", async () => {
  const f = path.join(tmpDir(), "c.json");
  const s = new JsonFile(f, { v: 1 }, { log: silent }).load();
  await assert.rejects(s.update(d => { d.v = 2; throw new Error("nope"); }), /nope/);
  assert.equal(s.get().v, 1);
  await s.update(d => { d.v = 3; });
  assert.equal(s.get().v, 3);
});

test("corrupt file: never overwritten, .bak used read-only, writes refused", async () => {
  const dir = tmpDir();
  const f = path.join(dir, "d.json");
  fs.writeFileSync(f + ".bak", JSON.stringify({ v: "from bak" }));
  fs.writeFileSync(f, "{ this is not json");
  const s = new JsonFile(f, { v: null }, { log: silent }).load();
  assert.ok(s.corrupt);
  assert.equal(s.get().v, "from bak");
  await assert.rejects(s.update(d => { d.v = "x"; }), StoreError);
  assert.equal(fs.readFileSync(f, "utf8"), "{ this is not json");
  assert.equal(JSON.parse(fs.readFileSync(f + ".bak", "utf8")).v, "from bak");
});

test("corrupt file without backup: defaults, writes refused", async () => {
  const f = path.join(tmpDir(), "e.json");
  fs.writeFileSync(f, "");
  const s = new JsonFile(f, { v: 0 }, { log: silent }).load();
  assert.ok(s.corrupt);
  assert.equal(s.get().v, 0);
  await assert.rejects(s.update(() => {}), /refusing to overwrite/);
  assert.equal(fs.readFileSync(f, "utf8"), "");
});

test("missing main file with a .bak restores from it", () => {
  const f = path.join(tmpDir(), "g.json");
  fs.writeFileSync(f + ".bak", JSON.stringify({ v: 7 }));
  const s = new JsonFile(f, { v: 0 }, { log: silent }).load();
  assert.equal(s.get().v, 7);
  assert.equal(s.corrupt, null);
});

test("cleanTmp removes leftover tmp files only", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "x.json.tmp-123-4"), "{");
  fs.writeFileSync(path.join(dir, "x.json"), "{}");
  cleanTmp(dir);
  assert.deepEqual(fs.readdirSync(dir), ["x.json"]);
});

test("the .bak keeps the previous content (hard link), also with shallow + compact stores", async () => {
  const dir = tmpDir();
  const f = path.join(dir, "h.json");
  const s = new JsonFile(f, { items: [] }, { log: silent, shallow: true, compact: true }).load();
  await s.update(d => { d.items.push({ v: 1 }); });
  const before = s.get();
  await s.update(d => { d.items[0] = { v: 2 }; d.items.push({ v: 3 }); });
  assert.deepEqual(before.items, [{ v: 1 }], "the previous snapshot is not mutated");
  assert.deepEqual(JSON.parse(fs.readFileSync(f + ".bak", "utf8")), { items: [{ v: 1 }] });
  assert.equal(fs.readFileSync(f, "utf8"), '{"items":[{"v":2},{"v":3}]}');
  await assert.rejects(s.update(d => { d.items.splice(0, 1); throw new Error("nope"); }), /nope/);
  assert.deepEqual(s.get().items, [{ v: 2 }, { v: 3 }], "a failed update changes nothing");
  assert.deepEqual(fs.readdirSync(dir).filter(x => x.includes(".tmp-")), []);
  // writing again doesn't touch the old backup's content through the link
  await s.update(d => { d.items.length = 0; });
  assert.deepEqual(JSON.parse(fs.readFileSync(f + ".bak", "utf8")), { items: [{ v: 2 }, { v: 3 }] });
});

test("missing main file: the first write keeps the .bak it was restored from", async () => {
  const f = path.join(tmpDir(), "i.json");
  fs.writeFileSync(f + ".bak", JSON.stringify({ v: 7 }));
  const s = new JsonFile(f, { v: 0 }, { log: silent }).load();
  await s.update(d => { d.v = 8; });
  assert.equal(JSON.parse(fs.readFileSync(f + ".bak", "utf8")).v, 7);
  assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).v, 8);
});
