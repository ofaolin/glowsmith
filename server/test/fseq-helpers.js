// Builds FSEQ files for tests (not a test file; only exports).
import zlib from "node:zlib";

/**
 * frames: array of Buffers (each `channels` long, or the sparse ranges' total).
 * opts: version 1|2, stepMs, compression "none"|"zlib"|"zstd", framesPerBlock,
 * ranges [[start, count]], mf (media file name), sp (producer)
 */
export function makeFseq(frames, { version = 2, stepMs = 25, channels, compression = "none", framesPerBlock = 4, ranges = [], mf = null, sp = "test", emptyBlocks = 0 } = {}) {
  const frameSize = frames[0].length;
  channels ??= ranges.length ? ranges.reduce((s, r) => s + r[1], 0) : frameSize;
  const vars = [];
  for (const [code, v] of [["mf", mf], ["sp", sp]]) {
    if (v === null) continue;
    const data = Buffer.from(v + "\0", "utf8");
    const h = Buffer.alloc(4); h.writeUInt16LE(4 + data.length, 0); h.write(code, 2, "latin1");
    vars.push(h, data);
  }
  const varBuf = Buffer.concat(vars);
  if (version === 1) {
    const head = Buffer.alloc(28);
    head.write("PSEQ", 0, "latin1");
    const dataOffset = 28 + varBuf.length;
    head.writeUInt16LE(dataOffset, 4); head[6] = 0; head[7] = 1; head.writeUInt16LE(28, 8);
    head.writeUInt32LE(channels, 10); head.writeUInt32LE(frames.length, 14); head[18] = stepMs;
    return Buffer.concat([head, varBuf, ...frames]);
  }
  let blocks = [], payload = [];
  if (compression === "none") payload = frames;
  else {
    for (let i = 0; i < frames.length; i += framesPerBlock) {
      const raw = Buffer.concat(frames.slice(i, i + framesPerBlock));
      const c = compression === "zlib" ? zlib.deflateSync(raw) : zlib.zstdCompressSync(raw);
      blocks.push([i, c.length]); payload.push(c);
    }
    for (let i = 0; i < emptyBlocks; i++) blocks.push([0, 0]);
  }
  const idx = Buffer.alloc(blocks.length * 8 + ranges.length * 6);
  blocks.forEach(([f, l], i) => { idx.writeUInt32LE(f, i * 8); idx.writeUInt32LE(l, i * 8 + 4); });
  ranges.forEach(([s, c], i) => { idx.writeUIntLE(s, blocks.length * 8 + i * 6, 3); idx.writeUIntLE(c, blocks.length * 8 + i * 6 + 3, 3); });
  const head = Buffer.alloc(32);
  head.write("PSEQ", 0, "latin1");
  const varOffset = 32 + idx.length, dataOffset = varOffset + varBuf.length;
  head.writeUInt16LE(dataOffset, 4); head[6] = 0; head[7] = 2; head.writeUInt16LE(varOffset, 8);
  head.writeUInt32LE(channels, 10); head.writeUInt32LE(frames.length, 14); head[18] = stepMs;
  head[20] = { none: 0, zstd: 1, zlib: 2 }[compression] | ((blocks.length >> 8) << 4);
  head[21] = blocks.length & 0xff; head[22] = ranges.length;
  return Buffer.concat([head, idx, varBuf, ...payload]);
}

/** n frames of `channels` channels; frame f, channel c = (f * 7 + c) & 255 */
export function pattern(n, channels) {
  return Array.from({ length: n }, (_, f) => Buffer.from(Array.from({ length: channels }, (_, c) => (f * 7 + c) & 255)));
}
