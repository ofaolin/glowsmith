// Shows: a sequence (.fseq from xLights) + its song, and where the
// sequence's channels go (which controller, from which channel). Stored in
// DATA_DIR/shows.json; the files in DATA_DIR/shows/<id>.fseq and <id>.audio.
// See docs/ARCHITECTURE.md "Shows".
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { HttpError } from "./http-util.js";
import { FseqReader, FseqError, mediaName } from "./fseq.js";
import { TL_LIMITS, BEAT_LOOKS, BEAT_ON, REACT_TO, ALL_LANE, STEM_NAMES } from "../../www/js/show-timeline.js";
import { validateMusicFx } from "../../www/js/music-fx.js";
import { PROP_ID_RE, PROP_LIMIT, PROP_MAX_LED } from "../../www/js/show-props.js";

export const MAX_SHOWS = 200, MAX_OUTPUTS = 100;
export const MAX_SEQUENCE_BYTES = 1024 * 1024 * 1024, MAX_AUDIO_BYTES = 200 * 1024 * 1024;
export const MAX_LEDS = 16384, MAX_CHANNEL = 16777215;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const AUDIO_TYPES = new Map([
  ["audio/mpeg", "mp3"], ["audio/mp3", "mp3"], ["audio/ogg", "ogg"], ["audio/wav", "wav"], ["audio/x-wav", "wav"],
  ["audio/wave", "wav"], ["audio/mp4", "m4a"], ["audio/x-m4a", "m4a"], ["audio/aac", "aac"], ["audio/flac", "flac"],
  ["audio/x-flac", "flac"], ["audio/webm", "webm"], ["audio/opus", "opus"],
]);
const EXT_TYPES = { mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", webm: "audio/webm", opus: "audio/ogg" };

const bad = msg => { throw new HttpError(400, msg); };
const isObj = v => v && typeof v === "object" && !Array.isArray(v);

/**
 * outputs: [{ controllerId, channel, leds }] — the controller's LEDs 0..leds-1
 * get the sequence's channels from `channel` (1-based, as xLights numbers
 * them; 3 channels per LED). Timeline shows use only controllerId and leds.
 */
export function validateOutputs(list, { controllerIds } = {}) {
  if (!Array.isArray(list)) bad("outputs must be a list");
  if (list.length > MAX_OUTPUTS) bad(`too many outputs (max ${MAX_OUTPUTS})`);
  const seen = new Set();
  return list.map((o, i) => {
    const at = `outputs[${i}]`;
    if (!isObj(o)) bad(`${at} must be an object`);
    if (typeof o.controllerId !== "string" || !ID_RE.test(o.controllerId)) bad(`${at}.controllerId must be a controller id`);
    if (controllerIds && !controllerIds.has(o.controllerId)) bad(`${at}: no such controller ${o.controllerId}`);
    if (seen.has(o.controllerId)) bad(`${at}: ${o.controllerId} is listed twice`);
    seen.add(o.controllerId);
    if (!Number.isInteger(o.channel) || o.channel < 1 || o.channel > MAX_CHANNEL) bad(`${at}.channel must be a whole number 1-${MAX_CHANNEL}`);
    if (!Number.isInteger(o.leds) || o.leds < 1 || o.leds > MAX_LEDS) bad(`${at}.leds must be a whole number 1-${MAX_LEDS}`);
    return { controllerId: o.controllerId, channel: o.channel, leds: o.leds };
  });
}

/** Back-to-back outputs for controllers in order: [{ id, leds }] → outputs from channel 1. */
export function autoOutputs(ctls) {
  let ch = 1;
  return ctls.filter(c => Number.isInteger(c.leds) && c.leds > 0).map(c => {
    const o = { controllerId: c.id, channel: ch, leds: Math.min(c.leds, MAX_LEDS) };
    ch += o.leds * 3;
    return o;
  });
}

const CUE_ID_RE = /^q_[A-Za-z0-9]{1,16}$/;
const isInt = (v, a, b) => Number.isInteger(v) && v >= a && v <= b;
// WLED segment keys a cue may set (the engine applies them with WLED's own deserializeState)
const SEG_KEYS = new Set(["id", "start", "stop", "grp", "spc", "of", "on", "bri", "cct", "fx", "sx", "ix", "c1", "c2", "c3", "o1", "o2", "o3", "pal", "col", "rev", "mi", "rY", "mY", "tp", "si", "m12", "set", "n", "i", "startY", "stopY", "frz"]);

export function newTimeline(durationMs = 60000) { return { durationMs, bpm: null, beatOffsetMs: 0, downbeat: 0, groups: [], props: [], sections: [], energy: null, hits: null, cues: [] }; }
const GROUP_ID_RE = /^g_[A-Za-z0-9]{1,16}$/, SECTION_ID_RE = /^s_[A-Za-z0-9]{1,16}$/, B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const rgbOk = v => Array.isArray(v) && v.length === 3 && v.every(x => isInt(x, 0, 255));

/** timeline: { durationMs, bpm, beatOffsetMs, cues: [Cue] } (see show-timeline.js) */
export function validateTimeline(tl) {
  if (!isObj(tl)) bad("timeline must be an object");
  const out = {};
  if (!isInt(tl.durationMs, 1000, TL_LIMITS.maxDurationMs)) bad(`timeline.durationMs must be 1000-${TL_LIMITS.maxDurationMs}`);
  out.durationMs = tl.durationMs;
  if (tl.bpm === null || tl.bpm === undefined) out.bpm = null;
  else if (typeof tl.bpm !== "number" || !(tl.bpm >= 30 && tl.bpm <= 300)) bad("timeline.bpm must be 30-300 or null");
  else out.bpm = Math.round(tl.bpm * 1000) / 1000;
  const off = tl.beatOffsetMs ?? 0;
  if (typeof off !== "number" || !(off >= 0 && off <= 60000)) bad("timeline.beatOffsetMs must be 0-60000");
  out.beatOffsetMs = Math.round(off * 10) / 10;
  const db = tl.downbeat ?? 0;
  if (!isInt(db, 0, 3)) bad("timeline.downbeat must be 0-3 (which beat starts a bar)");
  out.downbeat = db;
  // props: the runs and sections of your layouts on the show's controllers, as they were when the show took
  // them (show-props.js); each is a lane: its cues light its LEDs, over the controller's own
  const props = tl.props ?? [];
  if (!Array.isArray(props) || props.length > PROP_LIMIT) bad(`timeline.props must list up to ${PROP_LIMIT} props`);
  const pids = new Set();
  const outProps = props.map((p, i) => {
    const at = `props[${i}]`;
    if (!isObj(p) || typeof p.id !== "string" || !PROP_ID_RE.test(p.id) || pids.has(p.id)) bad(`${at}.id must look like p_abc123 (once)`);
    pids.add(p.id);
    if (typeof p.name !== "string" || !p.name.trim()) bad(`${at}.name is required`);
    if (typeof p.controllerId !== "string" || !ID_RE.test(p.controllerId) || PROP_ID_RE.test(p.controllerId) || GROUP_ID_RE.test(p.controllerId)) bad(`${at}.controllerId must be a controller id`);
    if (!Array.isArray(p.ranges) || !p.ranges.length || p.ranges.length > 1000) bad(`${at}.ranges must list 1-1000 LED ranges`);
    p.ranges.forEach((r, j) => {
      if (!Array.isArray(r) || r.length !== 2 || !isInt(r[0], 0, PROP_MAX_LED) || !isInt(r[1], 0, PROP_MAX_LED) || r[1] <= r[0] || (j && r[0] < p.ranges[j - 1][1]))
        bad(`${at}.ranges[${j}] must be [first LED, end] (end not included), rising, not overlapping, within 0-${PROP_MAX_LED}`);
    });
    if (p.kind !== "run" && p.kind !== "section") bad(`${at}.kind must be "run" or "section"`);
    const o = { id: p.id, name: p.name.trim().slice(0, 60), controllerId: p.controllerId, ranges: p.ranges.map(r => [r[0], r[1]]), kind: p.kind, parent: p.parent ?? null };
    if (typeof p.layoutId === "string" && ID_RE.test(p.layoutId)) o.layoutId = p.layoutId;
    return o;
  });
  outProps.forEach((p, i) => { if (p.parent !== null && (typeof p.parent !== "string" || p.parent === p.id || !pids.has(p.parent))) bad(`props[${i}].parent must be another prop's id or null`); });
  // lane groups: cues on a group's lane play on every controller (or prop) in it ("all": every controller of the show)
  const groups = tl.groups ?? [];
  if (!Array.isArray(groups) || groups.length > TL_LIMITS.groups) bad(`timeline.groups must list up to ${TL_LIMITS.groups} groups`);
  const gids = new Set();
  out.groups = groups.map((g, i) => {
    if (!isObj(g) || typeof g.id !== "string" || !GROUP_ID_RE.test(g.id) || gids.has(g.id)) bad(`groups[${i}].id must look like g_abc123 (once)`);
    gids.add(g.id);
    if (typeof g.name !== "string" || !g.name.trim()) bad(`groups[${i}].name is required`);
    if (!Array.isArray(g.controllerIds) || !g.controllerIds.length || g.controllerIds.length > 100 || !g.controllerIds.every(x => typeof x === "string" && ID_RE.test(x))) bad(`groups[${i}].controllerIds must list 1-100 controller or prop ids`);
    const gone = g.controllerIds.find(x => PROP_ID_RE.test(x) && !pids.has(x));
    if (gone) bad(`groups[${i}].controllerIds: no prop ${gone}`);
    return { id: g.id, name: g.name.trim().slice(0, 40), controllerIds: [...new Set(g.controllerIds)] };
  });
  out.props = outProps;
  // song sections: markers (a section runs to the next one)
  const sections = tl.sections ?? [];
  if (!Array.isArray(sections) || sections.length > TL_LIMITS.sections) bad(`timeline.sections must list up to ${TL_LIMITS.sections} sections`);
  const sids = new Set();
  out.sections = sections.map((x, i) => {
    if (!isObj(x) || typeof x.id !== "string" || !SECTION_ID_RE.test(x.id) || sids.has(x.id)) bad(`sections[${i}].id must look like s_abc123 (once)`);
    sids.add(x.id);
    if (!isInt(x.at, 0, out.durationMs - 1)) bad(`sections[${i}].at must be a whole number of ms inside the show`);
    if (typeof x.name !== "string") bad(`sections[${i}].name must be text`);
    return { id: x.id, at: x.at, name: x.name.trim().slice(0, 30) };
  }).sort((a, b) => a.at - b.at);
  // the song's loudness and bass, one byte per step (made by the editor from the song; "follow the music" reads it)
  if (tl.energy === undefined || tl.energy === null) out.energy = null;
  else {
    const e = tl.energy;
    if (!isObj(e) || !isInt(e.stepMs, 10, 1000)) bad("timeline.energy must be { stepMs, level, bass } or null");
    const max = Math.ceil(TL_LIMITS.maxDurationMs / e.stepMs) + 64;   // the song's, which may be longer than the show
    for (const k of ["level", "bass"]) if (typeof e[k] !== "string" || !B64_RE.test(e[k]) || e[k].length > Math.ceil(max / 3) * 4) bad(`timeline.energy.${k} must be base64 bytes, one per step`);
    if (e.high !== undefined && (typeof e.high !== "string" || !B64_RE.test(e.high) || e.high.length > Math.ceil(max / 3) * 4)) bad("timeline.energy.high must be base64 bytes, one per step");
    out.energy = { stepMs: e.stepMs, level: e.level, bass: e.bass, ...(e.high ? { high: e.high } : {}), ...(typeof e.song === "string" ? { song: e.song.slice(0, 60) } : {}) };
  }
  // the song's hits (made by the editor): kick / snare / hat / accent → ms, rising; what beat looks can follow
  if (tl.hits === undefined || tl.hits === null) out.hits = null;
  else {
    if (!isObj(tl.hits)) bad("timeline.hits must be { kick, snare, hat, accent } or null");
    out.hits = {};
    for (const k of ["kick", "snare", "hat", "accent", "vocal", "bassnote", "guitar", "piano", "other"]) {
      if (tl.hits[k] === undefined && !["kick", "snare", "hat", "accent"].includes(k)) continue;
      const a = tl.hits[k] ?? [];
      if (!Array.isArray(a) || a.length > 8000 || a.some((v, i) => !isInt(v, 0, TL_LIMITS.maxDurationMs) || (i && v < a[i - 1]))) bad(`timeline.hits.${k} must be rising whole ms (≤ 8000)`);
      out.hits[k] = a.slice();
    }
    if (typeof tl.hits.song === "string") out.hits.song = tl.hits.song.slice(0, 60);
    if (tl.hits.source === "stems") out.hits.source = "stems";
  }
  // the separated instruments' loudness and the singer's notes (made by the editor; the audio itself isn't kept)
  if (tl.stems === undefined || tl.stems === null) out.stems = null;
  else {
    const st = tl.stems;
    if (!isObj(st) || !isInt(st.stepMs, 10, 1000) || !isObj(st.level)) bad("timeline.stems must be { stepMs, level: { vocals, … }, pitch, pitchRange } or null");
    const max = Math.ceil(Math.ceil(TL_LIMITS.maxDurationMs / st.stepMs + 64) / 3) * 4;
    const level = {};
    for (const [k, v] of Object.entries(st.level)) {
      if (!STEM_NAMES.includes(k)) bad(`timeline.stems.level.${k}: the instruments are ${STEM_NAMES.join(", ")}`);
      if (typeof v !== "string" || !B64_RE.test(v) || v.length > max) bad(`timeline.stems.level.${k} must be base64 bytes, one per step`);
      level[k] = v;
    }
    out.stems = { stepMs: st.stepMs, level };
    if (st.pitch !== undefined && st.pitch !== null) {
      if (typeof st.pitch !== "string" || !B64_RE.test(st.pitch) || st.pitch.length > max) bad("timeline.stems.pitch must be base64 bytes (MIDI notes), one per step");
      out.stems.pitch = st.pitch;
    }
    if (st.pitchRange !== undefined) {
      if (!Array.isArray(st.pitchRange) || st.pitchRange.length !== 2 || !st.pitchRange.every(v => isInt(v, 0, 127))) bad("timeline.stems.pitchRange must be [lo, hi] MIDI notes");
      out.stems.pitchRange = st.pitchRange.slice();
    }
    for (const k of ["model", "song"]) if (typeof st[k] === "string") out.stems[k] = st[k].slice(0, 60);
  }
  // the notes each instrument plays ({ vocals: [[ms, midi, durMs], …] }, from the separated tracks) and the
  // song's chords ([[ms, root 0-11 (C = 0), 0 major | 1 minor], …]): what Glowsmith's own effects play
  if (tl.notes === undefined || tl.notes === null) out.notes = null;
  else {
    if (!isObj(tl.notes)) bad("timeline.notes must be { instrument: [[ms, midi, durMs], …] } or null");
    out.notes = {};
    for (const [k, list] of Object.entries(tl.notes)) {
      if (!STEM_NAMES.includes(k)) bad(`timeline.notes.${k}: not an instrument`);
      if (!Array.isArray(list) || list.length > 6000) bad(`timeline.notes.${k} must list up to 6000 notes`);
      out.notes[k] = list.map((n, i) => {
        if (!Array.isArray(n) || n.length !== 3 || !isInt(n[0], 0, TL_LIMITS.maxDurationMs) || !isInt(n[1], 0, 127) || !isInt(n[2], 0, 60000) || (i && n[0] < list[i - 1][0])) bad(`timeline.notes.${k}[${i}] must be [ms, midi 0-127, durMs], rising`);
        return n.slice();
      });
    }
  }
  if (tl.chords === undefined || tl.chords === null) out.chords = null;
  else {
    if (!Array.isArray(tl.chords) || tl.chords.length > 4000) bad("timeline.chords must list up to 4000 chords");
    out.chords = tl.chords.map((c, i) => {
      if (!Array.isArray(c) || c.length !== 3 || !isInt(c[0], 0, TL_LIMITS.maxDurationMs) || !isInt(c[1], 0, 11) || !isInt(c[2], 0, 1) || (i && c[0] < tl.chords[i - 1][0])) bad(`timeline.chords[${i}] must be [ms, root 0-11, 0 | 1], rising`);
      return c.slice();
    });
  }
  if (!Array.isArray(tl.cues)) bad("timeline.cues must be a list");
  if (tl.cues.length > TL_LIMITS.cues) bad(`too many cues (max ${TL_LIMITS.cues})`);
  const ids = new Set();
  out.cues = tl.cues.map((c, i) => {
    const at = `cues[${i}]`;
    if (!isObj(c)) bad(`${at} must be an object`);
    if (typeof c.id !== "string" || !CUE_ID_RE.test(c.id)) bad(`${at}.id must look like q_abc123`);
    if (ids.has(c.id)) bad(`${at}: id ${c.id} is used twice`);
    ids.add(c.id);
    if (typeof c.controllerId !== "string" || !ID_RE.test(c.controllerId)) bad(`${at}.controllerId must be a controller id, a prop id, a group id or "all"`);
    if (GROUP_ID_RE.test(c.controllerId) && !gids.has(c.controllerId)) bad(`${at}.controllerId: no group ${c.controllerId}`);
    if (PROP_ID_RE.test(c.controllerId) && !pids.has(c.controllerId)) bad(`${at}.controllerId: no prop ${c.controllerId}`);
    if (!isInt(c.at, 0, out.durationMs - 1)) bad(`${at}.at must be a whole number of ms inside the show`);
    if (!isInt(c.dur, TL_LIMITS.minDurMs, TL_LIMITS.maxDurationMs)) bad(`${at}.dur must be ${TL_LIMITS.minDurMs} ms or more`);
    const q = { id: c.id, controllerId: c.controllerId, at: c.at, dur: Math.min(c.dur, out.durationMs - c.at) };
    if (c.name !== undefined && c.name !== null && c.name !== "") {
      if (typeof c.name !== "string") bad(`${at}.name must be text`);
      q.name = c.name.trim().slice(0, 60);
    }
    // a look: WLED's (segments, like a preset) or Glowsmith's own effect (music-fx.js: { gs })
    if (isObj(c.state) && c.state.gs !== undefined) {
      try { q.state = { gs: validateMusicFx(c.state.gs) }; } catch (e) { bad(`${at}.${e.message}`); }
    } else {
      if (!isObj(c.state) || !Array.isArray(c.state.seg) || !c.state.seg.length) bad(`${at}.state must be { seg: [segment, ...] } or { gs: effect }`);
      if (c.state.seg.length > TL_LIMITS.segs) bad(`${at}: at most ${TL_LIMITS.segs} segments`);
      const seg = c.state.seg.map((x, j) => {
        if (!isObj(x)) bad(`${at}.state.seg[${j}] must be an object`);
        const o = {};
        for (const [k, v] of Object.entries(x)) if (SEG_KEYS.has(k)) o[k] = v;
        return o;
      });
      q.state = { seg };
    }
    if (c.state.bri !== undefined) { if (!isInt(c.state.bri, 1, 255)) bad(`${at}.state.bri must be 1-255`); q.state.bri = c.state.bri; }
    if (JSON.stringify(q.state).length > TL_LIMITS.stateBytes) bad(`${at}.state is too large`);
    if (c.source !== undefined && c.source !== null) {
      if (!isObj(c.source) || typeof c.source.name !== "string") bad(`${at}.source must be { kind, name }`);
      q.source = { kind: c.source.kind === "scene" ? "scene" : "effect", name: c.source.name.slice(0, 80) };
    }
    // the color set the cue's colors came from (the Forge's color sets): a new effect gets the same colors
    if (c.cset !== undefined && c.cset !== null) {
      const cs = c.cset;
      if (!isObj(cs) || typeof cs.name !== "string" || !Array.isArray(cs.colors) || !cs.colors.length || cs.colors.length > 12 || !cs.colors.every(x => typeof x === "string" && /^#[0-9a-f]{6}$/i.test(x)))
        bad(`${at}.cset must be { name, colors: ["#rrggbb", …] } (1-12 colors)`);
      q.cset = { name: cs.name.slice(0, 80), colors: cs.colors.map(x => x.toLowerCase()) };
    }
    q.bri = c.bri === undefined ? 255 : c.bri;
    if (!isInt(q.bri, 0, 255)) bad(`${at}.bri must be 0-255`);
    q.beat = c.beat ?? null;
    if (q.beat !== null && !BEAT_LOOKS.includes(q.beat)) bad(`${at}.beat must be ${BEAT_LOOKS.map(b => `"${b}"`).join(" or ")} or null`);
    if (c.beatOn !== undefined && c.beatOn !== null && c.beatOn !== "beat") {
      if (!BEAT_ON.includes(c.beatOn)) bad(`${at}.beatOn must be ${BEAT_ON.map(b => `"${b}"`).join(", ")}`);
      q.beatOn = c.beatOn;
    }
    for (const k of ["fadeIn", "fadeOut"]) {
      const v = c[k] ?? 0;
      if (!isInt(v, 0, q.dur)) bad(`${at}.${k} must be 0 to the cue's length (ms)`);
      q[k] = v;
    }
    // follow the music: brightness / speed / intensity follow the song's loudness or bass (amounts in %)
    if (c.react !== undefined && c.react !== null) {
      const r = c.react;
      if (!isObj(r) || !REACT_TO.includes(r.to)) bad(`${at}.react.to must be ${REACT_TO.map(x => `"${x}"`).join(" or ")}`);
      const o = { to: r.to };
      for (const k of ["bri", "sx", "ix"]) { const v = r[k] ?? 0; if (!isInt(v, 0, 100)) bad(`${at}.react.${k} must be 0-100`); o[k] = v; }
      if (r.hue !== undefined && r.hue !== 0) { if (!isInt(r.hue, 0, 100)) bad(`${at}.react.hue must be 0-100`); o.hue = r.hue; }
      if (o.bri || o.sx || o.ix || o.hue) q.react = o;
    }
    // keyframes: values that change over the cue ([ms into the cue, value], by time)
    if (c.keys !== undefined && c.keys !== null) {
      if (!isObj(c.keys)) bad(`${at}.keys must be an object`);
      const keys = {};
      for (const [k, list] of Object.entries(c.keys)) {
        if (!["bri", "sx", "ix", "col"].includes(k)) bad(`${at}.keys.${k}: only bri, sx, ix and col change over a cue`);
        if (!Array.isArray(list) || list.length > TL_LIMITS.keys) bad(`${at}.keys.${k} must list up to ${TL_LIMITS.keys} keys`);
        const ks = list.map((p, j) => {
          if (!Array.isArray(p) || p.length !== 2 || !isInt(p[0], 0, q.dur)) bad(`${at}.keys.${k}[${j}] must be [ms into the cue, value]`);
          if (k === "col" ? !rgbOk(p[1]) : !isInt(p[1], 0, 255)) bad(`${at}.keys.${k}[${j}]: the value must be ${k === "col" ? "[r, g, b]" : "0-255"}`);
          return [p[0], k === "col" ? p[1].slice() : p[1]];
        }).sort((a, b) => a[0] - b[0]);
        if (ks.length) keys[k] = ks;
      }
      if (Object.keys(keys).length) q.keys = keys;
    }
    return q;
  });
  if (JSON.stringify(out).length > 4 * 1024 * 1024) bad("the timeline is too large");
  return out;
}

function validateName(n) {
  if (typeof n !== "string" || !n.trim()) bad("name is required");
  return n.trim().slice(0, 80);
}

// An .m4a can hold Apple Lossless (ALAC): only Safari plays it, not Chrome, Edge, Firefox or the server's sound player.
// Its sample description sits in the file's "moov" box, at the start or the end of the file.
async function refuseUnplayable(file, size) {
  const fh = await fsp.open(file, "r");
  try {
    const span = Math.min(size, 4 * 1024 * 1024), parts = [];
    for (const at of size > span ? [0, size - span] : [0]) { const b = Buffer.alloc(span); await fh.read(b, 0, span, at); parts.push(b); }
    for (const b of parts) {
      for (let i = b.indexOf("stsd"); i >= 0; i = b.indexOf("stsd", i + 4)) {
        if (b.subarray(i, i + 40).includes("alac")) throw new HttpError(415, "this .m4a is Apple Lossless (ALAC), which browsers other than Safari and the server can't play: make an AAC or MP3 copy first (in Apple Music: select it → File → Convert → Create AAC Version), or add it from your Plex (Glowsmith gets an MP3 from Plex)");
      }
    }
  } finally { await fh.close(); }
}

const cleanFileName = s => String(s || "").replace(/[\x00-\x1f\\/:*?"<>|]+/g, "_").trim().slice(0, 120) || null;

// X-Filename is percent-encoded by the browser (api.js); a malformed one is ignored, not a 500
const headerName = req => { try { return cleanFileName(req.headers["x-filename"] && decodeURIComponent(String(req.headers["x-filename"]))); } catch { return null; } };

/**
 * What GET /api/shows lists: everything but the timeline (MBs of cues, notes and loudness), plus the counts
 * the lists show. durationMs: the timeline's or the sequence's; cueCount / cueControllers: how many cues, and
 * on how many controllers, props or groups; bpm: the timeline's.
 */
export function showSummary(s) {
  const { timeline: tl, ...rest } = s;
  const out = { ...rest, durationMs: (tl ? tl.durationMs : s.sequence?.durationMs) || 0, cueCount: tl?.cues?.length || 0, cueControllers: 0, bpm: tl?.bpm ?? null };
  if (tl?.cues?.length) out.cueControllers = new Set(tl.cues.map(c => c.controllerId)).size;
  return out;
}

function nextStamp(prev) {
  let t = Date.now();
  const p = prev ? Date.parse(prev) : NaN;
  if (Number.isFinite(p) && t <= p) t = p + 1;
  return new Date(t).toISOString();
}

export class Shows {
  // store: JsonFile { shows: [] }; dir: where the files go
  constructor({ store, dir, emit }) {
    this.store = store;
    this.uploads = new Map();   // show id → the upload in progress (one at a time per show: file and metadata from the same one)
    this.dir = dir;
    this.emit = emit || (() => {});
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (f.includes(".tmp-")) fs.rmSync(path.join(dir, f), { force: true });
  }

  list() { return this.store.get().shows; }
  /** the list without timelines (GET /api/shows; see showSummary), cached per version of the store's data */
  summaries() {
    const d = this.store.get();
    if (this.sumOf !== d) { this.sumOf = d; this.sum = d.shows.map(showSummary); }
    return this.sum;
  }
  get(id) {
    const s = this.store.get().shows.find(x => x.id === id);
    if (!s) throw new HttpError(404, "no such show");
    return s;
  }
  sequencePath(id) { return path.join(this.dir, `${id}.fseq`); }
  audioPath(id) { return path.join(this.dir, `${id}.audio`); }

  async create(body, { controllerIds, defaultOutputs = [] } = {}) {
    if (!isObj(body)) bad("body must be an object");
    const name = validateName(body.name);
    const outputs = body.outputs === undefined ? defaultOutputs : validateOutputs(body.outputs, { controllerIds });
    const kind = body.kind ?? "sequence";
    if (kind !== "sequence" && kind !== "timeline") bad('kind must be "sequence" or "timeline"');
    const timeline = kind === "timeline" ? (body.timeline === undefined ? newTimeline() : validateTimeline(body.timeline)) : null;
    const s = await this.store.update(d => {
      if (d.shows.length >= MAX_SHOWS) throw new HttpError(400, `too many shows (max ${MAX_SHOWS})`);
      const taken = new Set(d.shows.map(x => x.id));
      let id;
      do id = "sh_" + crypto.randomBytes(3).toString("hex"); while (taken.has(id));
      const s = { id, name, kind, outputs, sequence: null, audio: null, updatedAt: nextStamp(null) };
      if (timeline) s.timeline = timeline;
      d.shows.push(s);
      return s;
    });
    this.emit("shows", { id: s.id, updatedAt: s.updatedAt });
    return s;
  }

  async patch(id, body, { controllerIds } = {}) {
    if (!isObj(body)) bad("body must be an object");
    const name = body.name === undefined ? undefined : validateName(body.name);
    const outputs = body.outputs === undefined ? undefined : validateOutputs(body.outputs, { controllerIds });
    return this.#change(id, s => {
      if (name !== undefined) s.name = name;
      if (outputs !== undefined) s.outputs = outputs;
    });
  }

  /** Replaces a timeline show's timeline. ifMatch: the updatedAt it was based on (409 when it changed since). */
  async putTimeline(id, body, { ifMatch } = {}) {
    const cur = this.get(id);
    if (cur.kind !== "timeline") throw new HttpError(409, "this show plays an xLights sequence: it has no timeline");
    const tl = validateTimeline(body);
    // checked inside the store's update (they run one at a time): two saves based on the same version can't both win
    return this.#change(id, s => {
      if (ifMatch && ifMatch !== s.updatedAt) throw new HttpError(409, "the timeline was changed somewhere else", { updatedAt: s.updatedAt });
      s.timeline = tl;
    });
  }

  async #change(id, fn) {
    const s = await this.store.update(d => {
      const i = d.shows.findIndex(x => x.id === id);
      if (i < 0) throw new HttpError(404, "no such show");
      const s = { ...d.shows[i] };
      fn(s);
      s.updatedAt = nextStamp(s.updatedAt);
      d.shows[i] = s;
      return s;
    });
    // updatedAt: a page that made this change itself can skip fetching it again
    this.emit("shows", { id, updatedAt: s.updatedAt });
    return s;
  }

  async remove(id) {
    await this.store.update(d => {
      const i = d.shows.findIndex(x => x.id === id);
      if (i < 0) throw new HttpError(404, "no such show");
      d.shows.splice(i, 1);
    });
    await Promise.all([fsp.rm(this.sequencePath(id), { force: true }), fsp.rm(this.audioPath(id), { force: true })]);
    this.emit("shows", { id, deleted: true });
  }

  // A controller was removed: drop its outputs.
  async removeController(cid) {
    const hit = this.list().filter(s => s.outputs.some(o => o.controllerId === cid)).map(s => s.id);
    for (const id of hit) await this.#change(id, s => { s.outputs = s.outputs.filter(o => o.controllerId !== cid); });
  }

  // Streams the request body to `final` through a temp file; `check(tmp)` may throw to reject it.
  // src: the stream to read (default: the request itself). The show deleted meanwhile: the stream is
  // dropped there and then (a catalog download would otherwise go on to its end for nothing).
  async #receive(id, req, final, limit, check, src = req) {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) { req.closeAfterResponse = true; throw new HttpError(413, `the file is too large (max ${Math.round(limit / 1048576)} MB)`); }
    const tmp = `${final}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    let n = 0, seen = this.store.get(), gone = false;
    const counter = new Transform({
      transform: (chunk, _enc, cb) => {
        n += chunk.length;
        if (n > limit) return cb(new HttpError(413, `the file is too large (max ${Math.round(limit / 1048576)} MB)`));
        const d = this.store.get();   // a new object whenever anything was saved: only then look for the show
        if (d !== seen) { seen = d; gone = !d.shows.some(x => x.id === id); }
        if (gone) return cb(new HttpError(404, "the show was deleted while its file came in"));
        cb(null, chunk);
      },
    });
    try {
      await pipeline(src, counter, fs.createWriteStream(tmp));
      if (!n) bad("the file is empty");
      const info = await check(tmp, n);
      await fsp.rename(tmp, final);
      return info;
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      if (e?.status === 413) req.closeAfterResponse = true;
      throw e;
    }
  }

  // One upload per show at a time (a second one waits), so the file and its metadata come from the same upload.
  // The show deleted while its file came in: the file goes too.
  async #upload(id, final, work) {
    const prev = this.uploads.get(id) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      this.get(id);
      const meta = await work();
      try { return await this.#change(id, meta); }
      catch (e) { if (e?.status === 404 || !this.list().some(x => x.id === id)) await fsp.rm(final, { force: true }); throw e; }
    });
    const tail = run.catch(() => {});
    this.uploads.set(id, tail);
    tail.then(() => { if (this.uploads.get(id) === tail) this.uploads.delete(id); });
    return run;
  }

  async putSequence(id, req) {
    if (this.get(id).kind === "timeline") throw new HttpError(409, "this show is made on its timeline: it has no sequence file");
    const name = headerName(req);
    return this.#upload(id, this.sequencePath(id), async () => {
      const seq = await this.#receive(id, req, this.sequencePath(id), MAX_SEQUENCE_BYTES, (tmp, size) => {
        let r;
        try { r = FseqReader.open(tmp); } catch (e) { if (e instanceof FseqError) bad(e.message); throw e; }
        try {
          if (!r.frames) bad("the sequence has no frames");
          try { r.read(0); } catch (e) { if (e instanceof HttpError) throw e; bad(`the sequence can't be read: ${e.message}`); }   // the first frame decompresses within its bounds: a decompression bomb is refused here, not mid-show
          return { size, version: r.h.version, frames: r.frames, stepMs: r.stepMs, channels: r.h.channels, durationMs: r.durationMs,
            compression: r.h.compression, sparse: !!r.ranges, media: mediaName(r.h), truncated: !!r.truncated, uploadedAt: new Date().toISOString() };
        } finally { r.close(); }
      });
      return s => { s.sequence = { ...seq, name }; };
    });
  }

  async putAudio(id, req) {
    this.get(id);
    const name = headerName(req);
    let type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (!AUDIO_TYPES.has(type)) {
      const ext = (name || "").split(".").pop().toLowerCase();
      type = EXT_TYPES[ext] || type;
    }
    if (!AUDIO_TYPES.has(type)) { req.closeAfterResponse = true; throw new HttpError(415, "the song must be an audio file (MP3, M4A, OGG, WAV or FLAC)"); }
    return this.#upload(id, this.audioPath(id), async () => {
      const audio = await this.#receive(id, req, this.audioPath(id), MAX_AUDIO_BYTES, async (tmp, size) => {
        if (type === "audio/mp4" || type === "audio/x-m4a" || type === "audio/aac") await refuseUnplayable(tmp, size);
        return { name, type, size, uploadedAt: new Date().toISOString() };
      });
      return s => { s.audio = audio; };
    });
  }

  /** A song from the music catalog (lib/music.js): stream = its file; credit = who made it and its license. */
  async putAudioFrom(id, stream, { name, type, size = null, credit = null }) {
    this.get(id);
    if (!AUDIO_TYPES.has(type)) bad("the catalog track isn't an audio file this app plays");
    const headers = size ? { "content-length": String(size) } : {};
    return this.#upload(id, this.audioPath(id), async () => {
      const audio = await this.#receive(id, { headers }, this.audioPath(id), MAX_AUDIO_BYTES,
        (_tmp, n) => ({ name: cleanFileName(name), type, size: n, uploadedAt: new Date().toISOString(), ...(credit ? { credit } : {}) }), stream);
      return s => { s.audio = audio; };
    });
  }

  /** The order shows are listed (and played by "Play all"): ids = every show's id, in the new order. */
  async reorder(ids) {
    if (!Array.isArray(ids) || !ids.every(x => typeof x === "string")) bad("ids must list show ids");
    await this.store.update(d => {
      const have = new Set(d.shows.map(x => x.id));
      if (ids.length !== have.size || new Set(ids).size !== ids.length || !ids.every(x => have.has(x))) throw new HttpError(409, "the list of shows changed: reload and try again");
      const by = new Map(d.shows.map(x => [x.id, x]));
      d.shows = ids.map(x => by.get(x));
    });
    this.emit("shows", { order: ids });
    return this.list();
  }

  async removeAudio(id) {
    this.get(id);
    return this.#upload(id, this.audioPath(id), async () => {
      await fsp.rm(this.audioPath(id), { force: true });
      return s => { s.audio = null; };
    });
  }
}
