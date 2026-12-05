// The window's connection to the in-app core, kept up as herdr-app keeps its
// connection to a laptop's core (window.rs:880-912: "Cores restart … keep
// the panes, reconnect, reattach the same terminals"). One HcConnection
// (Doriterm's client) at a time over AppCore.openHcLink; when it closes (the
// window hidden for long, or a link that did not survive sleep), a new one
// opens, and `reconnected` tells the window to read the documents again and
// reattach its terminals. While the app has let go of its connections,
// openHcLink waits until the window is shown again.

import { HcConnection } from "../upstream/doriterm/packages/client/src/connection.ts";
import type { EventFeed } from "../upstream/doriterm/packages/client/src/event-feed.ts";
import type { TerminalStream } from "../upstream/doriterm/packages/client/src/terminal-stream.ts";
import { CALL_TIMEOUT_MS, CoreError, coreOver, type Core } from "../src/herdr/core.ts";
import type { Attacher } from "../src/workspace/terminal.ts";
import type { ByteLink } from "../src/core/link.ts";

/** How long a failed connection waits before the next try (window.rs `reconnect_wait`, without WSL). */
const RETRY_MS = [250, 500, 1000, 2000];

export class CoreLink implements Attacher {
  #current: HcConnection | null = null;
  #last: HcConnection | null = null;
  #up: { promise: Promise<HcConnection>; resolve: (c: HcConnection) => void };
  #stopped = false;
  /** Called after a connection that replaced a lost one is up. */
  onReconnected: () => void = () => {};
  /** Connections opened so far (tests). */
  opened = 0;
  #next: (() => void)[] = [];

  constructor(readonly open: () => Promise<ByteLink>) {
    this.#up = Promise.withResolvers<HcConnection>();
  }

  /** Opens the first connection and keeps one open from then on; resolves once the first is up. */
  start(): Promise<HcConnection> {
    void this.#run();
    return this.#up.promise;
  }

  stop(): void {
    this.#stopped = true;
    this.#current?.close();
  }

  /** Resolves once a connection that replaces a lost one is up. */
  reconnected(): Promise<void> {
    return new Promise((r) => this.#next.push(r));
  }

  get connected(): boolean {
    return this.#current !== null && !this.#current.closed;
  }

  get features(): ReadonlySet<string> {
    return (this.#current ?? this.#last)?.features ?? new Set();
  }

  async #run(): Promise<void> {
    let failures = 0;
    while (!this.#stopped) {
      let conn: HcConnection;
      try {
        conn = await HcConnection.open((await this.open()) as never);
      } catch (e) {
        console.warn(`herdr-chromeos: no connection to the in-app core: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]));
        continue;
      }
      failures = 0;
      const again = this.#last !== null;
      this.#current = this.#last = conn;
      this.opened++;
      const closed = new Promise<void>((r) => conn.onClose(() => r()));
      if (again) {
        console.info("herdr-chromeos: connected to the in-app core again");
        this.onReconnected();
        for (const r of this.#next.splice(0)) r();
      } else this.#up.resolve(conn);
      await closed;
      if (this.#current === conn) this.#current = null;
    }
  }

  #now(what: string): HcConnection {
    const c = this.#current;
    if (!c || c.closed) throw new CoreError(`${what}: lost the core`, null);
    return c;
  }

  attach(params: unknown, options?: { autoCredit?: boolean }): Promise<TerminalStream> {
    try {
      return this.#now("terminal.attach").attach(params as never, options);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** The herdr module's Core (src/herdr/core.ts) over whichever connection is up: a call while none is fails at once, as hc.rs's do. */
  core(): Core {
    const last = () => this.#last;
    return {
      get hello() {
        return last()!.hello as unknown as Core["hello"];
      },
      call: (method, params = {}, timeoutMs = CALL_TIMEOUT_MS) => {
        let c: HcConnection;
        try {
          c = this.#now(method);
        } catch (e) {
          return Promise.reject(e);
        }
        return coreOver(c).call(method, params, timeoutMs);
      },
      subscribe: (): Promise<EventFeed> => {
        try {
          return this.#now("events.subscribe").subscribe({});
        } catch (e) {
          return Promise.reject(e);
        }
      },
      close: () => this.stop(),
    };
  }
}
