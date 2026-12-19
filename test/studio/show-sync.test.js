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
const { BufferFollower, fitsInMemory } = await import("../../www/js/show-sync.js");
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
    decodeAudioData: (bytes, ok) => { const b = { duration: 240, sampleRate: 48000, numberOfChannels: 2 }; ok?.(b); return Promise.resolve(b); },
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

// ------------------------------------------------------------------ what gets decoded whole (C2) and a song that can't load (C3)
test("fitsInMemory: decoded size, from the length when known (sampleRate × channels × 4), else compressed bytes", () => {
  assert.equal(fitsInMemory({ durationMs: 3 * 60000 }), true, "a 3-minute song");
  assert.equal(fitsInMemory({ durationMs: 10 * 60000, sampleRate: 48000, channels: 2 }), true, "10 min stereo 48 kHz: 230 MB");
  assert.equal(fitsInMemory({ durationMs: 11.5 * 60000, sampleRate: 48000, channels: 2 }), false, "11.5 min: 265 MB");
  assert.equal(fitsInMemory({ durationMs: 20 * 60000 }), false, "a 20-minute medley");
  assert.equal(fitsInMemory({ durationMs: 20 * 60000, sampleRate: 44100, channels: 1 }), true, "20 min mono 44.1 kHz: 212 MB");
  assert.equal(fitsInMemory({ durationMs: 60 * 60000, bytes: 1000 }), false, "an hour: the length counts, not the small file");
  assert.equal(fitsInMemory({ bytes: 59 * 1024 * 1024 }), true, "no length known: the old 60 MB cap on the file");
  assert.equal(fitsInMemory({ bytes: 61 * 1024 * 1024 }), false);
  assert.equal(fitsInMemory({}), true);
  assert.equal(fitsInMemory({ durationMs: 0, bytes: NaN }), true, "nothing known: try it");
});

async function settle() { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)); }
function withFetch(fn, body) {
  const real = globalThis.fetch;
  globalThis.fetch = fn;
  return body().finally(() => { globalThis.fetch = real; });
}

test("Web Audio: a long show's song isn't downloaded or decoded here (the element streams it); a decoded one that's bigger than it said is dropped", async () => {
  let fetched = 0;
  await withFetch(async () => { fetched++; return { ok: true, headers: { get: () => "1000" }, arrayBuffer: async () => new ArrayBuffer(8) }; }, async () => {
    const clock = { now: 0 }, ctx = fakeContext(clock);
    const long = new BufferFollower({ position: () => 1000, url: () => "/long.mp3", durationMs: () => 25 * 60000, context: ctx });
    long.unlock("/long.mp3");
    await settle();
    assert.equal(fetched, 0, "not fetched");
    assert.equal(long.unusable("/long.mp3"), true, "handed to the element");
    assert.equal(long.failed, false);
    // the show says 3 minutes but the song decodes to 20: dropped, to the element
    ctx.decodeAudioData = (bytes, ok) => { const b = { duration: 1200, sampleRate: 48000, numberOfChannels: 2, length: 1200 * 48000 }; ok?.(b); return Promise.resolve(b); };
    const big = new BufferFollower({ position: () => 1000, url: () => "/big.mp3", durationMs: () => 3 * 60000, context: ctx });
    big.unlock("/big.mp3");
    await settle();
    assert.equal(fetched, 1);
    assert.equal(big.unusable("/big.mp3"), true, "dropped after decoding");
    assert.equal(big.song.buf, null);
    big.sync();
    assert.equal(big.view.paused, true, "nothing plays from Web Audio");
    // a short one is decoded and plays (the smooth path)
    ctx.decodeAudioData = (bytes, ok) => { const b = { duration: 240, sampleRate: 48000, numberOfChannels: 2 }; ok?.(b); return Promise.resolve(b); };
    const short = new BufferFollower({ position: () => 1000, url: () => "/short.mp3", durationMs: () => 4 * 60000, context: ctx });
    short.unlock("/short.mp3");
    await settle();
    assert.equal(short.unusable("/short.mp3"), false);
    assert.ok(short.song.buf);
  });
});

test("Web Audio: a song that 404s (or a network that's down, after retries) is `failed`, not handed to the element; unlock() tries again", async () => {
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, Math.min(ms, 1), ...a);   // the retry waits, shortened
  try {
    let calls = 0;
    const failures = [];
    await withFetch(async () => { calls++; return { ok: false, status: 404, headers: { get: () => null } }; }, async () => {
      const ctx = fakeContext({ now: 0 });
      const f = new BufferFollower({ position: () => 1000, url: () => "/gone.mp3", context: ctx, onFailed: v => failures.push(v) });
      f.unlock("/gone.mp3");
      await settle();
      assert.equal(calls, 1, "a 404 is final: no retries");
      assert.equal(f.failed, true);
      assert.equal(f.unusable("/gone.mp3"), false, "the element would only 404 too");
      assert.deepEqual(failures, [true]);
      f.sync(); f.sync();
      assert.equal(calls, 1, "left alone until a click");
      // a tap: tried again, and this time it's there
      globalThis.fetch = async () => { calls++; return { ok: true, headers: { get: () => "1000" }, arrayBuffer: async () => new ArrayBuffer(8) }; };
      f.unlock("/gone.mp3");
      await settle();
      assert.equal(calls, 2);
      assert.equal(f.failed, false);
      assert.deepEqual(failures, [true, false]);
      assert.ok(f.song.buf);
    });
    // the network: three tries, then failed
    calls = 0;
    await withFetch(async () => { calls++; throw new TypeError("Failed to fetch"); }, async () => {
      const f = new BufferFollower({ position: () => 1000, url: () => "/x.mp3", context: fakeContext({ now: 0 }) });
      f.unlock("/x.mp3");
      await new Promise(r => realTimeout(r, 30));
      assert.equal(calls, 3);
      assert.equal(f.failed, true);
    });
    // a server that's starting up (503), then there
    calls = 0;
    await withFetch(async () => (++calls < 2 ? { ok: false, status: 503, headers: { get: () => null } } : { ok: true, headers: { get: () => "1000" }, arrayBuffer: async () => new ArrayBuffer(8) }), async () => {
      const f = new BufferFollower({ position: () => 1000, url: () => "/y.mp3", context: fakeContext({ now: 0 }) });
      f.unlock("/y.mp3");
      await new Promise(r => realTimeout(r, 30));
      assert.equal(calls, 2);
      assert.equal(f.failed, false);
      assert.ok(f.song.buf);
    });
  } finally { globalThis.setTimeout = realTimeout; }
});

test("<audio>: a media error (404) is `failed` and the element is paused, not left 'playing' in silence; a click loads it again", async () => {
  const clock = { now: 0 };
  const audio = fakeAudio(clock, { stallMs: 0 });
  audio.error = null;
  const listeners = {};
  audio.addEventListener = (k, fn) => { listeners[k] = fn; };
  let loads = 0;
  Object.defineProperty(audio, "src", { get() { return this._src || ""; }, set(v) { this._src = v; loads++; this.error = null; } });
  const failures = [];
  const f = new SongFollower({ position: () => 20000 + clock.now, url: () => "/song.mp3", audio, now: () => clock.now, onFailed: v => failures.push(v) });
  f.unlock();
  await Promise.resolve();
  f.sync();
  assert.equal(audio.paused, false);
  // the browser gives up on the file: paused stays false, error is set, "error" fires
  audio.error = { code: 4 };
  listeners.error();
  assert.equal(f.failed, true);
  assert.equal(audio.paused, true, "paused");
  assert.deepEqual(failures, [true]);
  const before = loads;
  for (let i = 0; i < 10; i++) { clock.now += 250; f.sync(); }
  assert.equal(loads, before, "not loaded again and again");
  assert.equal(audio.paused, true);
  // a tap: loaded again (the same src, set again), playing
  f.unlock();
  await Promise.resolve();
  assert.equal(loads, before + 1, "loaded again");
  assert.equal(f.failed, false);
  assert.deepEqual(failures, [true, false]);
  clock.now += 250; f.sync();
  assert.equal(audio.paused, false);
  // a.error set without the event (seen on a sync): the same
  audio.error = { code: 2 };
  clock.now += 250; f.sync();
  assert.equal(f.failed, true);
  assert.equal(audio.paused, true);
});
