import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FseqReader, parseFseqHeader, mediaName, hasZstd } from "../lib/fseq.js";
import { ddpPackets, parseDdp, DDP_MAX_DATA } from "../lib/ddp.js";
import { makeFseq, pattern } from "./fseq-helpers.js";
import { tmpDir } from "./helpers.js";

function write(buf) {
  const f = path.join(tmpDir(), "s.fseq");
  fs.writeFileSync(f, buf);
  return f;
}
function readAll(file) {
  const r = FseqReader.open(file);
  try { return { r, frames: Array.from({ length: r.frames }, (_, i) => Buffer.from(r.read(i))) }; }
  finally { r.close(); }
}

for (const [label, opts] of [
  ["v1", { version: 1 }],
  ["v2 uncompressed", { version: 2 }],
  ["v2 zlib", { version: 2, compression: "zlib", framesPerBlock: 3 }],
  ["v2 zlib with unused block slots", { version: 2, compression: "zlib", framesPerBlock: 4, emptyBlocks: 5 }],
  ["v2 zstd", { version: 2, compression: "zstd", framesPerBlock: 5 }],
]) {
  test(`reads ${label} frames`, { skip: opts.compression === "zstd" && !hasZstd && "no zstd in this Node" }, () => {
    const frames = pattern(11, 30);
    const file = write(makeFseq(frames, { ...opts, stepMs: 50, mf: "C:\\Music\\Jingle Bells.mp3" }));
    const { r, frames: got } = readAll(file);
    assert.equal(r.frames, 11);
    assert.equal(r.stepMs, 50);
    assert.equal(r.durationMs, 550);
    assert.equal(mediaName(r.h), "Jingle Bells.mp3");
    assert.equal(r.h.vars.sp, "test");
    got.forEach((f, i) => assert.deepEqual(f, frames[i], `frame ${i}`));
  });
}

test("frames are read in any order (blocks are decompressed as needed)", () => {
  const frames = pattern(20, 12);
  const r = FseqReader.open(write(makeFseq(frames, { compression: "zlib", framesPerBlock: 3 })));
  for (const i of [19, 0, 7, 8, 2, 19, 10]) assert.deepEqual(Buffer.from(r.read(i)), frames[i]);
  assert.equal(r.read(20), null);
  r.close();
});

test("copy() takes a controller's channels; sparse ranges map to absolute channels", () => {
  const frames = pattern(2, 30);
  const r = FseqReader.open(write(makeFseq(frames)));
  const out = Buffer.alloc(9);
  r.copy(r.read(1), 6, 9, out);
  assert.deepEqual(out, frames[1].subarray(6, 15));
  r.copy(r.read(1), 27, 9, out);       // past the end: rest is dark
  assert.deepEqual(out, Buffer.concat([frames[1].subarray(27, 30), Buffer.alloc(6)]));
  r.close();

  // stored: channels 100-105 and 200-202
  const sparse = [Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])];
  const s = FseqReader.open(write(makeFseq(sparse, { ranges: [[100, 6], [200, 3]], channels: 300 })));
  assert.equal(s.frameSize, 9);
  const o = Buffer.alloc(12);
  s.copy(s.read(0), 97, 12, o);
  assert.deepEqual([...o], [0, 0, 0, 1, 2, 3, 4, 5, 6, 0, 0, 0]);
  s.copy(s.read(0), 198, 6, o);
  assert.deepEqual([...o.subarray(0, 6)], [0, 0, 7, 8, 9, 0]);
  s.close();
});

test("a cut-off uncompressed file plays the frames that are there", () => {
  const buf = makeFseq(pattern(10, 30));
  const r = FseqReader.open(write(buf.subarray(0, buf.length - 45)));
  assert.equal(r.frames, 8);
  assert.ok(r.truncated);
  r.close();
});

test("rejects files that aren't sequences", () => {
  assert.throws(() => parseFseqHeader(Buffer.alloc(40)), /not an FSEQ file/);
  assert.throws(() => parseFseqHeader(Buffer.from("ESEQ".padEnd(40, "\0"), "latin1")), /effect sequence/);
  const v3 = makeFseq(pattern(1, 3)); v3[7] = 3;
  assert.throws(() => parseFseqHeader(v3), /version 3/);
});

test("DDP: a frame is split into 480-pixel packets, PUSH on the last", () => {
  const rgb = Buffer.from(Array.from({ length: 1000 * 3 }, (_, i) => i & 255));
  const ps = ddpPackets(rgb, { offset: 30, seq: 5 });
  assert.equal(ps.length, 3);
  const parsed = ps.map(parseDdp);
  assert.deepEqual(parsed.map(p => p.push), [false, false, true]);
  assert.deepEqual(parsed.map(p => p.offset), [30, 30 + DDP_MAX_DATA, 30 + 2 * DDP_MAX_DATA]);
  assert.deepEqual(parsed.map(p => p.data.length), [1440, 1440, 120]);
  assert.ok(parsed.every(p => p.seq === 5 && p.type === 0x0b && p.id === 1));
  assert.deepEqual(Buffer.concat(parsed.map(p => p.data)), rgb);
  assert.equal(ps[0][0], 0x40);
  assert.equal(ps[2][0], 0x41);
});
