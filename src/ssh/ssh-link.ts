// A Doriterm ByteLink over one SSH exec channel running `hc connect`: the
// shape of Doriterm's own ProcessLink (packages/client/src/process-link.ts),
// with SSH in place of a child's stdio. Doriterm's packages/client runs on it
// unchanged.

import { LinkClosedError, type ByteLink } from "../../upstream/doriterm/packages/client/src/link.ts";
import type { Unsubscribe } from "../../upstream/doriterm/packages/client/src/listeners.ts";
import type { SshMachine } from "./ssh.ts";

export const HC_CONNECT = "hc connect";

type Channel = Awaited<ReturnType<SshMachine["exec"]>>;

export class SshByteLink implements ByteLink {
  readonly #channel: Channel;
  readonly #data = new Set<(bytes: Uint8Array) => void>();
  readonly #close = new Set<(error: Error | undefined) => void>();
  /** Bytes that came before anyone listened (the hello answer can race the listener). */
  #early: Uint8Array[] = [];
  #inputOpen = true;
  #closed: { error: Error | undefined } | undefined;

  private constructor(channel: Channel) {
    this.#channel = channel;
  }

  /** Opens a channel on machine and runs `hc connect` there. */
  static async open(machine: SshMachine, command = HC_CONNECT): Promise<SshByteLink> {
    let link: SshByteLink | undefined;
    const pending: Array<() => void> = [];
    const channel = await machine.exec(
      command,
      (bytes) => (link ? link.#emit(bytes) : pending.push(() => link!.#emit(bytes))),
      (error, status) => {
        const finish = () => link!.#finish(error, status);
        if (link) finish();
        else pending.push(finish);
      },
    );
    link = new SshByteLink(channel);
    for (const run of pending) run();
    return link;
  }

  send(bytes: Uint8Array): void {
    if (!this.#inputOpen) throw new LinkClosedError("the SSH channel's input is closed");
    if (!this.#channel.write(bytes)) {
      // The channel refused (closed, or too many writes queued behind a stalled peer): end it rather than lose bytes.
      this.#inputOpen = false;
      this.#channel.close();
      throw new LinkClosedError("the SSH channel did not take the write");
    }
  }

  onData(listener: (bytes: Uint8Array) => void): Unsubscribe {
    this.#data.add(listener);
    if (this.#early.length) {
      const early = this.#early;
      this.#early = [];
      queueMicrotask(() => {
        for (const bytes of early) listener(bytes);
      });
    }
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

  /** Ends stdin; `hc connect` then half-closes and exits once the core hangs up. */
  close(): void {
    if (!this.#inputOpen) return;
    this.#inputOpen = false;
    this.#channel.closeWrite();
  }

  /** Ends the channel at once, without waiting for hc. */
  abort(): void {
    this.#inputOpen = false;
    this.#channel.close();
  }

  #emit(bytes: Uint8Array): void {
    if (this.#data.size === 0) {
      this.#early.push(bytes);
      return;
    }
    for (const listener of this.#data) listener(bytes);
  }

  #finish(error: string | null, status: number): void {
    if (this.#closed) return;
    this.#inputOpen = false;
    const failure = error !== null ? new LinkClosedError(error) : status !== 0 ? new LinkClosedError(`hc connect exited with status ${status}`) : undefined;
    this.#closed = { error: failure };
    for (const listener of this.#close) listener(failure);
    this.#close.clear();
  }
}
