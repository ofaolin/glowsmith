// The song follower (www/js/show-sync.js) against a simulated <audio>: a browser
// that takes a while to sound again after each jump (as Safari does) must not
// end up jumping over and over (choppy sound), and small offsets mustn't keep
// changing the playback speed.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.location ??= { href: "http://glowsmith.test/shows.html" };
const { SongFollower } = await import("../../www/js/show-sync.js");

// a fake audio element on a fake clock: after a seek it stays silent (currentTime frozen) for `stallMs`
function fakeAudio(clock, { stallMs }) {
  const a = {
    src: "", paused: true, seeking: false, readyState: 4, duration: 240, playbackRate: 1, preservesPitch: true,
    seeks: 0, rateChanges: 0, _t: 0, _resumeAt: 0,
    get currentTime() { return this._t; },
    set currentTime(v) { this._t = v; this.seeks++; this._resumeAt = clock.now + stallMs; },
    play() { this.paused = false; this._resumeAt = Math.max(this._resumeAt, clock.now + stallMs); return Promise.resolve(); },
    pause() { this.paused = true; },
    tick(ms) { if (!this.paused && clock.now >= this._resumeAt) this._t += ms / 1000 * this.playbackRate; },
  };
  let rate = 1;
  Object.defineProperty(a, "playbackRate", { get: () => rate, set: v => { if (v !== rate) a.rateChanges++; rate = v; } });
  return a;
}

async function run({ stallMs, seconds = 30, jitterMs = 0 }) {
  const clock = { now: 0 };
  const audio = fakeAudio(clock, { stallMs });
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
  const f = new SongFollower({ position: () => 20000 + clock.now + rnd() * jitterMs, url: () => "/song.mp3", audio, now: () => clock.now });
  const offs = [];
  for (let t = 0; t < seconds * 1000; t += 10) {
    clock.now = t;
    audio.tick(10);
    if (t % 250 === 0) { f.sync(); await Promise.resolve(); }
    if (t > seconds * 500) offs.push(audio.currentTime * 1000 - (20000 + clock.now));
  }
  return { audio, worst: Math.max(...offs.map(Math.abs)) };
}

test("a browser slow to sound after a jump (Safari): it jumps a few times at most, then stays in step", async () => {
  const { audio, worst } = await run({ stallMs: 650 });   // measured in WebKit: ~0.3 s to start, ~0.65 s after a jump mid-song
  assert.ok(audio.seeks <= 3, `${audio.seeks} jumps`);
  assert.ok(worst < 45, `${Math.round(worst)} ms off in the second half`);
});

test("a fast browser: in step quickly, the speed changed only a few times", async () => {
  const { audio, worst } = await run({ stallMs: 30 });
  assert.ok(audio.seeks <= 2, `${audio.seeks} jumps`);
  assert.ok(audio.rateChanges <= 6, `${audio.rateChanges} speed changes`);
  assert.ok(worst < 45, `${Math.round(worst)} ms off`);
});

test("a jittery clock (±30 ms): no jumps after the start, few speed changes", async () => {
  const { audio } = await run({ stallMs: 200, jitterMs: 60 });
  assert.ok(audio.seeks <= 3, `${audio.seeks} jumps`);
  assert.ok(audio.rateChanges <= 20, `${audio.rateChanges} speed changes in 30 s`);
});
