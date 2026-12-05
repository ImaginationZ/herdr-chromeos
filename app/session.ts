// The in-app core as the app runs it: the core (src/core/) with its lines on
// SSH (app/machine.ts), and the client links the window opens to it
// (app/core-link.ts). The window's hc client sees one core with machines, as
// the Herdr app sees a laptop's core.
//
// Around sleep and a hidden window (DESIGN.md, "Connections on demand";
// docs/power.md):
// - hidden for long: `release` lets go of every line and SSH connection and
//   closes the client links, whose next opening waits for `resume`;
// - woken, shown or online: `revalidate` holds what the clients send while
//   each SSH connection proves itself. If one failed, or ended while the page
//   slept, the client links are closed, so the window connects again and
//   its terminals send the typing they held to new lines rather than into a
//   gap (the core drops input to a line that is down, as hc does); else what
//   was held goes on.

import type { ByteLink } from "../src/core/link.ts";
import type { InAppCore } from "../src/core/index.ts";
import type { AppHome } from "./home.ts";
import { targetOf, type MachineConfig, type SshLines } from "./machine.ts";
import { addHost } from "./ssh-config.ts";

/** How long a new link waits for machines still connecting, so the window's first terminal.list has them. */
export const SETTLE_MS = 6_000;

interface Client {
  link: ByteLink;
  held: Uint8Array[] | undefined;
}

function waitFor(p: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    void p.then(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

export class AppCore {
  readonly #clients = new Set<Client>();
  #paused: { promise: Promise<void>; resolve: () => void } | undefined;
  #checking: Promise<boolean> | undefined;

  constructor(readonly core: InAppCore, readonly lines: SshLines, readonly settleMs = SETTLE_MS) {}

  get paused(): boolean {
    return this.#paused !== undefined;
  }

  /** Client links open now (tests). */
  get clients(): number {
    return this.#clients.size;
  }

  /** A new client link to the in-app core (the window's, app/core-link.ts). */
  async openHcLink(signal?: AbortSignal): Promise<ByteLink> {
    signal?.throwIfAborted();
    // While released, wait for resume, but give up with the caller: an
    // abandoned attempt must not open a link later when the window is shown.
    while (this.#paused || this.#checking) {
      await waitFor(this.#paused?.promise ?? this.#checking!, signal);
    }
    await this.#settled(signal);
    return this.#client();
  }

  /** Waits, at most `settleMs`, until no machine is still connecting, so the first `terminal.list` has them. */
  async #settled(signal?: AbortSignal): Promise<void> {
    const core = this.core.core;
    const end = Date.now() + this.settleMs;
    const connecting = () => core.machines.some((m) => (core.lines.get(m.id)?.state ?? "connecting") === "connecting");
    while (connecting() && Date.now() < end) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await waitFor(
        Promise.race([core.changed.notified(), new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, end - Date.now()))))]),
        signal,
      ).finally(() => clearTimeout(timer));
    }
  }

  #client(): ByteLink {
    const inner = this.core.connect();
    const client: Client = { link: inner, held: undefined };
    this.#clients.add(client);
    const gone = () => this.#clients.delete(client);
    inner.onClose(gone);
    return {
      send: (bytes) => {
        if (client.held) client.held.push(bytes.slice());
        else inner.send(bytes);
      },
      onData: (l) => inner.onData(l),
      onClose: (l) => inner.onClose(l),
      close: () => {
        gone();
        inner.close();
      },
    };
  }

  #cutClients(): void {
    for (const c of [...this.#clients]) {
      c.held = undefined;
      this.#clients.delete(c);
      c.link.close();
    }
  }

  /** Lets go of every line, SSH connection and client link until `resume`. */
  release(): void {
    if (this.#paused) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    this.#paused = { promise, resolve };
    this.#cutClients();
    this.core.release();
    this.lines.release();
  }

  /** Keeps the lines up again; the window's waiting connection then opens its link. */
  resume(): void {
    const paused = this.#paused;
    if (!paused) return;
    this.lines.resume();
    this.core.resume();
    this.#paused = undefined;
    paused.resolve();
  }

  /**
   * Wake, a network change or the window shown again: prove each connection
   * before what the clients send goes on. Resolves false when one did not
   * survive and the client links were closed.
   */
  revalidate(): Promise<boolean> {
    if (this.#paused) return Promise.resolve(true);
    if (this.#checking) return this.#checking;
    for (const c of this.#clients) c.held ??= [];
    const run = async () => {
      const ok = await this.lines.revalidate();
      if (!ok) {
        console.info("herdr-chromeos: a connection did not survive, reconnecting");
        this.#cutClients();
        return false;
      }
      for (const c of [...this.#clients]) {
        const held = c.held ?? [];
        c.held = undefined;
        try {
          for (const b of held) c.link.send(b);
        } catch {
          /* closed meanwhile: its close says so */
        }
      }
      return true;
    };
    this.#checking = run().finally(() => (this.#checking = undefined));
    return this.#checking;
  }
}

/** An error the core answered with: its message, and `kind` as hc names it (`already_added`, `needs_login` …). */
export class CoreError extends Error {
  override readonly name = "CoreError";
  constructor(message: string, readonly kind: string) {
    super(message);
  }
}

/** One call on a plain (unframed) connection of the app's own: hc's one JSON-RPC message per line. */
export async function call(core: InAppCore, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const link = core.connect();
  const dec = new TextDecoder();
  let text = "";
  try {
    const reply = await new Promise<any>((resolve, reject) => {
      link.onData((bytes) => {
        text += dec.decode(bytes, { stream: true });
        const nl = text.indexOf("\n");
        if (nl >= 0) resolve(JSON.parse(text.slice(0, nl)));
      });
      link.onClose(() => reject(new Error(`the core closed the connection during ${method}`)));
      link.send(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`));
    });
    if (reply.error) throw new CoreError(String(reply.error.message), String(reply.error.data?.kind ?? "internal"));
    return reply.result;
  } finally {
    link.close();
  }
}

/**
 * What the app does with a typed `user@host:port`: with the app's home, a
 * `Host` for it in `~/.ssh/config` (app/ssh-config.ts, addHost), and the
 * machine added by that alias under the same name, as a Host picked from the
 * list is added; without one (tests), by `ssh://user@host:port`. It connects
 * once first, so the host key question and a refused key come before
 * `machine.add`. Resolves the machine's name.
 */
export async function addMachine(app: AppCore, config: MachineConfig, home?: AppHome): Promise<string> {
  const core = app.core.core;
  let target = targetOf(config);
  let name: string | undefined;
  if (home) {
    // A name is taken when the core has it for another machine, or for itself.
    const taken = (n: string) => n === core.info.name || n === core.info.id || core.machines.some((m) => m.name === n && m.target !== n);
    target = name = await addHost(home, config, taken);
  }
  await app.lines.check(await app.lines.resolve(target));
  // Added already by that alias: hc's name check would come before its already_added.
  const known = core.machines.find((m) => m.target === target);
  if (known) return known.name;
  try {
    const added = await call(app.core, "machine.add", { target, ...(name ? { name } : {}) });
    return String(added.name);
  } catch (e) {
    if (e instanceof CoreError && e.kind === "already_added") {
      return core.machines.find((m) => m.target === target)?.name ?? name ?? config.host;
    }
    throw e;
  }
}
