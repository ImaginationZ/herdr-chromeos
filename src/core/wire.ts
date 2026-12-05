// Port of herdr-core crates/herdr-core/src/wire.rs at 0b968a2f4218 (hc 0.1.23).
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.
//
// Framed mode: `[channel u32 LE][kind u8][len u32 LE][payload]`. Channel 0
// carries JSON-RPC messages; attach and event streams get their own channels.

export const HEADER = 9;
export const MAX_PAYLOAD = 16 << 20;

/** Payload bytes: JSON-RPC on channel 0, terminal bytes on streams. */
export const DATA = 0;
/** u32 LE: the receiver consumed this many bytes; the sender may send more. */
export const CREDIT = 1;
/** The channel is over (JSON reason from the core, empty from a client). */
export const CLOSE = 2;
/** u16 LE cols, u16 LE rows: viewer → core, core → observer. */
export const RESIZE = 3;
/** Viewer → core: 1 = gained focus, 0 = lost it. */
export const FOCUS = 4;
/** Viewer → core: JSON display facts (colors, cell size). */
export const FACTS = 5;
/** Viewer → core: terminal-generated replies, not human activity. */
export const AUTOMATIC_INPUT = 6;
/** Core → viewer: u16 LE cols, u16 LE rows, flags (bit 0: this viewer leads). */
export const SIZE_CONTROL = 7;

/** Credit a stream starts with before the viewer acknowledges anything. */
export const WINDOW = 256 * 1024;
/** Output kept for a viewer that stopped reading; past it, it gets a repaint instead. */
export const MAX_PENDING = 4 << 20;
/** Replies kept for a client that stopped reading; past it, it is dropped. */
export const MAX_CONTROL = 64 << 20;
export const CHUNK = 16 * 1024;

const EMPTY = new Uint8Array(0);
const enc = new TextEncoder();

export function encode(channel: number, kind: number, payload: Uint8Array | string = EMPTY): Uint8Array {
  const body = typeof payload === "string" ? enc.encode(payload) : payload;
  const out = new Uint8Array(HEADER + body.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, channel >>> 0, true);
  view.setUint8(4, kind);
  view.setUint32(5, body.byteLength, true);
  out.set(body, HEADER);
  return out;
}

export function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

export function readU32(p: Uint8Array): number {
  return new DataView(p.buffer, p.byteOffset, 4).getUint32(0, true);
}

export function readU16(p: Uint8Array, at: number): number {
  return p[at]! | (p[at + 1]! << 8);
}

export interface Frame {
  channel: number;
  kind: number;
  payload: Uint8Array;
}

export class FrameError extends Error {
  override readonly name = "FrameError";
}

/** `decode_header` and `read_frame` for a byte stream that arrives in chunks. */
export class FrameReader {
  #buf: Uint8Array = EMPTY;

  push(chunk: Uint8Array): Frame[] {
    let buf = chunk;
    if (this.#buf.byteLength > 0) {
      buf = new Uint8Array(this.#buf.byteLength + chunk.byteLength);
      buf.set(this.#buf);
      buf.set(chunk, this.#buf.byteLength);
    }
    const frames: Frame[] = [];
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let at = 0;
    while (buf.byteLength - at >= HEADER) {
      const len = view.getUint32(at + 5, true);
      if (len > MAX_PAYLOAD) throw new FrameError(`frame of ${len} bytes exceeds ${MAX_PAYLOAD}`);
      if (at + HEADER + len > buf.byteLength) break;
      frames.push({
        channel: view.getUint32(at, true),
        kind: view.getUint8(at + 4),
        payload: buf.slice(at + HEADER, at + HEADER + len),
      });
      at += HEADER + len;
    }
    this.#buf = at === buf.byteLength ? EMPTY : buf.slice(at);
    return frames;
  }
}

/** A byte queue (Rust's VecDeque<u8>) kept as chunks. */
export class Bytes {
  #chunks: Uint8Array[] = [];
  #head = 0;
  #len = 0;

  get length(): number {
    return this.#len;
  }

  push(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.#chunks.push(bytes.slice());
    this.#len += bytes.byteLength;
  }

  clear(): void {
    this.#chunks = [];
    this.#head = 0;
    this.#len = 0;
  }

  /** Removes and returns the first n bytes. */
  take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const c = this.#chunks[0]!;
      const k = Math.min(n - at, c.byteLength - this.#head);
      out.set(c.subarray(this.#head, this.#head + k), at);
      at += k;
      this.#head += k;
      if (this.#head === c.byteLength) {
        this.#chunks.shift();
        this.#head = 0;
      }
    }
    this.#len -= n;
    return out;
  }

  /** The index of the first `byte`, or -1. */
  indexOf(byte: number): number {
    let base = 0;
    for (let i = 0; i < this.#chunks.length; i++) {
      const c = i === 0 ? this.#chunks[0]!.subarray(this.#head) : this.#chunks[i]!;
      const j = c.indexOf(byte);
      if (j >= 0) return base + j;
      base += c.byteLength;
    }
    return -1;
  }

  truncate(n: number): void {
    if (n >= this.#len) return;
    const kept = this.take(n);
    this.clear();
    this.push(kept);
  }
}

interface Marker {
  at: number;
  kind: number;
  size: Uint8Array;
}

interface Stream {
  pending: Bytes;
  markers: Marker[];
  paused: boolean;
  credit: number;
  /** The program ended: CLOSE (with this reason) once `pending` is out. */
  ending: Uint8Array | undefined;
  /** This channel is relayed to another core. */
  relayed: boolean;
}

/**
 * What one connection still has to send. Control frames always go first;
 * streams share what's left in turn, each limited by its own credit, so a
 * viewer that stops reading never holds up typing, replies or other viewers.
 */
export class Outbox {
  #control: Uint8Array[] = [];
  #controlBytes = 0;
  /** Past `MAX_CONTROL`: everything dropped, nothing more taken or sent. */
  overflowed = false;
  #streams = new Map<number, Stream>();
  #turn = 0;
  readonly maxControl: number;

  constructor(maxControl = MAX_CONTROL) {
    this.maxControl = maxControl;
  }

  control(frame: Uint8Array): void {
    if (this.overflowed) return;
    this.#controlBytes += frame.byteLength;
    if (this.#controlBytes > this.maxControl) {
      this.#control = [];
      this.#controlBytes = 0;
      this.#streams.clear();
      this.#turn = 0;
      this.overflowed = true;
      return;
    }
    this.#control.push(frame);
  }

  open(channel: number): void {
    this.#streams.set(channel, { pending: new Bytes(), markers: [], paused: false, credit: WINDOW, ending: undefined, relayed: false });
  }

  setRelayed(channel: number, relayed: boolean): void {
    const s = this.#streams.get(channel);
    if (s) s.relayed = relayed;
  }

  isRelayed(channel: number): boolean {
    return this.#streams.get(channel)?.relayed === true;
  }

  has(channel: number): boolean {
    return this.#streams.has(channel);
  }

  /** Attach output must wait until the reply installs the receiver's channel mapping. */
  openPaused(channel: number): void {
    this.open(channel);
    this.#streams.get(channel)!.paused = true;
  }

  resume(channel: number): void {
    const s = this.#streams.get(channel);
    if (s) s.paused = false;
  }

  canSend(channel: number): boolean {
    const s = this.#streams.get(channel);
    return s !== undefined && !s.paused && s.credit > 0;
  }

  /** Supersede pending output with a new grid and an authoritative repaint. */
  repaint(channel: number, kind: number, size: Uint8Array): void {
    const s = this.#streams.get(channel);
    if (!s) return;
    s.pending.clear();
    s.markers = [{ at: 0, kind, size: size.slice() }];
  }

  /** Keep the marker at its DATA boundary, including on relayed streams. */
  sizeMarker(channel: number, kind: number, size: Uint8Array): void {
    const s = this.#streams.get(channel);
    if (s) s.markers.push({ at: s.pending.length, kind, size: size.slice() });
  }

  /** Ends a stream now (the viewer detached): whatever is queued is dropped. */
  close(channel: number, reason: Uint8Array | string = EMPTY): void {
    this.#streams.delete(channel);
    this.control(encode(channel, CLOSE, reason));
  }

  /** Ends a stream once its queued output is delivered. */
  finish(channel: number, reason: Uint8Array | string = EMPTY): void {
    const s = this.#streams.get(channel);
    if (s) {
      s.relayed = false;
      s.ending = typeof reason === "string" ? enc.encode(reason) : reason.slice();
    } else {
      this.control(encode(channel, CLOSE, reason));
    }
  }

  /** Queues stream output. False (and the backlog dropped) when the viewer is too far behind. */
  data(channel: number, bytes: Uint8Array): boolean {
    const s = this.#streams.get(channel);
    if (!s) return true;
    if (s.pending.length + bytes.byteLength > MAX_PENDING) {
      s.pending.clear();
      const latest = s.markers.pop();
      s.markers = latest ? [{ ...latest, at: 0 }] : [];
      return false;
    }
    s.pending.push(bytes);
    return true;
  }

  /** `data` for a stream of whole lines (events): too far behind, it keeps the rest of a partly sent line. */
  dataLines(channel: number, bytes: Uint8Array): boolean {
    const s = this.#streams.get(channel);
    if (!s) return true;
    if (s.pending.length + bytes.byteLength > MAX_PENDING) {
      const nl = s.pending.indexOf(10);
      s.pending.truncate(nl < 0 ? s.pending.length : nl + 1);
      return false;
    }
    s.pending.push(bytes);
    return true;
  }

  queued(channel: number): number {
    return this.#streams.get(channel)?.pending.length ?? 0;
  }

  credit(channel: number, bytes: number): void {
    const s = this.#streams.get(channel);
    if (s) s.credit = Math.min(s.credit + bytes, Number.MAX_SAFE_INTEGER);
  }

  nextFrame(): Uint8Array | undefined {
    const frame = this.#control.shift();
    if (frame) {
      this.#controlBytes -= frame.byteLength;
      return frame;
    }
    const channels = [...this.#streams.keys()].sort((a, b) => a - b);
    for (const ch of channels) {
      const s = this.#streams.get(ch)!;
      if (!s.paused && s.ending !== undefined && s.pending.length === 0 && (s.markers.length === 0 || s.markers[0]!.kind !== SIZE_CONTROL)) {
        this.#streams.delete(ch);
        return encode(ch, CLOSE, s.ending);
      }
    }
    const ready = channels.filter((ch) => {
      const s = this.#streams.get(ch)!;
      const m = s.markers[0];
      return !s.paused && ((s.credit > 0 && s.pending.length > 0) || (m !== undefined && m.at === 0 && m.kind === SIZE_CONTROL));
    });
    const channel = ready.find((ch) => ch > this.#turn) ?? ready[0];
    if (channel === undefined) return undefined;
    this.#turn = channel;
    const s = this.#streams.get(channel)!;
    if (s.markers.length > 0 && s.markers[0]!.at === 0) {
      const m = s.markers.shift()!;
      return encode(channel, m.kind, m.size);
    }
    const boundary = s.markers.length > 0 ? s.markers[0]!.at : Infinity;
    const n = Math.min(s.pending.length, s.credit, CHUNK, boundary);
    for (const m of s.markers) m.at -= n;
    s.credit -= n;
    return encode(channel, DATA, s.pending.take(n));
  }
}

let nextConnId = 1;

/** A framed connection as the rest of the core sees it: queue frames, wake the writer. */
export class Conn {
  readonly id = nextConnId++;
  readonly outbox: Outbox;
  #nextChannel = 0;
  /** Its reader ended: calls still running for it must not leave state behind. */
  gone = false;
  /** Ends the tasks that serve it (heartbeats) once it is gone. */
  readonly stop = { aborted: false, onAbort: new Set<() => void>() };
  /** Woken after frames are queued; the connection's writer drains the outbox. */
  onWake: () => void = () => {};
  /** It fell too far behind (`MAX_CONTROL`): the connection must end. */
  onOverflow: () => void = () => {};

  constructor(maxControl?: number) {
    this.outbox = new Outbox(maxControl);
  }

  newChannel(): number {
    return ++this.#nextChannel;
  }

  /** Queue frames, then wake the writer. */
  with(f: (out: Outbox) => void): void {
    f(this.outbox);
    if (this.outbox.overflowed) this.onOverflow();
    this.onWake();
  }
}
