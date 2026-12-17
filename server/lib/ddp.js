// DDP (Distributed Display Protocol, http://www.3waylabs.com/ddp/): realtime
// pixel data to WLED over UDP. WLED listens on port 4048, shows the pixels
// instead of its effect while they keep coming ("realtime mode", info.live),
// and goes back to its effect ~2.5 s after the last packet (or at once when
// it is sent {"live": false}).
//
// One frame = one or more packets of at most 480 RGB pixels (1440 bytes, so a
// packet fits one Ethernet/Wi-Fi frame); the last one has the PUSH flag, which
// tells WLED to show the frame.
import dgram from "node:dgram";

export const DDP_PORT = 4048;
export const DDP_HEADER = 10;
export const DDP_MAX_DATA = 1440;          // 480 RGB pixels per packet (WLED's DDP_CHANNELS_PER_PACKET)
const VER1 = 0x40, PUSH = 0x01;
const TYPE_RGB24 = 0x0b;                   // RGB, 8 bits per channel
const ID_DISPLAY = 1;                      // default output device

/**
 * Packets for one frame. `rgb`: bytes (3 per pixel). `offset`: where the
 * first byte lands on the controller (bytes, = first LED * 3). `seq`: 1-15,
 * WLED ignores the number but receivers use it to spot reordering.
 */
export function ddpPackets(rgb, { offset = 0, seq = 1 } = {}) {
  const out = [];
  const len = rgb.length;
  if (!len) return out;
  for (let at = 0; at < len; at += DDP_MAX_DATA) {
    const n = Math.min(DDP_MAX_DATA, len - at);
    const p = Buffer.allocUnsafe(DDP_HEADER + n);
    p[0] = VER1 | (at + n >= len ? PUSH : 0);
    p[1] = seq & 0x0f;
    p[2] = TYPE_RGB24;
    p[3] = ID_DISPLAY;
    p.writeUInt32BE(offset + at, 4);
    p.writeUInt16BE(n, 8);
    p.set(rgb.subarray(at, at + n), DDP_HEADER);
    out.push(p);
  }
  return out;
}

/** Parse one DDP packet (for the emulator and tests). → { push, seq, type, id, offset, data } | null */
export function parseDdp(buf) {
  if (!buf || buf.length < DDP_HEADER || (buf[0] & 0xc0) !== VER1) return null;
  const timecode = buf[0] & 0x10 ? 4 : 0;
  const len = buf.readUInt16BE(8);
  const start = DDP_HEADER + timecode;
  if (buf.length < start + len) return null;
  return { push: !!(buf[0] & PUSH), seq: buf[1] & 0x0f, type: buf[2], id: buf[3], offset: buf.readUInt32BE(4), data: buf.subarray(start, start + len) };
}

/**
 * One UDP socket for all controllers. send() never throws and never waits:
 * a frame that can't go out is dropped (the next one is ~25 ms away). Counts
 * what was sent and what failed, per target.
 */
export class DdpSender {
  constructor({ log } = {}) {
    this.log = log;
    this.sock = null;
    this.seq = new Map();      // "host:port" → 1..15
    this.stats = new Map();    // "host:port" → { frames, packets, bytes, errors, lastError }
  }

  #socket() {
    if (this.sock) return this.sock;
    this.sock = dgram.createSocket({ type: "udp4" });
    this.sock.on("error", e => this.log?.warn(`ddp: ${e.message}`));
    this.sock.unref();
    return this.sock;
  }

  /** host: IP or name; rgb: Uint8Array of the controller's LEDs (from `ledOffset`). */
  send(host, port, rgb, { ledOffset = 0 } = {}) {
    const key = `${host}:${port}`;
    const seq = (this.seq.get(key) || 0) % 15 + 1;
    this.seq.set(key, seq);
    let st = this.stats.get(key);
    if (!st) { st = { frames: 0, packets: 0, bytes: 0, errors: 0, lastError: null }; this.stats.set(key, st); }
    const sock = this.#socket();
    st.frames++;
    for (const p of ddpPackets(rgb, { offset: ledOffset * 3, seq })) {
      st.packets++; st.bytes += p.length;
      sock.send(p, port, host, err => { if (err) { st.errors++; st.lastError = err.message; } });
    }
  }

  close() {
    try { this.sock?.close(); } catch {}
    this.sock = null;
  }
}
