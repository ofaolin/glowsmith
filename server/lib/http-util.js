// Small HTTP helpers shared by the API, proxy and static server.
import crypto from "node:crypto";
import fs from "node:fs";
import { pipeline } from "node:stream";
import zlib from "node:zlib";

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const isGzipAccepted = req => /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));

export function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.destroyed) { try { res.end(); } catch {} return; }
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(data);
}

// JSON for API GETs, faster on slow links:
//  - gzipped when the client accepts it and the body is over 1 KB (async for big ones,
//    so a multi-MB layout doesn't block the event loop);
//  - `etag`: a validator (string, or "auto" = hash of the body). The response is then
//    "Cache-Control: no-cache" (stored, but always revalidated) and an If-None-Match
//    that matches answers 304 without a body. Without it: "no-store" as before;
//  - `cacheKey`: the serialized (and gzipped) body is kept per key (e.g. id + updatedAt),
//    so a big layout isn't stringified and gzipped again on every load.
const GZ_MIN = 1024;
const bodyCache = new Map();   // key → { json, gz, etag }
let bodyCacheBytes = 0;
const BODY_CACHE_MAX = 48 * 1024 * 1024;
function cachePut(key, v) {
  const old = bodyCache.get(key);
  if (old) { bodyCacheBytes -= old.json.length + (old.gz?.length || 0); bodyCache.delete(key); }
  bodyCache.set(key, v); bodyCacheBytes += v.json.length + (v.gz?.length || 0);
  for (const [k, e] of bodyCache) { if (bodyCacheBytes <= BODY_CACHE_MAX) break; bodyCache.delete(k); bodyCacheBytes -= e.json.length + (e.gz?.length || 0); }
}
const gzipAsync = buf => new Promise((resolve, reject) => zlib.gzip(buf, { level: 6 }, (e, out) => e ? reject(e) : resolve(out)));
const matchesEtag = (req, etag) => String(req.headers["if-none-match"] || "").split(/\s*,\s*/).some(t => t === etag || t === "*");

export async function sendJsonFor(req, res, status, body, { etag = null, cacheKey = null, headers = {} } = {}) {
  if (res.headersSent || res.destroyed) { try { res.end(); } catch {} return; }
  let ent = cacheKey ? bodyCache.get(cacheKey) : null;
  if (ent) { bodyCache.delete(cacheKey); bodyCache.set(cacheKey, ent); }        // LRU touch
  else ent = { json: Buffer.from(JSON.stringify(body)), gz: null, etag: null };
  if (etag === "auto") etag = ent.etag || (ent.etag = `W/"${crypto.createHash("sha1").update(ent.json).digest("base64url").slice(0, 22)}"`);
  const h = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": etag ? "no-cache" : "no-store",
    "Vary": "Accept-Encoding",
    ...(etag ? { ETag: etag } : {}),
    ...headers,
  };
  if (etag && status === 200 && matchesEtag(req, etag)) {
    if (cacheKey && !bodyCache.has(cacheKey)) cachePut(cacheKey, ent);
    delete h["Content-Type"];
    res.writeHead(304, h); res.end(); return;
  }
  let out = ent.json;
  if (ent.json.length > GZ_MIN && isGzipAccepted(req)) {
    if (!ent.gz) ent.gz = ent.json.length > 64 * 1024 ? await gzipAsync(ent.json) : zlib.gzipSync(ent.json, { level: 6 });
    out = ent.gz; h["Content-Encoding"] = "gzip";
  }
  if (cacheKey) cachePut(cacheKey, ent);
  if (res.headersSent || res.destroyed) return;
  h["Content-Length"] = out.length;
  res.writeHead(status, h);
  res.end(req.method === "HEAD" ? undefined : out);
}

export function sendError(res, err, log) {
  if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message, ...(err.extra || {}) });
  log?.error("request failed:", err);
  return sendJson(res, 500, { error: "internal error: " + (err?.message || String(err)) });
}

// An oversized body is read and thrown away before answering 413, so the
// client can finish sending and sees the 413 instead of a connection reset.
// Bodies over DRAIN_MAX aren't worth reading: the connection is closed.
const DRAIN_MAX = 64 * 1024 * 1024;
function tooLarge(req, limit, already = 0) {
  const err = new HttpError(413, `request body too large (max ${fmtBytes(limit)})`);
  return new Promise(resolve => {
    let n = already;
    const done = () => { req.off("data", onData); resolve(err); };
    const onData = c => { n += c.length; if (n > DRAIN_MAX) { req.closeAfterResponse = true; req.pause(); done(); } };
    if (req.complete) return resolve(err);
    req.on("data", onData);
    req.once("end", done);
    req.once("close", done);
    req.resume();
  });
}

// Reads a request body up to `limit` bytes. Rejects with 413 when it's larger
// (without buffering the rest), 400 on aborted uploads.
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      if (declared > DRAIN_MAX) { req.closeAfterResponse = true; return reject(new HttpError(413, `request body too large (max ${fmtBytes(limit)})`)); }
      return tooLarge(req, limit).then(reject);
    }
    const chunks = [];
    let size = 0, done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      req.off("data", onData); req.off("end", onEnd); req.off("error", onErr); req.off("aborted", onAbort);
      err ? reject(err) : resolve(val);
    };
    const onData = c => {
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        req.off("data", onData); req.off("end", onEnd);
        return tooLarge(req, limit, size).then(e => finish(e));
      }
      chunks.push(c);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks, size));
    const onErr = e => finish(new HttpError(400, "request body error: " + e.message));
    const onAbort = () => finish(new HttpError(400, "request aborted"));
    req.on("data", onData); req.on("end", onEnd); req.on("error", onErr); req.on("aborted", onAbort);
  });
}

export async function readJson(req, limit = 256 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString("utf8")); }
  catch { throw new HttpError(400, "body is not valid JSON"); }
}

export function fmtBytes(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(0) + " MB" : n >= 1024 ? (n / 1024).toFixed(0) + " KB" : n + " B";
}

// Content types that are worth gzipping.
export const isCompressible = ct => /^(text\/|application\/(json|javascript|xml|manifest\+json|x-javascript)|image\/svg\+xml)/i.test(String(ct || ""));

export const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

// A file with Range support (audio players seek with Range requests), and
// conditional GETs: an ETag (size + modified time) and Last-Modified, answered
// 304 when the client's copy is current (If-None-Match, else If-Modified-Since).
// immutable: the URL changes whenever the file does (e.g. ?v=), so it may be
// kept for a year without asking again; otherwise "no-cache" (kept, but
// revalidated every time). extraHeaders win over these.
export async function sendFileRange(req, res, file, type, extraHeaders = {}, { immutable = false } = {}) {
  let st;
  try { st = await fs.promises.stat(file); } catch { throw new HttpError(404, "not found"); }
  const size = st.size;
  const etag = `"${size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const lastModified = st.mtime.toUTCString();
  const h = {
    "Content-Type": type, "Accept-Ranges": "bytes",
    "Cache-Control": immutable ? "max-age=31536000, immutable" : "no-cache",
    "ETag": etag, "Last-Modified": lastModified, "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  if (notModified(req, etag, st.mtime)) {
    const { "Content-Type": _, "Accept-Ranges": __, ...h304 } = h;
    res.writeHead(304, h304);
    return res.end();
  }
  let start = 0, end = size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || "").trim());
  // If-Range: a range of the copy the client has; when the file changed since, the whole file
  const ifRange = req.headers["if-range"];
  if (m && (m[1] || m[2]) && (!ifRange || ifRange === etag || ifRange === lastModified)) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(+m[2], size - 1); }
    else start = Math.max(0, size - +m[2]);
    if (start > end || start >= size) {
      res.writeHead(416, { ...h, "Content-Range": `bytes */${size}` });
      return res.end();
    }
    status = 206;
    h["Content-Range"] = `bytes ${start}-${end}/${size}`;
  }
  h["Content-Length"] = end - start + 1;
  res.writeHead(status, h);
  if (req.method === "HEAD" || !size) return res.end();
  // pipeline: a download cut off part way (the player seeking, a closed tab) closes the
  // file too (pipe() left it open: one file descriptor lost per aborted download)
  pipeline(fs.createReadStream(file, { start, end }), res, () => {});
}

function notModified(req, etag, mtime) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const inm = req.headers["if-none-match"];
  if (inm) return String(inm).split(/\s*,\s*/).some(t => t === "*" || t.replace(/^W\//, "") === etag);
  const ims = Date.parse(String(req.headers["if-modified-since"] || ""));
  return Number.isFinite(ims) && Math.floor(mtime.getTime() / 1000) * 1000 <= ims;
}
