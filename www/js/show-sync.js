// Keeps a song (an <audio>) in step with a show playing on the server. Used by
// the Shows page, the timeline editor and the listen page.
//
// The server is the clock: position() says where the show is (ms) or null
// when nothing to follow. sync() is called every 250 ms:
//   - far off (more than half a second): jump there, at most every few seconds.
//     A browser takes a while to sound again after a jump (Safari ~0.3 s, and
//     longer on a phone over Wi-Fi), so it jumps that much further ahead, and
//     learns how much from each jump.
//   - while it's getting there (seeking, buffering, or its clock not moving
//     yet): wait. Judging it then would make it jump again, and again: choppy.
//     Landing well off on the first try (it hadn't learned yet): one more jump.
//   - a little off: play 1.5% (3% when over 0.1 s) faster or slower until it's
//     back within 10 ms (starting only past 40 ms, so it isn't forever nudging:
//     every change of speed is a small glitch in some browsers). The pitch stays the same.
//
//   const f = new SongFollower({ position: () => ms | null, url: () => songUrl | null, delayMs: () => 0, onBlocked });
//   f.unlock();      // in a click handler: browsers only start sound from a click
//   setInterval(() => f.sync(), 250);
const SEEK_S = 0.5, RETRY_S = 0.12, START_S = 0.04, STOP_S = 0.01;
const SEEK_GAP_MS = 3000, SETTLE_MS = 400, STALL_MS = 4000;

export class SongFollower {
  constructor({ position, url, delayMs = () => 0, onBlocked = () => {}, audio = new Audio(), now = () => performance.now() }) {
    Object.assign(this, { position, url, delayMs, onBlocked, audio, now });
    audio.preload = "auto";
    audio.preservesPitch = true;
    if ("webkitPreservesPitch" in audio) audio.webkitPreservesPitch = true;
    this.blocked = false;
    this.lead = 0.15;          // s: how far ahead to jump (learned)
    this.landing = null;       // after a jump: { at, ct } until the song is moving again
    this.lastSeek = -Infinity;
    this.settleUntil = 0;
    this.nudging = false;
  }
  #src(u) {
    const abs = new URL(u, location.href).href;
    if (this.audio.src !== abs) { this.audio.src = abs; this.landing = null; this.lastSeek = -Infinity; }
  }
  /** start (and pause) the song from a click, so later syncs may play it (u: the song about to play) */
  unlock(u = this.url()) {
    if (!u) return;
    this.#src(u);
    this.audio.play().then(() => { if (this.position() === null) this.audio.pause(); }).catch(() => {});
    if (this.blocked) { this.blocked = false; this.onBlocked(false); }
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
    this.#src(u);
    const a = this.audio, now = this.now();
    const want = Math.max(0, (pos - this.delayMs()) / 1000);
    if (a.paused) {
      if (this.blocked && !force) return;      // waiting for a click
      this.#jump(want);
      a.play().then(() => { if (this.blocked) { this.blocked = false; this.onBlocked(false); } })
        .catch(() => { this.landing = null; if (!this.blocked) { this.blocked = true; this.onBlocked(true); } });
      return;
    }
    if (force) { this.#jump(want); return; }
    // still getting there: seeking, not enough of the song yet, or its clock hasn't moved since the jump
    if (this.landing) {
      const moving = !a.seeking && a.readyState >= 3 && a.currentTime !== this.landing.ct;
      if (!moving && now - this.landing.at < STALL_MS) return;
      // sounding again: how far off did it land? Jump that much further next time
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
