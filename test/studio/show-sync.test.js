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

// ------------------------------------------------------------------ Web Audio (BufferFollower)
const { BufferFollower } = await import("../../www/js/show-sync.js");
// a fake AudioContext on the fake clock: its clock may run a little fast (rate), output 20 ms late
function fakeContext(clock, { rate = 1, latency = 0.02 } = {}) {
  const starts = [];
  const param = () => ({ value: 1, setValueAtTime() {}, linearRampToValueAtTime() {} });
  const ctx = {
    state: "running", sampleRate: 48000, starts,
    get currentTime() { return clock.now / 1000 * rate; },
    getOutputTimestamp() { return { contextTime: Math.max(1e-6, this.currentTime - latency), performanceTime: performance.now() }; },
    resume: async () => {},
    createBuffer: () => ({}),
    createGain: () => ({ gain: param(), connect() {} }),
    createBufferSource() { return { connect() {}, start(when, offset) { starts.push({ when, offset }); }, stop() {} }; },
    decodeAudioData: (bytes, ok) => { const b = { duration: 240 }; ok?.(b); return Promise.resolve(b); },
  };
  return ctx;
}

async function runWA({ seconds, jitterMs = 0, rate = 1, jumpAt = null }) {
  const clock = { now: 0 };
  // the follower reads performance.now() too: drive it from the fake clock
  const realNow = performance.now.bind(performance);
  performance.now = () => clock.now;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, headers: { get: () => "1000" }, arrayBuffer: async () => new ArrayBuffer(8) });
  try {
    const ctx = fakeContext(clock, { rate });
    let seed = 3;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) - 0.5;
    const pos = () => 20000 + clock.now - (jumpAt !== null && clock.now >= jumpAt ? 15000 : 0);
    const f = new BufferFollower({ position: () => pos() + rnd() * jitterMs, url: () => "/song.mp3", context: ctx });
    f.unlock("/song.mp3");
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));   // loaded and decoded
    const offs = [];
    for (let t = 0; t < seconds * 1000; t += 250) {
      clock.now = t;
      f.sync();
      if (!f.view.paused && t > 3000) offs.push(f.view.currentTime * 1000 - pos());
    }
    return { starts: ctx.starts.filter(x => x.offset !== undefined).length, worst   // (not the silent blip that unlocks sound)
      : Math.max(...offs.map(Math.abs)) };
  } finally { performance.now = realNow; globalThis.fetch = realFetch; }
}

test("Web Audio: started once, then left alone (nothing to hear), even with a jittery clock", async () => {
  const r = await runWA({ seconds: 60, jitterMs: 80 });
  assert.equal(r.starts, 1, `${r.starts} starts`);
  assert.ok(r.worst < 45, `${Math.round(r.worst)} ms off`);
});

test("Web Audio: the show jumps back (a lap): started again at once", async () => {
  const r = await runWA({ seconds: 30, jumpAt: 12000 });
  assert.equal(r.starts, 2);
  assert.ok(r.worst < 45, `${Math.round(r.worst)} ms off`);
});

test("Web Audio: a sound card clock 0.1% fast: put back now and then, never far off", async () => {
  const r = await runWA({ seconds: 300, rate: 1.001 });
  assert.ok(r.starts >= 3 && r.starts <= 8, `${r.starts} starts in 5 minutes`);
  assert.ok(r.worst < 60, `${Math.round(r.worst)} ms off`);
});
