// FSEQ: the sequence files xLights (and Falcon Player) play. Every frame is
// the value of every channel (3 channels = one RGB pixel) at a fixed step
// (usually 25 or 50 ms). Format: https://github.com/FalconChristmas/fpp/blob/master/docs/FSEQ_Sequence_File_Format.txt
//
//   v1  uncompressed frames after the headers
//   v2  frames uncompressed, or in compression blocks (zstd or zlib), each
//       block a run of whole frames; optional sparse ranges (only some channels
//       stored); variable headers ("mf" = the song's file name, "sp" = producer)
//
// Files can be hundreds of MB, so frames are read from the file when asked for
// (one compression block decompressed and kept at a time), never all at once.
import fs from "node:fs";
import zlib from "node:zlib";

const COMPRESSION = ["none", "zstd", "zlib"];
export const hasZstd = typeof zlib.zstdDecompressSync === "function";   // Node ≥ 22.15 / 23.8

export class FseqError extends Error {}
const fail = msg => { throw new FseqError(msg); };

/**
 * Parse the headers from the first bytes of a file (`buf`, at least the
 * channel data offset long; 64 KB is plenty). Returns the header and how to
 * find the frames: { version, dataOffset, channels, frames, stepMs,
 * compression, blocks: [{ frame, offset, length }], ranges: [[start, count]],
 * vars: { mf, sp, ... } }. Channels are 0-based here.
 */
export function parseFseqHeader(buf) {
  if (buf.length < 28) fail("not an FSEQ file (too short)");
  const magic = buf.toString("latin1", 0, 4);
  if (magic !== "PSEQ" && magic !== "FSEQ" && magic !== "ESEQ") fail("not an FSEQ file (xLights saves them as .fseq)");
  if (magic === "ESEQ") fail("this is an effect sequence (.eseq), not a full sequence (.fseq)");
  const dataOffset = buf.readUInt16LE(4);
  const minor = buf[6], major = buf[7];
  const varOffset = buf.readUInt16LE(8);
  const channels = buf.readUInt32LE(10);
  const frames = buf.readUInt32LE(14);
  const stepMs = buf[18];
  if (major !== 1 && major !== 2) fail(`FSEQ version ${major}.${minor} isn't supported (only 1.x and 2.x)`);
  if (!stepMs) fail("the sequence has no step time");
  if (!channels) fail("the sequence has no channels");
  if (dataOffset > buf.length) fail("the header is larger than expected");
  const h = { version: `${major}.${minor}`, major, minor, dataOffset, channels, frames, stepMs, compression: "none", blocks: [], ranges: [], vars: {} };

  if (major === 2) {
    const ctype = buf[20] & 0x0f;
    if (ctype > 2) fail(`unknown compression type ${ctype}`);
    h.compression = COMPRESSION[ctype];
    const nBlocks = ((buf[20] & 0xf0) << 4) | buf[21];
    const nRanges = buf[22];
    let p = 32;
    if (p + nBlocks * 8 + nRanges * 6 > dataOffset) fail("the header is damaged (block index runs into the frames)");
    let at = dataOffset;
    for (let i = 0; i < nBlocks; i++, p += 8) {
      const frame = buf.readUInt32LE(p), length = buf.readUInt32LE(p + 4);
      if (length > 0) { h.blocks.push({ frame, offset: at, length }); at += length; }
    }
    for (let i = 0; i < nRanges; i++, p += 6) h.ranges.push([buf.readUIntLE(p, 3), buf.readUIntLE(p + 3, 3)]);
    if (h.compression !== "none" && !h.blocks.length) fail("the sequence is compressed but has no blocks");
  }

  // variable headers: [uint16 length incl. these 4 bytes][2-char code][data]
  let p = varOffset;
  while (p + 4 <= dataOffset) {
    const len = buf.readUInt16LE(p);
    if (len < 4 || p + len > dataOffset) break;
    const code = buf.toString("latin1", p + 2, p + 4);
    if (/^[a-zA-Z]{2}$/.test(code)) h.vars[code] = buf.toString("utf8", p + 4, p + len).replace(/\0+$/, "");
    p += len;
  }
  return h;
}

/** The song the sequence was made for (base name of the "mf" header), or null. */
export const mediaName = h => (h.vars.mf ? h.vars.mf.split(/[\\/]/).pop() || null : null);

export class FseqReader {
  /** Opens `file` and reads its headers. Close it when done. */
  static open(file) {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const head = Buffer.alloc(Math.min(size, 65536 + 32));
      fs.readSync(fd, head, 0, head.length, 0);
      const h = parseFseqHeader(head);
      if (h.compression === "zstd" && !hasZstd) fail(`this sequence is zstd-compressed, which needs Node 22.15 or newer (this is ${process.versions.node}); or in xLights' preferences change the FSEQ version to V2 zlib, V2 uncompressed or V1 and save the sequence again`);
      return new FseqReader(fd, size, h);
    } catch (e) { fs.closeSync(fd); throw e; }
  }

  constructor(fd, size, h) {
    this.fd = fd;
    this.size = size;
    this.h = h;
    // with sparse ranges a stored frame holds only the ranges' channels
    this.frameSize = h.ranges.length ? h.ranges.reduce((s, r) => s + r[1], 0) : h.channels;
    if (!this.frameSize) fail("the sequence has no channels");
    this.durationMs = h.frames * h.stepMs;
    this.cache = null;         // { block, data }
    this.frame = Buffer.alloc(this.frameSize);
    if (h.compression === "none") {
      const need = h.dataOffset + h.frames * this.frameSize;
      if (need > size) {
        // a cut-off file: play what is there
        this.h = { ...h, frames: Math.max(0, Math.floor((size - h.dataOffset) / this.frameSize)) };
        this.durationMs = this.h.frames * h.stepMs;
        this.truncated = true;
      }
    } else {
      const last = h.blocks[h.blocks.length - 1];
      if (last.offset + last.length > size) fail("the file is cut off (its last block is missing)");
    }
    // absolute channel → where it is in a stored frame (sparse ranges)
    this.ranges = h.ranges.length ? h.ranges.map(([start, count], i, a) => ({ start, count, at: a.slice(0, i).reduce((s, r) => s + r[1], 0) })) : null;
  }

  get frames() { return this.h.frames; }
  get stepMs() { return this.h.stepMs; }

  /** The stored frame `n` (a Buffer reused by the next call). */
  read(n) {
    const h = this.h;
    if (n < 0 || n >= h.frames) return null;
    if (h.compression === "none") {
      fs.readSync(this.fd, this.frame, 0, this.frameSize, h.dataOffset + n * this.frameSize);
      return this.frame;
    }
    const bi = this.#blockOf(n);
    if (!this.cache || this.cache.block !== bi) {
      const b = h.blocks[bi];
      const raw = Buffer.alloc(b.length);
      fs.readSync(this.fd, raw, 0, b.length, b.offset);
      let data;
      try { data = h.compression === "zstd" ? zlib.zstdDecompressSync(raw) : zlib.inflateSync(raw); }
      catch (e) { fail(`block ${bi} can't be decompressed (${e.message})`); }
      this.cache = { block: bi, data };
    }
    const { data } = this.cache;
    const off = (n - h.blocks[bi].frame) * this.frameSize;
    if (off + this.frameSize > data.length) { this.frame.fill(0); return this.frame; }   // short block: dark
    return data.subarray(off, off + this.frameSize);
  }

  #blockOf(n) {
    const b = this.h.blocks;
    let lo = 0, hi = b.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (b[mid].frame <= n) lo = mid; else hi = mid - 1; }
    return lo;
  }

  /**
   * Copy `count` channels starting at absolute channel `start` (0-based) of
   * a stored frame into `out` at `outAt`. Channels the file doesn't store
   * (sparse) are 0.
   */
  copy(frame, start, count, out, outAt = 0) {
    if (!this.ranges) {
      const a = Math.min(start, frame.length), b = Math.min(start + count, frame.length);
      out.fill(0, outAt, outAt + count);
      if (b > a) out.set(frame.subarray(a, b), outAt);
      return;
    }
    out.fill(0, outAt, outAt + count);
    for (const r of this.ranges) {
      const a = Math.max(start, r.start), b = Math.min(start + count, r.start + r.count);
      if (b > a) out.set(frame.subarray(r.at + a - r.start, r.at + b - r.start), outAt + a - start);
    }
  }

  close() { try { fs.closeSync(this.fd); } catch {} this.fd = null; this.cache = null; }
}
