// sendFileRange: the song (and stems) downloads: ranges, conditional GETs, and
// files closed when a download is cut off.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { sendFileRange } from "../lib/http-util.js";
import { request, tmpDir, delay } from "./helpers.js";

async function serve(t, file, opts) {
  const srv = http.createServer((req, res) => sendFileRange(req, res, file, "audio/mpeg", {}, opts).catch(() => { res.statusCode = 500; res.end(); }));
  await new Promise(r => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }));
  return `http://127.0.0.1:${srv.address().port}`;
}
const song = size => { const f = path.join(tmpDir(), "song.mp3"); fs.writeFileSync(f, Buffer.alloc(size, 7)); return f; };

test("sendFileRange: a download cut off part way closes the file", async t => {
  const streams = [];
  const orig = fs.createReadStream;
  fs.createReadStream = (...a) => { const s = orig(...a); streams.push(s); return s; };
  t.after(() => { fs.createReadStream = orig; });
  const base = await serve(t, song(20e6));
  for (let i = 0; i < 3; i++) {
    await new Promise(r => {
      const q = http.get(`${base}/`, res => res.once("data", () => { q.destroy(); r(); }));
      q.on("error", () => {});
    });
  }
  for (let i = 0; i < 50 && !streams.every(s => s.destroyed); i++) await delay(20);
  assert.equal(streams.length, 3);
  assert.ok(streams.every(s => s.destroyed && s.closed !== false), "every read stream closed");
});

test("sendFileRange: ETag / Last-Modified, 304 when current; nosniff; no-cache unless immutable", async t => {
  const file = song(1000);
  const base = await serve(t, file);
  let r = await request(base, "/");
  assert.equal(r.status, 200);
  const etag = r.headers.etag, lm = r.headers["last-modified"];
  assert.match(etag, /^"[0-9a-z]+-[0-9a-z]+"$/);
  assert.ok(lm);
  assert.equal(r.headers["cache-control"], "no-cache");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  r = await request(base, "/", { headers: { "if-none-match": etag } });
  assert.equal(r.status, 304);
  assert.equal(r.headers.etag, etag);
  r = await request(base, "/", { headers: { "if-none-match": `W/${etag}` } });
  assert.equal(r.status, 304, "a weak match counts for GET");
  r = await request(base, "/", { headers: { "if-none-match": '"other"', "if-modified-since": lm } });
  assert.equal(r.status, 200, "If-None-Match decides when both are sent");
  r = await request(base, "/", { headers: { "if-modified-since": lm } });
  assert.equal(r.status, 304);
  r = await request(base, "/", { headers: { "if-modified-since": new Date(Date.parse(lm) - 60000).toUTCString() } });
  assert.equal(r.status, 200);
  // ranges as before; If-Range with an old validator: the whole file
  r = await request(base, "/", { headers: { range: "bytes=10-19" } });
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], "bytes 10-19/1000");
  r = await request(base, "/", { headers: { range: "bytes=10-19", "if-range": '"old"' } });
  assert.equal(r.status, 200);
  assert.equal(Number(r.headers["content-length"]), 1000);
  // the file changes: a new validator
  fs.writeFileSync(file, Buffer.alloc(1001, 1));
  r = await request(base, "/", { headers: { "if-none-match": etag } });
  assert.equal(r.status, 200);
  assert.notEqual(r.headers.etag, etag);

  const imm = await serve(t, file, { immutable: true });
  r = await request(imm, "/");
  assert.equal(r.headers["cache-control"], "max-age=31536000, immutable");
});
