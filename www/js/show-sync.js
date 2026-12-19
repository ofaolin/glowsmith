// Keeps a song in step with a show playing on the server. Used by the Shows
// page, the timeline editor and the listen page. The server is the clock:
// position() says where the show is (ms), or null when there's nothing to follow.
//
// Two ways to play it:
//   - Web Audio (BufferFollower, the usual one): the whole song decoded once,
//     then scheduled on the sound card's own clock, sample-exact. Once it plays
//     nothing touches it: no seeking, no speed changes, so nothing to hear. Only
//     when it has drifted (the last 4 s, highest and lowest left out, more than 50 ms off: clocks
//     differ by parts per million, so rarely) or the show jumped (another lap) is
//     it started again at the right place, crossfaded over 30 ms.
//   - an <audio> element (ElementFollower): for songs too big to decode in memory
//     (decoded, over 250 MB: about 10 minutes in stereo) or that Web Audio can't
//     decode. It can only be steered by jumping and by speed, both of which some
//     browsers make audible, so it does as little of either as it can.
//
//   const f = new SongFollower({ position: () => ms | null, url: () => songUrl | null, delayMs: () => 0,
//                                durationMs: () => ms | null, onBlocked, onFailed });
//   f.unlock();      // in a click handler: browsers only start sound from a click (and retries a failed song)
//   setInterval(() => f.sync(), 250);
//   f.audio          // { paused, currentTime (s, what's heard now), src }: for tests and the page
//   f.blocked        // the browser wants a click first; f.failed: the song couldn't be loaded (404, offline)
const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
const MAX_BYTES = 60 * 1024 * 1024;              // compressed, when the length isn't known
const MAX_DECODED = 250 * 1024 * 1024;           // decoded (float32 per channel): a phone's tab dies well before 1 GB

/** can this song be decoded in memory (BufferFollower)? Estimated from its length (durationMs, as decoded at
 *  sampleRate × channels × 4 bytes), else from its compressed bytes; a decoded buffer: its own figures */
export function fitsInMemory({ durationMs = null, bytes = null, sampleRate = 48000, channels = 2 }) {
  if (durationMs > 0) return (durationMs / 1000) * sampleRate * channels * 4 <= MAX_DECODED;
  return !(bytes > MAX_BYTES);
}

export class SongFollower {
  constructor(opts) {
    this.o = opts;
    const relay = () => opts.onBlocked?.(this.blocked), relayFail = () => opts.onFailed?.(this.failed);
    this.el = new ElementFollower({ ...opts, onBlocked: relay, onFailed: relayFail });
    this.wa = AC && !opts.audio ? new BufferFollower({ ...opts, onBlocked: relay, onFailed: relayFail }) : null;
  }
  #element(u) { return !this.wa || this.wa.unusable(u); }
  get blocked() { const u = this.o.url(); return u && !this.#element(u) ? this.wa.blocked : this.el.blocked; }
  get failed() { const u = this.o.url(); return u && !this.#element(u) ? this.wa.failed : this.el.failed; }
  get audio() { const u = this.o.url(); return u && !this.#element(u) ? this.wa.view : this.el.audio; }
  unlock(u = this.o.url()) {
    if (!u) return;
    if (this.wa) { this.wa.unlock(u); this.el.prime(u); }
    else this.el.unlock(u);
  }
  stop() { this.wa?.stop(); this.el.stop(); }
  sync(force = false) {
    const u = this.o.url();
    if (u && !this.#element(u)) { this.el.stop(); this.wa.sync(force); }
    else { this.wa?.stop(); this.el.sync(force); }
  }
}

// ------------------------------------------------------------------ Web Audio
const LEAD_S = 0.1, DRIFT_S = 0.05, JUMP_S = 1, FADE_S = 0.03, WINDOW = 16, TRIM = 3;

export class BufferFollower {
  constructor({ position, url, delayMs = () => 0, durationMs = () => null, onBlocked = () => {}, onFailed = () => {}, context = null }) {
    Object.assign(this, { position, url, delayMs, durationMs, onBlocked, onFailed });
    this.ctx = context;
    this.song = null;          // { url, buf, error, big, failed, loading, abort }
    this.node = null;          // { src, gain, base }: song time heard = heardNow - base
    this.offs = [];
    this.clk = []; this.clkEst = 0;  // the show's clock against this page's: position - performance.now(), smoothed
    this.blocked = false;
    this.failed = false;       // the song couldn't be fetched (after retries): unlock() tries again
    const self = this;
    this.view = {
      get paused() { return !self.node; },
      get currentTime() { return self.node && self.ctx ? self.#heardNow() - self.node.base : 0; },
      get src() { return self.song ? new URL(self.song.url, location.href).href : ""; },
    };
  }
  #context() {
    if (!this.ctx) {
      this.ctx = new AC({ latencyHint: "playback" });
      // iPhone: play even with the ring/silent switch on silent (Safari 16.4+), like a music app
      try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
    }
    return this.ctx;
  }
  /** too big, or not decodable here: the <audio> element plays it instead */
  unusable(u) { return !!(this.song && this.song.url === u && (this.song.big || this.song.error)); }
  /** in a click: allow sound (a silent blip starts the context on iOS), and start loading the song */
  unlock(u) {
    const c = this.#context();
    c.resume?.().catch(() => {});
    try { const s = c.createBufferSource(); s.buffer = c.createBuffer(1, 1, c.sampleRate); s.connect(c.destination); s.start(); } catch {}
    if (this.blocked) { this.blocked = false; this.onBlocked(false); }
    if (this.song?.failed) this.song = null;           // a tap tries the song again
    if (u) this.#load(u);
  }
  #fail(song) { if (this.song !== song) return; song.failed = true; if (!this.failed) { this.failed = true; this.onFailed(true); } }
  #load(u) {
    if (this.song?.url === u) return this.song;
    this.stop();
    this.song?.abort?.();
    if (this.failed) { this.failed = false; this.onFailed(false); }
    const song = this.song = { url: u, buf: null, error: null, big: false, failed: false };
    // a long song (a medley, an hour's mix) would decode to hundreds of MB: the element streams it instead
    if (!fitsInMemory({ durationMs: this.durationMs(), sampleRate: this.ctx?.sampleRate })) { song.big = true; return song; }
    const ac = new AbortController();
    song.abort = () => ac.abort();
    song.loading = (async () => {
      let r;
      for (let i = 0; ; i++) {   // a flaky network or a server starting up: three tries; a 4xx is final
        try { r = await fetch(u, { signal: ac.signal }); if (r.ok || r.status < 500 || i >= 2) break; }
        catch (e) { if (i >= 2 || ac.signal.aborted) throw e; }
        await new Promise(res => setTimeout(res, 1000 * (i + 1)));
      }
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { fetch: true });
      if (!fitsInMemory({ bytes: Number(r.headers.get("content-length")) })) { song.big = true; ac.abort(); return; }
      const bytes = await r.arrayBuffer();
      if (this.song !== song) return;
      const buf = await new Promise((res, rej) => { const p = this.#context().decodeAudioData(bytes, res, rej); p?.catch?.(rej); });
      // longer than it said (or a show shorter than its song): don't keep what won't fit, play it from the element
      if (!fitsInMemory({ durationMs: buf.duration * 1000, sampleRate: buf.sampleRate, channels: buf.numberOfChannels })) { song.big = true; return; }
      song.buf = buf;
    })().catch(e => {
      if (song.big || this.song !== song) return;
      if (e?.fetch || e?.name === "TypeError") this.#fail(song);   // not there (404), or the network: nothing can play it
      else song.error = e?.message || "can't decode it";           // not a format Web Audio reads: the element may
    });
    return song;
  }
  // the context time being heard right now (what comes out of the speakers, not what's being computed)
  #heardNow() {
    const c = this.ctx, ts = c.getOutputTimestamp?.();
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) return ts.contextTime + (performance.now() - ts.performanceTime) / 1000;
    return c.currentTime - (c.outputLatency || c.baseLatency || 0);
  }
  stop() {
    const n = this.node;
    this.node = null; this.offs = [];
    if (n) this.#fadeOut(n);
  }
  #fadeOut(n) {
    const t = this.ctx.currentTime;
    try { n.gain.gain.setValueAtTime(n.gain.gain.value, t); n.gain.gain.linearRampToValueAtTime(0, t + FADE_S); n.src.stop(t + FADE_S + 0.02); } catch {}
  }
  // play from the right place: `want` (s) is the song time to be heard now
  #start(want, fade) {
    const c = this.ctx, buf = this.song.buf, heard = this.#heardNow();
    const at = c.currentTime + LEAD_S;                 // scheduled this far ahead, to be sure it's in time
    let offset = want + (at - heard);                  // what should be heard when `at` comes out
    let when = at;
    if (offset < 0) { when -= offset; offset = 0; }    // the song starts a little later
    const old = this.node;
    this.node = null; this.offs = [];
    if (old) this.#fadeOut(old);
    if (offset >= buf.duration - 0.05) return;         // past the end of the song
    const src = c.createBufferSource(), gain = c.createGain();
    src.buffer = buf; src.connect(gain); gain.connect(c.destination);
    if (fade) { gain.gain.setValueAtTime(0, when); gain.gain.linearRampToValueAtTime(1, when + FADE_S); }
    src.start(when, offset);
    this.starts = (this.starts || 0) + 1;              // (tests: how often it had to start again)
    const node = { src, gain, base: when - offset, at: performance.now() };
    src.onended = () => { if (this.node === node) this.node = null; };
    this.node = node;
  }
  // a reading of the show's position is late by a varying delay (the network, the page being busy): the
  // offset between its clock and ours, over the last 4 s with the highest and lowest left out, isn't
  // (a jump of over a second, another lap or show, starts it over)
  #smooth(pos) {
    const now = performance.now(), c = pos - now, s = this.clk;
    if (s.length && Math.abs(c - this.clkEst) > 1000) s.length = 0;
    s.push(c);
    if (s.length > WINDOW) s.shift();
    const k = s.length >= 8 ? TRIM : 0, mid = [...s].sort((a, b) => a - b).slice(k, s.length - k);
    this.clkEst = mid.reduce((t, v) => t + v, 0) / mid.length;
    return now + this.clkEst;
  }
  sync(force = false) {
    const raw = this.position(), u = this.url();
    if (raw === null || !u) { this.stop(); this.clk = []; return; }
    const pos = this.#smooth(raw);
    const song = this.#load(u);
    if (!song.buf) return;                             // still loading (or the element plays it)
    const c = this.#context();
    if (c.state !== "running") {
      c.resume?.().catch(() => {});
      clearTimeout(this.blockTimer);
      this.blockTimer = setTimeout(() => { if (c.state !== "running" && !this.blocked) { this.blocked = true; this.onBlocked(true); } }, 400);
      return;
    }
    if (this.blocked) { this.blocked = false; this.onBlocked(false); }
    const want = Math.max(0, (pos - this.delayMs()) / 1000);
    if (!this.node) {
      // a context that has only just started doesn't know yet when its sound comes out (Chrome): wait for that
      const ts = c.getOutputTimestamp?.();
      if (ts && !(ts.performanceTime > 0) && c.currentTime < 1) return;
      // not playing: start, unless the song has already ended (or the show goes on past it)
      if (want < song.buf.duration - 0.05) this.#start(want, false);
      return;
    }
    if (force) { this.#start(want, true); return; }
    const heard = this.#heardNow() - this.node.base;          // the song time coming out now
    const off = heard - want;                                  // > 0: the song is ahead of the lights
    if (Math.abs(off) > JUMP_S) { this.#start(want, true); return; }   // the show jumped (a lap, another start)
    if (performance.now() - this.node.at < 1000) return;      // the output clock settles after a start (Safari)
    this.offs.push(off);
    if (this.offs.length > WINDOW) this.offs.shift();
    if (this.offs.length === WINDOW) {
      const mid = [...this.offs].sort((a, b) => a - b).slice(TRIM, WINDOW - TRIM);
      const m = mid.reduce((t, v) => t + v, 0) / mid.length;
      if (Math.abs(m) > DRIFT_S) this.#start(heard - m, true);   // where it should be, by the last 4 s (not one noisy reading)
    }
  }
}

// ------------------------------------------------------------------ <audio> element (big files)
// sync() every 250 ms:
//   - far off (more than half a second): jump there, at most every few seconds.
//     A browser takes a while to sound again after a jump (Safari ~0.3-0.65 s),
//     so it jumps that much further ahead, learning how much from each jump.
//   - while it's getting there (seeking, buffering, or its clock not moving yet):
//     wait. Judging it then would make it jump again, and again: choppy.
//     Landing well off on the first try (it hadn't learned yet): one more jump.
//   - a little off: play 1.5% (3% when over 0.1 s) faster or slower until it's
//     back within 10 ms (starting only past 40 ms). The pitch stays the same.
const SEEK_S = 0.5, RETRY_S = 0.12, START_S = 0.04, STOP_S = 0.01;
const SEEK_GAP_MS = 3000, SETTLE_MS = 400, STALL_MS = 4000;

export class ElementFollower {
  constructor({ position, url, delayMs = () => 0, onBlocked = () => {}, onFailed = () => {}, audio = new Audio(), now = () => performance.now() }) {
    Object.assign(this, { position, url, delayMs, onBlocked, onFailed, audio, now });
    audio.preload = "auto";
    audio.preservesPitch = true;
    if ("webkitPreservesPitch" in audio) audio.webkitPreservesPitch = true;
    this.blocked = false;
    this.failed = false;       // the song couldn't be loaded (404, offline): left alone until unlock() tries again
    this.lead = 0.15;          // s: how far ahead to jump (learned)
    this.landing = null;       // after a jump: { at, ct } until the song is moving again
    this.lastSeek = -Infinity;
    this.settleUntil = 0;
    this.nudging = false;
    audio.addEventListener?.("error", () => { if (audio.error) this.#fail(); });
  }
  #fail() {
    if (this.failed) return;
    this.failed = true; this.landing = null;
    if (!this.audio.paused) this.audio.pause();     // a media error leaves it "playing" (paused === false) in silence
    this.onFailed(true);
  }
  // again (from a click, after a failure): setting src again, even the same one, makes the browser load it again
  #src(u, again = false) {
    const abs = new URL(u, location.href).href;
    if (this.audio.src !== abs || again) { this.audio.src = abs; this.landing = null; this.lastSeek = -Infinity; }
    if (again && this.failed) { this.failed = false; this.onFailed(false); }
  }
  /** start (and pause) the song from a click, so later syncs may play it (u: the song about to play) */
  unlock(u = this.url()) {
    if (!u) return;
    this.#src(u, this.failed);
    this.audio.play().then(() => { if (this.position() === null) this.audio.pause(); }).catch(() => {});
    if (this.blocked) { this.blocked = false; this.onBlocked(false); }
  }
  /** in a click, silently: allowed to play later, in case Web Audio can't take this song */
  prime(u) {
    const a = this.audio;
    if (!a.paused && !this.failed) return;
    this.#src(u, this.failed);
    a.muted = true;
    a.play().then(() => { a.pause(); a.muted = false; }).catch(() => { a.muted = false; });
  }
  stop() { if (!this.audio.paused) this.audio.pause(); this.landing = null; }
  #jump(want, retry = false) {
    const a = this.audio, t = want + this.lead;
    a.playbackRate = 1; this.nudging = false;
    a.currentTime = Number.isFinite(a.duration) ? Math.min(t, Math.max(0, a.duration - 0.05)) : t;
    this.landing = { at: this.now(), ct: a.currentTime, retry };
    this.lastSeek = this.now();
  }
  sync(force = false) {
    const pos = this.position(), u = this.url();
    if (pos === null || !u) { this.stop(); return; }
    const a = this.audio, now = this.now();
    if (a.src !== new URL(u, location.href).href) this.#src(u, true);   // another song (a failure was the last one's)
    else if (a.error) this.#fail();
    if (this.failed) return;                   // until a click tries it again
    const want = Math.max(0, (pos - this.delayMs()) / 1000);
    if (a.paused) {
      if (this.blocked && !force) return;      // waiting for a click
      this.#jump(want);
      a.play().then(() => { if (this.blocked) { this.blocked = false; this.onBlocked(false); } })
        .catch(() => { this.landing = null; if (a.error) this.#fail(); else if (!this.blocked) { this.blocked = true; this.onBlocked(true); } });
      return;
    }
    if (force) { this.#jump(want); return; }
    if (this.landing) {
      const moving = !a.seeking && a.readyState >= 3 && a.currentTime !== this.landing.ct;
      if (!moving && now - this.landing.at < STALL_MS) return;
      const { retry } = this.landing;
      this.landing = null;
      if (moving) {
        const off = a.currentTime - want;
        this.lead = Math.max(0, Math.min(1.5, this.lead - off * 0.8));
        if (Math.abs(off) > RETRY_S && !retry) { this.#jump(want, true); return; }
      }
      this.settleUntil = now + SETTLE_MS;
      return;
    }
    if (a.seeking || a.readyState < 3 || now < this.settleUntil) return;
    const off = a.currentTime - want;          // > 0: the song is ahead of the lights
    if (Math.abs(off) > SEEK_S && now - this.lastSeek > SEEK_GAP_MS) { this.#jump(want); return; }
    if (!this.nudging && Math.abs(off) < START_S) return;
    if (Math.abs(off) < STOP_S) { this.nudging = false; if (a.playbackRate !== 1) a.playbackRate = 1; return; }
    this.nudging = true;
    const r = 1 - Math.sign(off) * (Math.abs(off) > 0.1 ? 0.03 : 0.015);
    if (a.playbackRate !== r) a.playbackRate = r;
  }
}
