// The in-app Linux's sockets (docs/in-app-linux.md, *Network*), in its
// worker: the SDK's browser socket bridge (WispNetworkBridge, an
// undocumented class the app pins with the SDK) gets its methods replaced,
// so each TCP connection a program opens goes to the page's carrier opener,
// the same function the app's SSH uses (the tailnet device, WireGuard's
// routes, nc proxies, then Direct Sockets or the test relay). The spike
// found this works (docs/spike-in-app-linux.md, *Network*).
//
// - Names resolve where the carrier opens them (MagicDNS in the tailnet, the
//   relay's own resolver): a program gets a stand-in from 198.18.0.0/15,
//   which no tailnet (100.64.0.0/10) or LAN uses, mapped back to the name
//   when it connects.
// - 192.0.2.1:1 is the helpers' address (step 4 of the plan); until then a
//   connection there is refused.

/** A connection the page opened for the worker. */
export interface BridgeCarrier {
  write(bytes: Uint8Array): void;
  close(): void;
  onData(listener: (bytes: Uint8Array) => void): void;
  onEnd(listener: (reason?: string) => void): void;
}

export type OpenCarrier = (host: string, port: number) => Promise<BridgeCarrier>;

/** The helpers' address, answered in the page and never sent out. */
export const HELPER_ADDRESS = "192.0.2.1:1";

interface Sock {
  chunks: Uint8Array[];
  offset: number;
  buffered: number;
  ended: boolean;
  write: ((b: Uint8Array) => void) | null;
  close: (() => void) | null;
}

interface State {
  socks: Map<number, Sock>;
  names: Map<string, string>;
  byName: Map<string, string>;
  nextName: number;
  nextId: number;
  wake: (id: number, event: string) => boolean;
}

function parsePeer(text: string): { host: string; port: number } {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(text);
  if (!m) throw new Error(`bad peer ${text}`);
  return { host: m[1]!, port: Number(m[2]) };
}
const isIp = (h: string) => /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":");

/** Replaces the bridge's methods; `open` opens a carrier in the page. */
export function installBridge(bridgeClass: { prototype: object }, open: OpenCarrier): void {
  const states = new WeakMap<object, State>();
  const state = (bridge: object): State => {
    let s = states.get(bridge);
    if (!s) states.set(bridge, (s = { socks: new Map(), names: new Map(), byName: new Map(), nextName: 1, nextId: 1, wake: () => true }));
    return s;
  };
  // The SDK's wake callback says false when it cannot take the event yet: it is tried again.
  const emit = (s: State, id: number, event: string): void => {
    if (!s.wake(id, event)) setTimeout(() => emit(s, id, event), 0);
  };
  const P = bridgeClass.prototype as Record<string, unknown>;
  P.setWakeCallback = function (this: object, cb: State["wake"]) {
    state(this).wake = cb;
  };
  P.resolve = async function (this: object, host: string) {
    const h = host.replace(/^\[|\]$/g, "");
    if (isIp(h)) return [h];
    const s = state(this);
    const n = h.toLowerCase();
    let a = s.byName.get(n);
    if (!a) {
      const i = s.nextName++;
      if (i >= 1 << 17) throw new Error("too many names");
      a = `198.${18 + (i >> 16)}.${(i >> 8) & 255}.${i & 255}`;
      s.byName.set(n, a);
      s.names.set(a, n);
    }
    return [a];
  };
  P.connectTcp = async function (this: object, _local: string, peerText: string) {
    const s = state(this);
    const { host, port } = parsePeer(peerText);
    if (`${host}:${port}` === HELPER_ADDRESS) throw new Error("connection refused");
    const id = s.nextId++;
    const sock: Sock = { chunks: [], offset: 0, buffered: 0, ended: false, write: null, close: null };
    const c = await open(s.names.get(host) ?? host, port);
    c.onData((bytes) => {
      if (sock.ended) return;
      sock.chunks.push(bytes);
      sock.buffered += bytes.byteLength;
      emit(s, id, "readable");
    });
    c.onEnd(() => {
      if (sock.ended) return;
      sock.ended = true;
      emit(s, id, "close");
    });
    sock.write = (b) => c.write(b);
    sock.close = () => c.close();
    s.socks.set(id, sock);
    queueMicrotask(() => emit(s, id, "writable"));
    return { id, local: "0.0.0.0:0", peer: peerText };
  };
  P.socketRead = function (this: object, id: number, maximum: number) {
    const sock = state(this).socks.get(id);
    if (!sock) return null;
    if (sock.buffered === 0) return sock.ended ? null : undefined;
    const out = new Uint8Array(Math.min(maximum, sock.buffered));
    let n = 0;
    while (n < out.byteLength) {
      const c = sock.chunks[0]!;
      const k = Math.min(out.byteLength - n, c.byteLength - sock.offset);
      out.set(c.subarray(sock.offset, sock.offset + k), n);
      n += k;
      sock.offset += k;
      sock.buffered -= k;
      if (sock.offset === c.byteLength) {
        sock.chunks.shift();
        sock.offset = 0;
      }
    }
    return out;
  };
  P.socketWrite = function (this: object, id: number, bytes: Uint8Array) {
    const sock = state(this).socks.get(id);
    if (!sock || sock.ended) throw new Error("socket closed");
    sock.write!(Uint8Array.from(bytes));
    return bytes.byteLength;
  };
  P.socketFlush = function (this: object, id: number) {
    const sock = state(this).socks.get(id);
    return !!sock && !sock.ended;
  };
  P.socketClose = function (this: object, id: number) {
    const s = state(this);
    const sock = s.socks.get(id);
    if (!sock) return;
    sock.ended = true;
    sock.close?.();
    s.socks.delete(id);
  };
  P.socketReadable = function (this: object, id: number) {
    const sock = state(this).socks.get(id);
    if (!sock) return 0;
    return sock.buffered || (sock.ended ? 0 : -1);
  };
  P.socketWritable = function (this: object, id: number) {
    const sock = state(this).socks.get(id);
    return sock && !sock.ended ? 64 * 1024 : 0;
  };
  P.socketSetNoDelay = function () {};
  P.socketSetKeepAlive = function () {};
  P.socketRefresh = function (this: object, id: number) {
    const s = state(this);
    queueMicrotask(() => {
      const sock = s.socks.get(id);
      if (!sock) return;
      if (sock.buffered > 0) emit(s, id, "readable");
      if (sock.ended) emit(s, id, "close");
      else emit(s, id, "writable");
    });
  };
  P.close = function (this: object) {
    const s = state(this);
    for (const sock of s.socks.values()) sock.close?.();
    s.socks.clear();
    s.wake = () => true;
  };
}
