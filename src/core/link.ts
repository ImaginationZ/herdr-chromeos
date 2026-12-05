// The byte pipe the in-app core speaks over, in both directions: to a client
// (an in-memory pair) and to each machine (an SSH exec channel running
// `hc connect`). It has the shape of Doriterm's ByteLink
// (packages/client/src/link.ts), so Doriterm's HcConnection and this
// project's SshByteLink fit it without the core depending on Doriterm.

export type Unsubscribe = () => void;

export interface ByteLink {
  send(bytes: Uint8Array): void;
  onData(listener: (bytes: Uint8Array) => void): Unsubscribe;
  /** Fires once, with an error when the link failed rather than ended. */
  onClose(listener: (error: Error | undefined) => void): Unsubscribe;
  close(): void;
  /** Ends the link at once, without waiting for the other side (SshByteLink has it). */
  abort?(): void;
}

class MemoryEnd implements ByteLink {
  readonly #data = new Set<(bytes: Uint8Array) => void>();
  readonly #close = new Set<(error: Error | undefined) => void>();
  #closed: { error: Error | undefined } | undefined;
  peer: MemoryEnd | undefined;

  send(bytes: Uint8Array): void {
    const peer = this.peer;
    if (this.#closed || !peer) throw new Error("memory link is closed");
    const copy = bytes.slice();
    queueMicrotask(() => {
      for (const l of peer.#data) l(copy);
    });
  }

  onData(listener: (bytes: Uint8Array) => void): Unsubscribe {
    this.#data.add(listener);
    return () => this.#data.delete(listener);
  }

  onClose(listener: (error: Error | undefined) => void): Unsubscribe {
    if (this.#closed) {
      const { error } = this.#closed;
      queueMicrotask(() => listener(error));
      return () => {};
    }
    this.#close.add(listener);
    return () => this.#close.delete(listener);
  }

  close(): void {
    this.end(undefined);
  }

  end(error: Error | undefined): void {
    if (this.#closed) return;
    this.#closed = { error };
    // After bytes already sent: they were queued first.
    queueMicrotask(() => {
      for (const l of this.#close) l(error);
      this.#close.clear();
    });
    this.peer?.end(error);
  }
}

/** Two linked ends: bytes sent on one arrive, in order and on a later microtask, at the other. */
export function memoryLinkPair(): [ByteLink, ByteLink] {
  const a = new MemoryEnd();
  const b = new MemoryEnd();
  a.peer = b;
  b.peer = a;
  return [a, b];
}
