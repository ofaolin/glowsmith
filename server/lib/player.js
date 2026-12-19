// The show player: streams frames to controllers over DDP (lib/ddp.js) at the
// show's step, from
//   - a show's .fseq (xLights sequence shows),
//   - its timeline, rendered with WLED's own effect code (the wasm engine,
//     www/js/show-timeline.js: the same code the editor's preview uses), or
//   - WLED's Rainbow across a show's outputs as one long strip, to check the
//     outputs are in the right order (test), or
//   - white flashes on a metronome's beats on every controller, with clicks
//     to hear, to set each controller's delay by eye and ear (the sync check).
// Each controller can show its frames late (Wi-Fi, WLED's buffering, long
// strings): settings.shows.delays[controllerId] ms. Its frames are sent that
// much early, i.e. rendered at show time t + delay.
// One thing plays at a time; a list of shows plays one after another (a
// schedule's "Play shows"), optionally on repeat until a set time.
// While it plays, the controllers are in WLED's realtime mode; when it stops
// they are sent {"live": false} so they go back to their own effect at once
// (otherwise WLED waits ~2.5 s).
// The song can play from this server's sound output (lib/audio-out.js).
// Starting takes a moment (engines, DNS, power): every play / test / sync check
// / stop takes a ticket (this.req) first, and a start whose ticket is no longer
// the latest when it resumes drops what it made and returns the status with
// replaced: true. The old run is detached at once when the new one starts; its
// controllers are handed back in the background.
// See docs/ARCHITECTURE.md "Shows".
import dns from "node:dns/promises";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { DDP_PORT } from "./ddp.js";
import { FseqReader } from "./fseq.js";
import { parseHost } from "./proxy.js";
import { HttpError } from "./http-util.js";
import { autoOutputs } from "./shows.js";
import { LaneRenderer, TL_STEP_MS } from "../../www/js/show-timeline.js";

export const TEST_FX = 9;              // "Rainbow": a gradient that runs across every output
export const TEST_STEP_MS = 25;
export const LIST_GAP_MS = 1000;       // between shows of a list (WLED stays in realtime mode for 2.5 s)
const MAX_TEST_LEDS = 16384;
export const MAX_DELAY_MS = 500;       // a controller's delay: 0..500 ms
// the sync check: a short white flash on each beat, a step fine enough to place it within 10 ms
export const SYNC_STEP_MS = 10;
export const SYNC_FLASH_MS = 80;
export const SYNC_LEAD_MS = 1000;      // the first beat: after the sound player has started
const SYNC_KEEPALIVE_MS = 100;         // frames are sent when a flash starts or ends, and at least this often
const SYNC_WHITE = 180;                // not full white: every LED at once, briefly (power supplies)
const STATUS_EVERY_MS = 1000;
const LOOKUP_MS = 1500;                // a name (wled.local) that doesn't resolve in this long: that controller is skipped, the others start on time

export class Player {
  // shows: Shows; controllers: Controllers; sender: DdpSender;
  // createEngine: (opts) => engine (www/engine/wled-engine.js);
  // audio: { out: AudioOut, command(song, startMs) → { bin, args, name } (throws why not) | null when the song plays elsewhere, latencyMs() };
  // onBusy(): something starts (power on the FM transmitter…); onIdle(): nothing plays any more
  // positions(outputs) → Map(controllerId → LED positions in the house): for Glowsmith's own effects that cross it (house-map.js)
  // delays() → { controllerId: ms } how late each controller shows its frames (read on every frame: changes apply at once)
  // lookup(host) → IPv4 address of a controller's name; lookupMs: how long it may take (tests)
  constructor({ shows, controllers, sender, log, emit, activity, createEngine, audio = null, onBusy, onIdle, now = () => performance.now(), gapMs = LIST_GAP_MS, positions = null, delays = null,
    lookup = host => dns.lookup(host, { family: 4 }).then(r => r.address), lookupMs = LOOKUP_MS }) {
    Object.assign(this, { shows, controllers, sender, log, now, createEngine, audio, gapMs, positions, delays, lookup, lookupMs });
    this.handBacks = new Set();   // hand-backs ({"live": false}) still on their way, from runs that were stopped
    this.emit = emit || (() => {});
    this.activity = activity || (() => {});
    this.onBusy = onBusy || (() => {});
    this.onIdle = onIdle || (() => {});
    this.req = 0;        // the latest play / test / sync check / stop: earlier starts still on their way give up
    this.cur = null;     // the run in progress
    this.last = null;    // { showId, name, endedAt, reason } of the last run
    this.list = null;    // { ids, index, loop, untilAt, label } a list of shows playing one after another
    this.listTimer = null; this.untilTimer = null;
  }

  #listStatus() {
    const l = this.list;
    if (!l) return null;
    const ni = l.index + 1 < l.ids.length ? l.index + 1 : l.loop ? 0 : -1;
    return { index: l.index, count: l.ids.length, loop: l.loop, untilAt: l.untilAt ? new Date(l.untilAt).toISOString() : null, label: l.label || null,
      next: ni >= 0 ? { showId: l.ids[ni], name: this.#name(l.ids[ni]) } : null };
  }
  #name(id) { try { return this.shows.get(id).name; } catch { return "(deleted)"; } }

  status() {
    const c = this.cur;
    if (!c) return { state: "idle", last: this.last, list: this.#listStatus(), at: Date.now() };
    return {
      state: c.state, mode: c.mode, showId: c.showId, name: c.name, loop: c.loop,
      positionMs: c.state === "playing" ? Math.min(c.durationMs, Math.max(c.from, Math.round(this.now() - c.t0))) : c.startMs,
      durationMs: c.durationMs, stepMs: c.stepMs, frames: c.frames, dropped: c.dropped,
      outputs: c.targets.map(t => ({ controllerId: t.controllerId, name: t.name, ip: t.ip, port: t.port, leds: t.leds, error: t.error })),
      audio: c.audio ? { out: "server", player: c.audio.name, error: c.audio.error } : null,
      ...(c.sync ? { sync: { bpm: c.sync.bpm, beatMs: c.sync.beatMs, flashMs: c.sync.flashMs, leadMs: c.sync.leadMs } } : {}),
      list: this.#listStatus(),
      at: Date.now(),
    };
  }

  #emit() { this.emit("player", this.status()); }

  /** Is `controllerId` getting frames right now? */
  streaming(controllerId) { return !!this.cur?.targets.some(t => t.controllerId === controllerId && !t.error); }

  /** Play one show (manual): ends a list that was playing. */
  async play(showId, opts = {}) {
    this.#prepare(showId, opts).reader?.close();   // check first: a show that can't play leaves the list alone
    this.#clearList();
    return this.#playShow(showId, opts, ++this.req);
  }

  // a start that was overtaken by a later play / stop while it waited
  #replaced() { return { ...this.status(), replaced: true }; }

  // what a show needs to play, or why it can't
  #prepare(showId, { startMs = 0 } = {}) {
    const show = this.shows.get(showId);
    if (!show.outputs.length) throw new HttpError(409, "this show has no outputs: say which controller gets which channels");
    if (!Number.isFinite(startMs) || startMs < 0) throw new HttpError(400, "startMs must be 0 or more");
    if (show.kind === "timeline") {
      const tl = show.timeline;
      if (!tl?.cues?.length) throw new HttpError(409, "the timeline is empty: add some cues first");
      if (startMs >= tl.durationMs) throw new HttpError(400, "startMs is past the end of the show");
      return { show, durationMs: tl.durationMs, stepMs: TL_STEP_MS, frames: Math.ceil(tl.durationMs / TL_STEP_MS) };
    }
    if (!show.sequence) throw new HttpError(409, "upload the sequence (.fseq) first");
    let reader;
    try { reader = FseqReader.open(this.shows.sequencePath(showId)); }
    catch (e) { throw new HttpError(409, `the sequence can't be read: ${e.message}`); }
    if (startMs >= reader.durationMs) { reader.close(); throw new HttpError(400, "startMs is past the end of the show"); }
    return { show, reader, durationMs: reader.durationMs, stepMs: reader.stepMs, frames: reader.frames };
  }

  async #playShow(showId, { startMs = 0, loop = false } = {}, req) {
    const p = this.#prepare(showId, { startMs });
    const { show } = p;
    let lanes = null;
    if (show.kind === "timeline") {
      lanes = new Map();
      let pos = null;
      try { pos = this.positions?.(show.outputs) || null; } catch (e) { this.log?.warn?.(`house positions: ${e.message}`); }
      try {
        for (const o of show.outputs) {
          const lane = await LaneRenderer.create({ createEngine: this.createEngine, leds: o.leds, timeline: show.timeline, controllerId: o.controllerId, order: show.outputs.map(x => x.controllerId), positions: pos?.get(o.controllerId) || null, at: startMs });
          lanes.set(o.controllerId, lane);
          if (req !== this.req) { for (const l of lanes.values()) l.destroy(); p.reader?.close(); return this.#replaced(); }
        }
      } catch (e) { for (const l of lanes.values()) l.destroy(); p.reader?.close(); throw e; }
    }
    if (req !== this.req) { p.reader?.close(); return this.#replaced(); }
    return this.#start(req, {
      mode: "show", showId, name: show.name, loop: !!loop, startMs, outputs: show.outputs,
      stepMs: p.stepMs, frames: p.frames, durationMs: p.durationMs, reader: p.reader, lanes,
      song: show.audio ? { file: this.shows.audioPath(showId), type: show.audio.type } : null,
    });
  }

  /**
   * Play shows one after another (a schedule's "Play shows"). loop: start over
   * after the last; untilAt: stop then (epoch ms). Shows that can't play are skipped.
   */
  async playList(ids, { loop = false, untilAt = null, label = null } = {}) {
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, "no shows to play");
    if (untilAt !== null && untilAt <= Date.now()) throw new HttpError(400, "the end time has already passed");
    const ok = ids.filter(id => { try { this.#prepare(id).reader?.close(); return true; } catch { return false; } });
    if (!ok.length) throw new HttpError(409, "none of these shows can play (each needs outputs, and a sequence or cues)");
    this.#clearList();
    this.list = { ids: ok, index: 0, loop: !!loop, untilAt, label };
    if (untilAt) {
      this.untilTimer = setTimeout(() => this.stop(`stopped at ${new Date(untilAt).toTimeString().slice(0, 5)}`), Math.min(untilAt - Date.now(), 2 ** 31 - 1));
      this.untilTimer.unref?.();
    }
    return this.#listPlay(0);
  }

  // starts list item `i`, skipping shows that fail; gives up after a full round of failures
  async #listPlay(i, tries = 0) {
    const l = this.list;
    if (!l) return this.status();
    l.index = i;
    try { return await this.#playShow(l.ids[i], {}, ++this.req); }
    catch (e) {
      if (this.list !== l) throw e;
      this.activity({ kind: "show", ok: false, msg: `Skipped "${this.#name(l.ids[i])}": ${e.message}` });
      const next = i + 1 < l.ids.length ? i + 1 : l.loop ? 0 : -1;
      if (next < 0 || tries + 1 >= l.ids.length) { this.#clearList(); this.#emit(); this.#idleIfDone(); throw e; }
      return this.#listPlay(next, tries + 1);
    }
  }

  #clearList() {
    this.list = null;
    clearTimeout(this.listTimer); clearTimeout(this.untilTimer);
    this.listTimer = this.untilTimer = null;
  }

  // after a show of the list finished: the next one, a moment later. false = the list is over
  #listNext() {
    const l = this.list;
    const next = l.index + 1 < l.ids.length ? l.index + 1 : l.loop ? 0 : -1;
    if (next < 0) { this.#clearList(); return false; }
    l.index = next;
    this.listTimer = setTimeout(() => {
      this.listTimer = null;
      if (this.list === l) this.#listPlay(next).catch(e => this.log?.warn?.(`show list: ${e.message}`));
    }, this.gapMs);
    this.listTimer.unref?.();
    return true;
  }

  /** Runs WLED's Rainbow across the show's outputs (in channel order) for `seconds`. */
  async test(showId, { seconds = 10, fx = TEST_FX } = {}) {
    const show = this.shows.get(showId);
    if (!show.outputs.length) throw new HttpError(409, "this show has no outputs: say which controller gets which channels");
    if (!Number.isFinite(seconds) || seconds < 1 || seconds > 120) throw new HttpError(400, "seconds must be 1-120");
    this.#clearList();
    const req = ++this.req;
    const outputs = [...show.outputs].sort((a, b) => a.channel - b.channel);
    const total = Math.min(MAX_TEST_LEDS, outputs.reduce((s, o) => s + o.leds, 0));
    const eng = await this.createEngine({ ledCount: total, seed: 1 });
    if (req !== this.req) { eng.destroy(); return this.#replaced(); }
    eng.setState({ on: true, bri: 255, transition: 0, seg: [{ id: 0, start: 0, stop: total, fx, sx: 160, ix: 128, pal: 0 }] });
    const durationMs = Math.round(seconds * 1000);
    return this.#start(req, {
      mode: "test", showId, name: show.name, loop: false, startMs: 0, outputs,
      stepMs: TEST_STEP_MS, frames: Math.ceil(durationMs / TEST_STEP_MS), durationMs, engine: eng,
    });
  }

  /**
   * The sync check: every controller (whose LED count is known) flashes white on
   * each beat of a metronome for `seconds`, each `delay` early; `song` ({ file, type })
   * is the click track when the server plays the sound (else a browser plays the clicks).
   */
  async syncTest({ seconds = 30, bpm = 100, song = null } = {}) {
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > 120) throw new HttpError(400, "seconds must be 5-120");
    if (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) throw new HttpError(400, "bpm must be 40-240");
    const outputs = autoOutputs(this.controllers.list().map(x => ({ id: x.id, leds: this.controllers.status(x.id)?.info?.leds?.count })));
    if (!outputs.length) throw new HttpError(409, "no controller to flash: none has reported its LED count yet");
    this.#clearList();
    const durationMs = Math.round(seconds * 1000);
    return this.#start(++this.req, {
      mode: "sync", showId: null, name: "Sync check", loop: false, startMs: 0, outputs, song,
      stepMs: SYNC_STEP_MS, frames: Math.ceil(durationMs / SYNC_STEP_MS), durationMs,
      sync: { bpm, beatMs: 60000 / bpm, flashMs: SYNC_FLASH_MS, leadMs: SYNC_LEAD_MS },
    });
  }

  /** A timeline was saved: the show playing it picks up the change at once. */
  updateTimeline(show) {
    const c = this.cur;
    if (!c?.lanes || c.showId !== show.id || show.kind !== "timeline") return;
    for (const lane of c.lanes.values()) lane.setTimeline(show.timeline);
    if (show.timeline.durationMs !== c.durationMs) { c.durationMs = show.timeline.durationMs; c.frames = Math.ceil(c.durationMs / c.stepMs); this.#emit(); }
  }

  async #start(req, run) {
    // the run playing now stops at once (not after its controllers have been handed back,
    // which can take seconds): those this run takes over get its frames instead
    if (this.cur) {
      const taking = new Set(run.outputs.map(o => o.controllerId));
      this.#end("replaced", { keepList: true, keep: taking }).catch(e => this.log?.warn?.(`player: ${e.message}`));
    }
    const c = this.cur = { ...run, state: "starting", dropped: 0, lastFrame: -1, laps: 0, timer: null, statusTimer: null, audioTimer: null, targets: [], audio: null };
    this.#emit();
    try {
      const busy = Promise.resolve().then(() => this.onBusy()).catch(e => this.log?.warn(`show power: ${e.message}`));
      const targets = await this.#targets(run.outputs);
      await busy;
      if (this.cur !== c || req !== this.req) {   // stopped, or another start came after this one
        if (this.cur === c) await this.#end("replaced", { quiet: true, keepList: true, handBack: false });
        else this.#release(c);   // already released when it was ended: harmless again
        return this.#replaced();
      }
      c.targets = targets;
      if (!c.targets.some(t => !t.error)) throw new HttpError(502, `no controller can be reached: ${c.targets.map(t => `${t.name}: ${t.error}`).join("; ")}`);
    } catch (e) {
      if (this.cur === c) await this.#end("failed: " + e.message, { quiet: true, keepList: true });
      throw e;
    }
    c.state = "playing";
    this.#clockStart(c, run.startMs);
    // the test pattern: one long strip; each output is its slice
    if (c.engine) { let at = 0; for (const t of c.targets) { t.stripAt = at; at += t.leds; } }
    this.activity({ kind: "show", ok: true, msg: `${run.mode === "test" ? "Testing outputs of" : run.mode === "sync" ? "Running the" : "Playing"} "${run.name}" on ${c.targets.filter(t => !t.error).map(t => t.name).join(", ")}` });
    this.#tick(c);
    this.#repoll(c.targets);
    c.statusTimer = setInterval(() => this.#emit(), STATUS_EVERY_MS);
    c.statusTimer.unref?.();
    this.#emit();
    return this.status();
  }

  // Starts the clock at `startMs` and, when the song plays from this server, the song.
  // The lights wait for the sound to come out (latencyMs > 0), or the song waits (< 0).
  #clockStart(c, startMs) {
    let wait = 0;
    if (c.mode !== "test" && c.song && this.audio) {   // a show's song, or the sync check's clicks
      let cmd = null;
      try { cmd = this.audio.command(c.song, startMs); }
      catch (e) {
        if (!c.audio) this.activity({ kind: "show", ok: false, msg: `"${c.name}": no sound from the server: ${e.message}` });
        c.audio = { name: null, error: e.message };
      }
      if (cmd) {
        const lat = Math.round(this.audio.latencyMs?.() || 0);
        wait = Math.max(0, lat);
        c.audio = { name: cmd.name, error: null };
        const go = () => {
          if (this.cur !== c) return;
          this.audio.out.start(cmd, { onExit: err => {
            if (this.cur !== c || !err) return;
            c.audio.error = err;
            this.activity({ kind: "show", ok: false, msg: `"${c.name}": the song stopped: ${err}` });
            this.#emit();
          } });
        };
        clearTimeout(c.audioTimer);
        if (lat < 0) { c.audioTimer = setTimeout(go, -lat); c.audioTimer.unref?.(); } else go();
      }
    }
    c.t0 = this.now() - startMs + wait;
    c.from = startMs;   // nothing before this: the lights wait while the sound comes through
    // WLED's effects run on a clock that only goes forward for the whole run: laps, a song
    // starting over and a timeline made shorter while it plays don't move it back
    if (c.clock0 === undefined) c.clock0 = c.t0;
  }

  // Resolve each output's controller to an IP once (a .local name would be
  // looked up on every packet otherwise), and make sure it has power.
  async #targets(outputs) {
    return Promise.all(outputs.map(async o => {
      const ctl = this.controllers.get(o.controllerId);
      const t = { controllerId: o.controllerId, name: ctl?.name || o.controllerId, leds: o.leds, channel: o.channel, ip: null, port: DDP_PORT, error: null, buf: Buffer.alloc(o.leds * 3) };
      if (!ctl) { t.error = "controller removed"; return t; }
      t.port = ctl.ddpPort || DDP_PORT;
      try {
        const host = parseHost(ctl.host)?.hostname;
        if (!host) throw new Error("bad address");
        // a name: looked up for a bounded time (mDNS can take seconds); too slow, the address the controller itself
        // reported to the status polls does (a name that doesn't exist is an error: the host was mistyped)
        const ip = net.isIP(host) ? host : await this.#lookup(host).catch(e => (e.timedOut && this.#knownIp(o.controllerId)) || Promise.reject(e));
        if (net.isIP(ip) !== 4) throw new Error("IPv6 isn't supported for streaming yet: give the controller an IPv4 address");
        t.ip = ip;
        await this.controllers.ensurePowered(o.controllerId);
      } catch (e) { t.error = e.message; }
      return t;
    }));
  }
  // the IPv4 address a controller reported while it was online (not WLED's own access point)
  #knownIp(controllerId) {
    const st = this.controllers.status?.(controllerId), ip = st?.online ? st.info?.ip : null;
    return net.isIPv4(ip) && ip !== "0.0.0.0" && ip !== "4.3.2.1" ? ip : null;
  }
  #lookup(host) {
    let t;
    const late = new Promise((_, reject) => { t = setTimeout(() => reject(Object.assign(new Error(`${host} couldn't be found in ${this.lookupMs / 1000} s (DNS / mDNS)`), { timedOut: true })), this.lookupMs); t.unref?.(); });
    return Promise.race([Promise.resolve().then(() => this.lookup(host)), late]).finally(() => clearTimeout(t));
  }

  #tick(c) {
    if (this.cur !== c || c.state !== "playing") return;
    const pos = this.now() - c.t0;
    if (pos < c.from) {   // waiting for the song to come out of the speakers
      c.timer = setTimeout(() => this.#tick(c), Math.max(1, c.from - pos));
      return;
    }
    let n = Math.floor(pos / c.stepMs);
    if (n >= c.frames) {
      if (!c.loop) {
        const more = !!this.list && c.mode === "show" && this.#listNext();
        this.#end("finished", { handBack: !more, keepList: more });
        return;
      }
      if (c.audio?.name) {   // the server plays the song: it starts over with the lights
        c.laps++;
        this.#clockStart(c, 0);
        c.lastFrame = -1;
        this.#emit();
        c.timer = setTimeout(() => this.#tick(c), Math.max(0, c.t0 - this.now()));
        return;
      }
      const laps = Math.floor(n / c.frames);
      c.t0 += laps * c.frames * c.stepMs;
      c.laps += laps;
      c.from = 0;
      n -= laps * c.frames;
      c.lastFrame = -1;
      this.#emit();
    }
    if (n !== c.lastFrame) {
      if (c.lastFrame >= 0 && n > c.lastFrame + 1) c.dropped += n - c.lastFrame - 1;
      c.lastFrame = n;
      try { this.#send(c, n, this.now() - c.t0, this.#delays(c)); }
      catch (e) { this.log?.error(`player: ${e.message}`); this.#end("failed: " + e.message); return; }
    }
    const due = c.t0 + (n + 1) * c.stepMs;
    c.timer = setTimeout(() => this.#tick(c), Math.max(0, due - this.now()));
  }

  // each controller's delay (ms, 0..MAX_DELAY_MS) for this frame; the test pattern only checks the order: none
  #delays(c) {
    if (c.mode === "test" || !this.delays) return null;
    let d;
    try { d = this.delays(); } catch { return null; }
    return d && typeof d === "object" ? d : null;
  }

  // Where a controller `d` ms late is in the show at frame n: d ahead. Past the
  // end it's in the next lap when the show loops on its own clock, otherwise it
  // holds the last frame (a loop with the song from the server waits for the
  // song to start again). → { k: frame (fractional when d isn't whole frames) }
  #ahead(c, n, d) {
    let k = n + d / c.stepMs;
    if (k > c.frames - 1) {
      if (c.loop && !c.audio?.name) k %= c.frames; else k = c.frames - 1;
    }
    return { k: Math.max(0, k) };
  }

  #send(c, n, pos, delays) {
    const dOf = t => { const d = delays?.[t.controllerId]; return Number.isFinite(d) ? Math.max(0, Math.min(MAX_DELAY_MS, d)) : 0; };
    if (c.reader) {
      // a frame each: by frame number, so the reader (one decompressed block kept) moves forward
      const by = new Map();
      for (const t of c.targets) {
        if (t.error) continue;
        const k = this.#ahead(c, n, Math.round(dOf(t) / c.stepMs) * c.stepMs).k;   // whole frames: the nearest
        (by.get(k) || by.set(k, []).get(k)).push(t);
      }
      for (const k of [...by.keys()].sort((a, b) => a - b)) {
        const frame = c.reader.read(k);
        for (const t of by.get(k)) c.reader.copy(frame, t.channel - 1, t.buf.length, t.buf);
      }
      for (const ts of by.values()) for (const t of ts) this.sender.send(t.ip, t.port, t.buf);
    } else if (c.lanes) {
      for (const t of c.targets) {
        if (t.error) continue;
        const { k } = this.#ahead(c, n, dOf(t));
        const at = k * c.stepMs, lane = c.lanes.get(t.controllerId);
        if (lane) t.buf.set(lane.render(at, this.now() - c.clock0 + dOf(t)).subarray(0, t.buf.length)); else t.buf.fill(0);
        this.sender.send(t.ip, t.port, t.buf);
      }
    } else if (c.sync) {
      const { beatMs, flashMs, leadMs } = c.sync, at = n * c.stepMs;
      for (const t of c.targets) {
        if (t.error) continue;
        const x = at + dOf(t) - leadMs, lit = x >= 0 && x % beatMs < flashMs;
        if (lit === t.lit && at - t.sentAt < SYNC_KEEPALIVE_MS) continue;
        t.lit = lit; t.sentAt = at;
        t.buf.fill(lit ? SYNC_WHITE : 0);
        this.sender.send(t.ip, t.port, t.buf);
      }
    } else {
      const rgb = c.engine.render(pos);
      for (const t of c.targets) {
        if (t.error) continue;
        const a = t.stripAt * 3, b = Math.min(rgb.length, a + t.buf.length);
        t.buf.fill(0);
        if (b > a) t.buf.set(rgb.subarray(a, b));
        this.sender.send(t.ip, t.port, t.buf);
      }
    }
  }

  #release(c) {
    clearTimeout(c.timer); clearInterval(c.statusTimer); clearTimeout(c.audioTimer);
    if (c.released) return;
    c.released = true;
    c.reader?.close();
    c.engine?.destroy();
    if (c.lanes) for (const l of c.lanes.values()) l.destroy();
    if (c.audio?.name) this.audio?.out.stop();
  }

  // handBack: send {"live": false} (not when the next show of a list follows);
  // keepList: a list goes on after this; keep: controller ids the next run takes over (not handed back)
  async #end(reason, { quiet = false, handBack = true, keepList = false, keep = null } = {}) {
    const c = this.cur;
    if (!c) return;
    this.cur = null;
    this.#release(c);
    this.last = { showId: c.showId, name: c.name, mode: c.mode, endedAt: new Date().toISOString(), reason };
    if (!quiet) this.activity({ kind: "show", ok: !reason.startsWith("failed"), msg: `"${c.name}" ${c.mode === "test" ? "test " : ""}${reason}` });
    if (!keepList) this.#clearList();
    this.#emit();
    this.#idleIfDone();
    if (!handBack) return;
    await this.#handBack(c.targets.filter(t => !t.error && !keep?.has(t.controllerId)));
  }

  // hand the controllers back to their own effects now, not after WLED's timeout; one a new run has taken meanwhile
  // (play right after stop) is left in realtime mode. Tracked, so a shutdown can wait for them (close)
  #handBack(targets) {
    const p = (async () => {
      const back = targets.filter(t => !this.streaming(t.controllerId));
      await Promise.all(back.map(t => this.streaming(t.controllerId) ? null :
        this.controllers.link(t.controllerId)?.json("/json/state", { live: false }, { timeoutMs: 3000, waitMs: 5000 }).catch(() => {})));
      this.#repoll(back);
    })();
    this.handBacks.add(p);
    p.finally(() => this.handBacks.delete(p)).catch(() => {});
    return p;
  }

  #idleIfDone() {
    if (this.cur || this.list) return;
    Promise.resolve().then(() => this.onIdle()).catch(e => this.log?.warn(`show power: ${e.message}`));
  }

  // status polls soon, so status.live (and the dashboard) catch up with realtime starting or ending
  #repoll(targets) {
    const t = setTimeout(() => { for (const x of targets) if (!x.error && this.controllers.get(x.controllerId)) this.controllers.pollSoon(x.controllerId); }, 600);
    t.unref?.();
  }

  /** Stop what is playing (if anything), and the list it belongs to. The run ends at once (no more frames, the
   *  song stops, the status says idle); the controllers are handed back in the background (a hung one takes seconds). */
  async stop(reason = "stopped") {
    const hadList = !!this.list;
    this.#clearList();
    this.req++;   // a start still on its way gives up
    if (this.cur) this.#end(reason).catch(e => this.log?.warn?.(`player: ${e.message}`));
    else if (hadList) { this.#emit(); this.#idleIfDone(); }
    return this.status();
  }

  /** Shutting down: the run ends; → a promise of the hand-backs (the caller bounds the wait) */
  close() {
    this.req++;
    this.#clearList();
    const c = this.cur;
    this.cur = null;
    if (c) { this.#release(c); this.#handBack(c.targets.filter(t => !t.error)).catch(() => {}); }
    return Promise.all([...this.handBacks]).then(() => {}, () => {});
  }
}
