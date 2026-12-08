// A carrier through a WebSocket relay: one WebSocket per TCP connection,
// binary messages both ways, the target as `?to=host:port`. The relay is a
// byte pipe (it never holds a key and sees only SSH ciphertext); it must
// limit the targets it reaches and ask for a token, or it is an open TCP
// forwarder. For an ordinary web page, which has no Direct Sockets; the
// tests use one too (tests/e2e/iwa.ts). With `&udp=1`, the WebSocket
// carries UDP datagrams to the target instead, a binary message each: the
// test build's stand-in for Direct Sockets' UDPSocket (tests/e2e/wireguard.ts).
// With `&udp=bind`, it is a bound socket on the relay's loopback, to and
// from any loopback endpoint: each message is the peer's IPv4 address
// (4 bytes) and port (2, big-endian), then the datagram; the relay's first
// message is 0.0.0.0 and the port it bound, with no datagram
// (tests/e2e/tailnet.ts, the tailnet's direct paths).

import type { CarrierKind, CarrierOptions, TcpCarrier, UdpBinding, UdpCarrier } from "./carrier.ts";

const TOKEN_PREFIX = "herdr-relay.token.";

export function openRelay(host: string, port: number, { relayUrl, relayToken }: CarrierOptions): Promise<TcpCarrier> {
  if (!relayUrl) return Promise.reject(new Error("no relay is configured"));
  const url = new URL(relayUrl, location.href);
  const sameOrigin = url.host === location.host && (url.protocol === "ws:" || url.protocol === "wss:");
  if (url.protocol !== "wss:" && !sameOrigin) return Promise.reject(new Error(`the relay must be wss: (got ${url.protocol})`));
  url.searchParams.set("to", host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, relayToken ? ["herdr-relay.v1", TOKEN_PREFIX + relayToken] : ["herdr-relay.v1"]);
    ws.binaryType = "arraybuffer";
    const data: Array<(b: Uint8Array) => void> = [];
    const end: Array<(r?: string) => void> = [];
    let ended = false;
    const finish = (reason?: string) => {
      if (ended) return;
      ended = true;
      for (const l of end) l(reason);
    };
    ws.onmessage = (m) => {
      if (!(m.data instanceof ArrayBuffer)) return finish("the relay sent text");
      const bytes = new Uint8Array(m.data);
      for (const l of data) l(bytes);
    };
    // A refused handshake fires error and close with the socket already CLOSED: the opening fails, as a refused TCP connect does.
    let opened = false;
    const refused = () => reject(new Error("the relay refused the connection"));
    ws.onclose = (e) => {
      if (!opened) return refused();
      if (ws.readyState === WebSocket.CLOSED && !ended && e.code !== 1000) finish(`the relay closed (${e.code}${e.reason ? `: ${e.reason}` : ""})`);
      else finish();
    };
    ws.onerror = () => (opened ? finish("relay error") : refused());
    ws.onopen = () => {
      opened = true;
      resolve({
        write: (b) => ws.send(b),
        close: () => ws.close(1000),
        onData: (l) => void data.push(l),
        onEnd: (l) => void end.push(l),
      });
    };
  });
}

/** A UDP socket through the relay: one WebSocket, a binary message per datagram. */
export async function openUdpRelay(host: string, port: number, options: CarrierOptions): Promise<UdpCarrier> {
  if (!options.relayUrl) throw new Error("no relay is configured");
  const url = new URL(options.relayUrl, location.href);
  url.searchParams.set("udp", "1");
  const ws = await openRelay(host, port, { ...options, relayUrl: url.href });
  const literal = host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host);
  return {
    ...(literal ? { remoteAddress: host } : {}),
    send: (d) => ws.write(d),
    close: () => ws.close(),
    onMessage: (l) => ws.onData(l),
    onEnd: (l) => ws.onEnd(l),
  };
}

/** A bound UDP socket on the relay's loopback, IPv4 only. */
export async function bindUdpRelay(family: 4 | 6, port: number, options: CarrierOptions): Promise<UdpBinding> {
  if (family !== 4) throw new Error("the relay binds IPv4 only");
  if (!options.relayUrl) throw new Error("no relay is configured");
  const url = new URL(options.relayUrl, location.href);
  url.searchParams.set("udp", "bind");
  const ws = await openRelay("127.0.0.1", port, { ...options, relayUrl: url.href });
  const data: Array<(d: Uint8Array, host: string, port: number) => void> = [];
  const localPort = await new Promise<number>((resolve, reject) => {
    let bound = false;
    ws.onEnd((reason) => bound || reject(new Error(reason ?? "the relay did not bind")));
    ws.onData((m) => {
      if (m.byteLength < 6) return;
      const p = (m[4]! << 8) | m[5]!;
      if (!bound) {
        bound = true;
        return resolve(p);
      }
      const host = `${m[0]}.${m[1]}.${m[2]}.${m[3]}`;
      const d = m.subarray(6);
      for (const l of data) l(d, host, p);
    });
  });
  return {
    localPort,
    send(datagram, host, p) {
      const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
      if (!ip) return; // not IPv4: lost
      const m = new Uint8Array(6 + datagram.byteLength);
      m.set([Number(ip[1]), Number(ip[2]), Number(ip[3]), Number(ip[4]), p >> 8, p & 0xff]);
      m.set(datagram, 6);
      ws.write(m);
    },
    close: () => ws.close(),
    onMessage: (l) => void data.push(l),
    onEnd: (l) => ws.onEnd(l),
  };
}

export const websocketRelay: CarrierKind = {
  id: "websocket-relay",
  label: "Relay",
  available: () => typeof WebSocket === "function",
  open: openRelay,
  openUdp: openUdpRelay,
  bindUdp: bindUdpRelay,
  // The relay's sockets are on its loopback, which netcheck counts as no IPv4 at all: a documentation
  // address (RFC 5737) stands in for the device's own, so it asks STUN where it is seen from.
  localAddresses: async () => ["192.0.2.1"],
};
