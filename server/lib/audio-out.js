// Plays a show's song through this server's own sound output (a Pi's headphone
// jack into an FM transmitter's line-in, a USB sound card, an amp), with an
// external player program: ffplay (from ffmpeg: every format, exact seeking)
// or mpg123 (MP3 only, small). No npm packages: the program is spawned with
// its arguments as a list (never through a shell).
//
// The command can only be replaced from the environment (GLOWSMITH_AUDIO_CMD),
// never through the API, so a web page can't make the server run a program.
// See docs/ARCHITECTURE.md "Shows" → "Sound from the server".
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const AUDIO_PLAYERS = ["ffplay", "mpg123"];
// not starting with "-": the name is passed to mpg123 as an argument of its own (it would read as an option)
const DEVICE_RE = /^(?!-)[A-Za-z0-9_:,.=@/-]{1,80}$/;

/** the player programs found on PATH: { ffplay: "/usr/bin/ffplay", ... } */
export function findPlayers(envPath = process.env.PATH || "") {
  const found = {};
  for (const name of AUDIO_PLAYERS) {
    for (const dir of envPath.split(path.delimiter)) {
      if (!dir) continue;
      const f = path.join(dir, name);
      try { fs.accessSync(f, fs.constants.X_OK); found[name] = f; break; } catch {}
    }
  }
  return found;
}

/** why this computer can't play sound (null: it can, as far as we can tell): on Linux, ALSA's /dev/snd is missing
 *  (a container without the sound card; Docker on a Mac or Windows can't reach their speakers at all) */
export const NO_SOUND_DEVICE = "This server has no sound card (no /dev/snd). In Docker, give the container the sound device (devices: /dev/snd, see docker-compose.yml). Docker on a Mac or Windows can't reach its speakers: set The song plays → In a browser.";
export function soundDeviceProblem({ platform = process.platform, exists = fs.existsSync } = {}) {
  return platform === "linux" && !exists("/dev/snd") ? NO_SOUND_DEVICE : null;
}
/** a player's error, in words a person can act on */
export function explainPlayerError(name, code, stderr) {
  const last = stderr.trim().split("\n").pop() || "";
  if (/failure loading driver module|out123 error|cannot open device|Could not open audio device|No available audio device|audio open failed|ALSA lib.*(No such file|cannot find card)|Unknown PCM/i.test(stderr))
    return `${name} couldn't open the sound output: ${soundDeviceProblem() || "check Sound device (an ALSA name like hw:1,0; empty = the default)"}`;
  return `${name} stopped (exit ${code})${last ? ": " + last : ""}`;
}

export const validDevice = d => d === null || (typeof d === "string" && DEVICE_RE.test(d));

// Splits a command template into words; "double quotes" keep spaces.
export function splitCommand(s) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2]);
  return out;
}

/** The sample rate of an MP3 (from its first frame header), or null. */
export function mp3SampleRate(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const b = Buffer.alloc(65536);
    let n = fs.readSync(fd, b, 0, b.length, 0);
    let at = 0;
    if (n >= 10 && b.toString("latin1", 0, 3) === "ID3") {
      at = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f));
      n = fs.readSync(fd, b, 0, b.length, at);
      at = 0;
    }
    for (let i = at; i + 4 <= n; i++) {
      if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
      const ver = (b[i + 1] >> 3) & 3, layer = (b[i + 1] >> 1) & 3, sr = (b[i + 2] >> 2) & 3;
      if (ver === 1 || layer === 0 || sr === 3) continue;
      const base = [44100, 48000, 32000][sr];
      return ver === 3 ? base : ver === 2 ? base / 2 : base / 4;
    }
    return null;
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

/**
 * The command for a song: { bin, args } or throws with a reason a person can act on.
 * cfg: { player: "auto"|"ffplay"|"mpg123", device: null|"hw:1,0" }; found: findPlayers();
 * custom: GLOWSMITH_AUDIO_CMD ("prog arg {file} {start}"; {start} in seconds, {startMs}).
 */
export function audioCommand({ file, type, startMs = 0 }, cfg = {}, found = {}, custom = null) {
  const startS = (Math.max(0, startMs) / 1000).toFixed(3);
  if (custom) {
    const words = splitCommand(custom);
    if (!words.length) throw new Error("GLOWSMITH_AUDIO_CMD is empty");
    const sub = w => w.replaceAll("{file}", file).replaceAll("{startMs}", String(Math.round(startMs))).replaceAll("{start}", startS).replaceAll("{device}", cfg.device || "");
    return { bin: words[0], args: words.slice(1).map(sub), name: path.basename(words[0]) };
  }
  const mp3 = type === "audio/mpeg";
  let pick = cfg.player && cfg.player !== "auto" ? cfg.player : null;
  if (pick && !AUDIO_PLAYERS.includes(pick)) throw new Error(`the player must be ${AUDIO_PLAYERS.join(" or ")}`);
  if (!pick) pick = found.ffplay ? "ffplay" : found.mpg123 && mp3 ? "mpg123" : null;
  if (!pick) {
    if (found.mpg123) throw new Error("mpg123 only plays MP3 files: upload the song as an MP3, or install ffmpeg (ffplay)");
    throw new Error("no sound player on the server: install ffmpeg (for ffplay) or mpg123");
  }
  if (!Object.hasOwn(found, pick) || !found[pick]) throw new Error(`${pick} isn't installed on the server`);
  if (pick === "mpg123") {
    if (!mp3) throw new Error("mpg123 only plays MP3 files: upload the song as an MP3, or use ffplay");
    const sr = mp3SampleRate(file) || 44100;
    const frames = Math.round((Math.max(0, startMs) / 1000) * sr / 1152);   // an MPEG-1 Layer III frame is 1152 samples
    const args = ["-q"];
    if (cfg.device) args.push("-o", "alsa", "-a", cfg.device);
    if (frames) args.push("-k", String(frames));
    args.push(file);
    return { bin: found.mpg123, args, name: "mpg123" };
  }
  const args = ["-nodisp", "-autoexit", "-loglevel", "error"];
  if (startMs > 0) args.push("-ss", startS);
  args.push(file);
  // ffplay plays through SDL: an ALSA device is picked with AUDIODEV
  return { bin: found.ffplay, args, name: "ffplay", env: cfg.device ? { AUDIODEV: cfg.device } : null };
}

/** One song playing at a time. */
export class AudioOut {
  // killMs: a player that ignores SIGTERM (SDL / ALSA wedged) gets SIGKILL this much later
  constructor({ log, spawnImpl = spawn, killMs = 2000 } = {}) {
    this.log = log; this.spawn = spawnImpl; this.killMs = killMs;
    this.proc = null; this.error = null; this.name = null;
  }
  get playing() { return !!this.proc; }

  /** starts the command; onExit(error|null) when it ends by itself. → { stop() }: stops this song only
   *  (not one started after it, e.g. a show's while a sound test waits to end) */
  start(cmd, { onExit } = {}) {
    this.stop();
    this.error = null; this.name = cmd.name;
    let err = "";
    const p = this.spawn(cmd.bin, cmd.args, { stdio: ["ignore", "ignore", "pipe"], env: cmd.env ? { ...process.env, ...cmd.env } : process.env });
    this.proc = p;
    p.stderr?.on("data", d => { err = (err + d).slice(-400); });
    const done = e => {
      if (this.proc !== p) return;
      this.proc = null;
      if (e) this.error = e;
      onExit?.(e || null);
    };
    p.on("error", e => done(e.code === "ENOENT" ? `${cmd.name} isn't installed` : e.message));
    p.on("exit", (code, sig) => done(code && !sig ? explainPlayerError(cmd.name, code, err) : null));
    return { stop: () => { if (this.proc === p) this.stop(); } };
  }

  stop() {
    const p = this.proc;
    this.proc = null;
    if (!p || p.exitCode !== null) return;
    try { p.kill("SIGTERM"); } catch {}
    // still there after a moment (wedged in the sound system): for good, or two songs would play over each other
    setTimeout(() => { if (p.exitCode === null && p.signalCode === null) { try { p.kill("SIGKILL"); } catch {} } }, this.killMs).unref?.();
  }
}

// ---------- the sync check's click track ----------
// The sync check (player.syncTest) plays clicks from the server with the same
// player as the songs. mpg123 (the Docker image's player) only plays MPEG
// audio, and there's no MP3 encoder without a dependency, so the clicks are
// MPEG-1 Layer I, written directly: each click is a short burst in two low
// subbands (no filterbank needed to encode it), everything else is silent
// frames. ffplay, mpg123 and browsers all play it.
export const CLICK_RATE = 48000;
const L1_FRAME_BYTES = 128;                     // 128 kbit/s at 48 kHz: 12 · 128000 / 48000 · 4, no padding
const L1_SAMPLES = 384;                         // 12 samples in each of 32 subbands
const L1_HEADER = [0xff, 0xff, 0x44, 0xc0];     // MPEG-1 Layer I, no CRC, 128 kbit/s, 48 kHz, mono
const SYNTH_DELAY = 120;                        // samples: decoders delay the sound ~240 (the synthesis filterbank), or 0 when they trim it (Core Audio): split the difference
const CLICK_BANDS = [2, 3];                     // ~1.9 and ~2.6 kHz: a sharp tick
const CLICK_LEN = 18;                           // subband samples (32 sound samples each): 12 ms
const CLICK_BITS = 6;                           // bits per sample (allocation 5)

/**
 * An MPEG-1 Layer I file: clicks at leadMs + k·beatMs for durationMs.
 * Returns a Buffer; the clicks start within a subband sample (0.67 ms) of their time.
 */
export function clickTrack({ durationMs, beatMs, leadMs = 0 }) {
  const frames = Math.ceil((durationMs / 1000) * CLICK_RATE / L1_SAMPLES);
  const total = frames * 12;
  const sig = new Float32Array(total);   // the click's envelope per subband sample (both bands get it)
  for (let t = leadMs; t < durationMs; t += beatMs) {
    const g0 = Math.round((t / 1000 * CLICK_RATE - SYNTH_DELAY) / 32);
    for (let j = 0; j < CLICK_LEN; j++) {
      const g = g0 + j;
      if (g >= 0 && g < total) sig[g] = 0.25 * Math.exp(-j / 4) * (j % 2 ? -1 : 1);
    }
  }
  const out = Buffer.alloc(frames * L1_FRAME_BYTES);
  for (let f = 0; f < frames; f++) {
    const base = f * L1_FRAME_BYTES;
    out.set(L1_HEADER, base);
    let peak = 0;
    for (let s = 0; s < 12; s++) peak = Math.max(peak, Math.abs(sig[f * 12 + s]));
    if (!peak) continue;   // a silent frame: every allocation 0
    let sf = 62;           // the smallest scale factor (2 · 2^(−i/3)) that holds the peak
    while (sf > 0 && 2 * 2 ** (-sf / 3) < peak) sf--;
    const scale = 2 * 2 ** (-sf / 3), mid = (1 << (CLICK_BITS - 1)) - 1;
    const w = bitWriter(out, base + 4);
    for (let sb = 0; sb < 32; sb++) w(CLICK_BANDS.includes(sb) ? CLICK_BITS - 1 : 0, 4);
    for (const _ of CLICK_BANDS) w(sf, 6);
    for (let s = 0; s < 12; s++) {
      const v = Math.max(-1, Math.min(1, sig[f * 12 + s] / scale));
      for (const _ of CLICK_BANDS) w(mid + Math.round(v * mid), CLICK_BITS);
    }
  }
  return out;
}

function bitWriter(buf, at) {
  let bit = at * 8;
  return (v, n) => {
    for (let i = n - 1; i >= 0; i--, bit++) if ((v >> i) & 1) buf[bit >> 3] |= 0x80 >> (bit & 7);
  };
}
