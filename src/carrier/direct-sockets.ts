// A TcpCarrier over Chrome's Direct Sockets (TCPSocket), which only an
// Isolated Web App gets; a UdpCarrier over its UDPSocket in connected
// mode, for WireGuard; and a loopback listener (TCPServerSocket) whose
// connections are carriers too, for the app's Xray (app/xray.ts).

import type { TcpCarrier, UdpCarrier } from "./carrier.ts";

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
}

interface UDPSocketOpenInfo {
  readable: ReadableStream<UDPMessage>;
  writable: WritableStream<UDPMessage>;
  remoteAddress: string;
  remotePort: number;
}

interface UDPSocketLike {
  opened: Promise<UDPSocketOpenInfo>;
  close(): Promise<void>;
}

declare const UDPSocket: (new (options: { remoteAddress: string; remotePort: number }) => UDPSocketLike) | undefined;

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
        const d = value.data;
        const bytes = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        for (const listener of data) listener(bytes);
      }
      finish();
    } catch (error) {
      finish(error instanceof Error ? error.message : String(error));
    }
  })();
  return {
    remoteAddress,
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
};
