// A TcpCarrier over Chrome's Direct Sockets (TCPSocket), which only an
// Isolated Web App gets; and a loopback listener (TCPServerSocket) whose
// connections are carriers too, for the app's Xray (app/xray.ts).

import type { TcpCarrier } from "./carrier.ts";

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
};
