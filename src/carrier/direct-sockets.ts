// A TcpCarrier over Chrome's Direct Sockets (TCPSocket), which only an
// Isolated Web App gets; a UdpCarrier over its UDPSocket in connected
// mode, for WireGuard; a UdpBinding over UDPSocket in bound mode, for the
// tailnet's direct paths; and a loopback listener (TCPServerSocket) whose
// connections are carriers too, for the app's Xray (app/xray.ts).

import type { TcpCarrier, UdpBinding, UdpCarrier } from "./carrier.ts";

interface TCPSocketOpenInfo {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  remoteAddress: string;
  remotePort: number;
}

interface TCPSocketLike {
  opened: Promise<TCPSocketOpenInfo>;
  closed: Promise<void>;
  close(): Promise<void>;
}

interface TCPServerSocketLike {
  opened: Promise<{ readable: ReadableStream<TCPSocketLike>; localAddress: string; localPort: number }>;
  closed: Promise<void>;
  close(): Promise<void>;
}

declare const TCPSocket: (new (host: string, port: number, options?: { noDelay?: boolean; keepAliveDelay?: number }) => TCPSocketLike) | undefined;
declare const TCPServerSocket: (new (address: string, options?: { localPort?: number; backlog?: number }) => TCPServerSocketLike) | undefined;

export function directSocketsAvailable(): boolean {
  return typeof TCPSocket === "function";
}

/** Opens host:port; rejects when the connection fails (refused, unreachable, not permitted). */
export async function openDirectSocket(host: string, port: number): Promise<TcpCarrier> {
  if (typeof TCPSocket !== "function") throw new Error("Direct Sockets are not available: the app must run as an installed Isolated Web App");
  const socket = new TCPSocket(host, port, { noDelay: true, keepAliveDelay: 30_000 });
  return carrierOf(socket, await socket.opened);
}

/** An open socket as a carrier. */
function carrierOf(socket: TCPSocketLike, { readable, writable }: Pick<TCPSocketOpenInfo, "readable" | "writable">): TcpCarrier {
  const writer = writable.getWriter();
  const reader = readable.getReader();
  const data: Array<(bytes: Uint8Array) => void> = [];
  const end: Array<(reason?: string) => void> = [];
  let ended = false;
  const finish = (reason?: string) => {
    if (ended) return;
    ended = true;
    for (const listener of end) listener(reason);
  };
  // Writes stay in order: each waits on the one before it.
  let tail: Promise<void> = Promise.resolve();
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) for (const listener of data) listener(value);
      }
      finish();
    } catch (error) {
      finish(error instanceof Error ? error.message : String(error));
    }
  })();
  return {
    write(bytes) {
      const copy = bytes.slice();
      tail = tail.then(() => writer.write(copy)).catch((error) => {
        finish(error instanceof Error ? error.message : String(error));
        void socket.close().catch(() => {});
      });
    },
    close() {
      void tail.finally(() => socket.close().catch(() => {}));
    },
    onData(listener) {
      data.push(listener);
    },
    onEnd(listener) {
      end.push(listener);
    },
  };
}

interface UDPMessage {
  data: ArrayBuffer | ArrayBufferView;
  /** Bound mode: where a datagram came from, or goes. */
  remoteAddress?: string;
  remotePort?: number;
}

interface UDPSocketOpenInfo {
  readable: ReadableStream<UDPMessage>;
  writable: WritableStream<UDPMessage>;
  remoteAddress?: string;
  remotePort?: number;
  localAddress: string;
  localPort: number;
}

interface UDPSocketLike {
  opened: Promise<UDPSocketOpenInfo>;
  close(): Promise<void>;
}

/** Connected mode (remoteAddress) or bound mode (localAddress). */
type UDPSocketOptions = { remoteAddress: string; remotePort: number } | { localAddress: string; localPort?: number; ipv6Only?: boolean };

declare const UDPSocket: (new (options: UDPSocketOptions) => UDPSocketLike) | undefined;

const bytesOf = (d: ArrayBuffer | ArrayBufferView) => (d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength));

/** Opens a UDP socket connected to host:port (Chrome resolves a name); one message per datagram. */
export async function openDirectUdp(host: string, port: number): Promise<UdpCarrier> {
  if (typeof UDPSocket !== "function") throw new Error("Direct Sockets are not available: the app must run as an installed Isolated Web App");
  const socket = new UDPSocket({ remoteAddress: host, remotePort: port });
  const { readable, writable, remoteAddress } = await socket.opened;
  const writer = writable.getWriter();
  const reader = readable.getReader();
  const data: Array<(datagram: Uint8Array) => void> = [];
  const end: Array<(reason?: string) => void> = [];
  let ended = false;
  const finish = (reason?: string) => {
    if (ended) return;
    ended = true;
    for (const listener of end) listener(reason);
  };
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        const bytes = bytesOf(value.data);
        for (const listener of data) listener(bytes);
      }
      finish();
    } catch (error) {
      finish(error instanceof Error ? error.message : String(error));
    }
  })();
  return {
    ...(remoteAddress ? { remoteAddress } : {}),
    send(datagram) {
      // A datagram that cannot go is lost, as UDP's are; the socket stays.
      void writer.write({ data: datagram.slice() }).catch(() => {});
    },
    close() {
      void socket.close().catch(() => {});
      finish();
    },
    onMessage(listener) {
      data.push(listener);
    },
    onEnd(listener) {
      end.push(listener);
    },
  };
}

/**
 * Binds a UDP socket on all of the device's addresses of one family, at
 * port (0: any), sending to and receiving from any endpoint.
 */
export async function bindDirectUdp(family: 4 | 6, port: number): Promise<UdpBinding> {
  if (typeof UDPSocket !== "function") throw new Error("Direct Sockets are not available: the app must run as an installed Isolated Web App");
  const socket = new UDPSocket(family === 4 ? { localAddress: "0.0.0.0", ...(port ? { localPort: port } : {}) } : { localAddress: "::", ipv6Only: true, ...(port ? { localPort: port } : {}) });
  const { readable, writable, localPort } = await socket.opened;
  const writer = writable.getWriter();
  const reader = readable.getReader();
  const data: Array<(datagram: Uint8Array, host: string, port: number) => void> = [];
  const end: Array<(reason?: string) => void> = [];
  let ended = false;
  const finish = (reason?: string) => {
    if (ended) return;
    ended = true;
    for (const listener of end) listener(reason);
  };
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value?.remoteAddress || value.remotePort === undefined) continue;
        const bytes = bytesOf(value.data);
        for (const listener of data) listener(bytes, value.remoteAddress, value.remotePort);
      }
      finish();
    } catch (error) {
      finish(error instanceof Error ? error.message : String(error));
    }
  })();
  return {
    localPort,
    send(datagram, host, port) {
      // A datagram that cannot go is lost, as UDP's are; the socket stays.
      void writer.write({ data: datagram.slice(), remoteAddress: host, remotePort: port }).catch(() => {});
    },
    close() {
      void socket.close().catch(() => {});
      finish();
    },
    onMessage(listener) {
      data.push(listener);
    },
    onEnd(listener) {
      end.push(listener);
    },
  };
}

/**
 * The device's own address on its network, one per family, as the source
 * its sockets use: a UDP socket connected to a documentation address
 * (RFC 5737, RFC 3849) sends nothing, but takes the route there, so its
 * local address is the one the route goes from. None where there is no route.
 */
export async function directLocalAddresses(): Promise<string[]> {
  if (typeof UDPSocket !== "function") return [];
  const out: string[] = [];
  for (const remoteAddress of ["192.0.2.1", "2001:db8::1"]) {
    try {
      const socket = new UDPSocket({ remoteAddress, remotePort: 9 });
      const { localAddress } = await socket.opened;
      void socket.close().catch(() => {});
      if (localAddress && localAddress !== "0.0.0.0" && localAddress !== "::") out.push(localAddress);
    } catch {
      // no route of that family
    }
  }
  return out;
}

/**
 * Listens on 127.0.0.1:port (TCPServerSocket, in an Isolated Web App only)
 * and hands each connection it accepts to `accept` as a carrier; rejects
 * when it cannot listen (no Direct Sockets, the port taken).
 */
export async function listenLoopback(port: number, accept: (carrier: TcpCarrier) => void): Promise<{ close(): void }> {
  if (typeof TCPServerSocket !== "function") throw new Error("no TCPServerSocket here: the app must run as an installed Isolated Web App");
  const server = new TCPServerSocket("127.0.0.1", { localPort: port });
  const { readable } = await server.opened;
  const reader = readable.getReader();
  let closed = false;
  void (async () => {
    try {
      for (;;) {
        const { value: socket, done } = await reader.read();
        if (done || !socket) break;
        void socket.opened.then(
          (info) => (closed ? void socket.close().catch(() => {}) : accept(carrierOf(socket, info))),
          () => {},
        );
      }
    } catch {
      // closed
    }
  })();
  return {
    close() {
      closed = true;
      // The server closes only once its readable is no longer locked: the reader lets go first.
      void reader
        .cancel()
        .catch(() => {})
        .then(() => server.close())
        .catch(() => {});
    },
  };
}

export const directSockets: import("./carrier.ts").CarrierKind = {
  id: "direct-sockets",
  label: "Direct",
  available: directSocketsAvailable,
  open: (host, port) => openDirectSocket(host, port),
  openUdp: (host, port) => openDirectUdp(host, port),
  bindUdp: (family, port) => bindDirectUdp(family, port),
  localAddresses: () => directLocalAddresses(),
};
