// How the page reaches a target machine's sshd: a byte stream it owns. SSH
// runs in the page above it (src/ssh), so a carrier sees only SSH's
// ciphertext. Carriers are interchangeable (the owner, 2026-11-30): an
// Isolated Web App dials directly; an ordinary web page goes through a relay.

/** A TCP-like byte stream to one sshd. */
export interface TcpCarrier {
  write(bytes: Uint8Array): void;
  close(): void;
  onData(listener: (bytes: Uint8Array) => void): void;
  /** Once, when the stream ended; a reason when it failed. */
  onEnd(listener: (reason?: string) => void): void;
}

/**
 * A UDP socket connected to one endpoint (a WireGuard peer's), one message
 * per datagram each way (app/wireguard.ts).
 */
export interface UdpCarrier {
  /** The address the socket reached, when the carrier knows it. */
  readonly remoteAddress?: string;
  send(datagram: Uint8Array): void;
  close(): void;
  onMessage(listener: (datagram: Uint8Array) => void): void;
  /** Once, when the socket closed; a reason when it failed. */
  onEnd(listener: (reason?: string) => void): void;
}

/**
 * A UDP socket bound to a local port, to and from any endpoint, one message
 * per datagram (the tailnet's direct paths: app/tailnet.ts, go/tailnet/udp.go).
 */
export interface UdpBinding {
  readonly localPort: number;
  send(datagram: Uint8Array, host: string, port: number): void;
  close(): void;
  onMessage(listener: (datagram: Uint8Array, host: string, port: number) => void): void;
  /** Once, when the socket closed; a reason when it failed. */
  onEnd(listener: (reason?: string) => void): void;
}

/** One way to open carriers, and whether it works in this page. */
export interface CarrierKind {
  readonly id: "direct-sockets" | "websocket-relay";
  /** For the setup screen. */
  readonly label: string;
  available(): boolean;
  open(host: string, port: number, options: CarrierOptions): Promise<TcpCarrier>;
  /** A UDP socket to host:port (the WireGuard network component's). */
  openUdp?(host: string, port: number, options: CarrierOptions): Promise<UdpCarrier>;
  /** A UDP socket on a local port (0: any) of IPv4 or IPv6, to any endpoint (the tailnet's). */
  bindUdp?(family: 4 | 6, port: number, options: CarrierOptions): Promise<UdpBinding>;
  /** The device's own addresses on its network, as its sockets' sources: no loopback. */
  localAddresses?(options: CarrierOptions): Promise<string[]>;
}

export interface CarrierOptions {
  /** websocket-relay: the relay's URL (wss:, or ws: on this page's own origin). */
  relayUrl?: string;
  /** websocket-relay: a token the relay asks for, sent as a WebSocket subprotocol. */
  relayToken?: string;
}

/** The first kind in `kinds` that works here, or undefined. */
export function firstAvailable(kinds: readonly CarrierKind[]): CarrierKind | undefined {
  return kinds.find((k) => k.available());
}
