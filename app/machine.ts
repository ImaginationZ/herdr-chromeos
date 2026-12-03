// The target machine this window works with, and the SSH connection to it.
// One machine, configured by hand. The key is this Chromebook's device key
// (app/device-key.ts: generated here, its private half never leaves
// WebCrypto); tests may pass a private key instead. Host keys
// are pinned per host:port in localStorage, which holds no secret.

import { SshByteLink } from "../src/ssh/ssh-link.ts";
import { SshMachine, type HostKeyInfo, type KeySigner, type TcpCarrier } from "../src/ssh/ssh.ts";

export interface MachineConfig {
  host: string;
  port: number;
  user: string;
}

export interface Pin {
  type: string;
  fingerprint: string;
}

const CONFIG_KEY = "herdr-chromeos.machine";
const PINS_KEY = "herdr-chromeos.known-hosts";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function loadConfig(): MachineConfig | undefined {
  try {
    const raw = JSON.parse(storage()?.getItem(CONFIG_KEY) ?? "null");
    if (raw && typeof raw.host === "string" && Number.isInteger(raw.port) && typeof raw.user === "string") return raw;
  } catch {
    /* not saved, or not readable */
  }
  return undefined;
}

export function saveConfig(config: MachineConfig): void {
  storage()?.setItem(CONFIG_KEY, JSON.stringify(config));
}

export const addressOf = (c: MachineConfig): string => (c.host.includes(":") ? `[${c.host}]:${c.port}` : `${c.host}:${c.port}`);

export function pins(): Record<string, Pin> {
  try {
    const raw = JSON.parse(storage()?.getItem(PINS_KEY) ?? "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function pin(address: string, key: Pin): void {
  storage()?.setItem(PINS_KEY, JSON.stringify({ ...pins(), [address]: key }));
}

export function forget(address: string): void {
  const all = pins();
  delete all[address];
  storage()?.setItem(PINS_KEY, JSON.stringify(all));
}

/** Asks the owner about a key not pinned yet; resolves true to trust and pin it. */
export type ConfirmHostKey = (info: HostKeyInfo) => Promise<boolean>;

/** Why a connection was refused because the pinned key changed: fail closed, never ask again in place. */
export class HostKeyChangedError extends Error {
  override readonly name = "HostKeyChangedError";
  constructor(readonly address: string, readonly pinned: Pin, readonly presented: HostKeyInfo) {
    super(`The host key of ${address} changed (pinned ${pinned.type} ${pinned.fingerprint}, now ${presented.type} ${presented.fingerprint}). Not connecting.`);
  }
}

export interface Session {
  config: MachineConfig;
  /** A private key (tests); or `signer`, the device key. */
  privateKey?: Uint8Array;
  passphrase?: Uint8Array;
  signer?: KeySigner;
  openCarrier(host: string, port: number): Promise<TcpCarrier>;
  confirm: ConfirmHostKey;
}

/**
 * Holds the SSH connection to the machine and opens hc links on it. A link
 * asked for after the connection ended (sleep, a network change) connects
 * again with the same key and pin, so Doriterm's own reconnect works; input
 * is never replayed here (Doriterm decides what to resend, and does not).
 */
export class MachineLinks {
  #machine: SshMachine | undefined;
  #connecting: Promise<SshMachine> | undefined;
  #alive = false;
  /** Released while hidden: links wait for `resume` instead of connecting. */
  #paused: { promise: Promise<void>; resolve: () => void } | undefined;
  changed: HostKeyChangedError | undefined;

  constructor(readonly session: Session) {}

  get paused(): boolean {
    return this.#paused !== undefined;
  }

  /**
   * Lets go of the connection, and every hc link on it, until `resume`: the
   * window has been hidden long enough that its terminals' output is not
   * worth the battery. The terminals run on in hc; nothing typed is lost,
   * as nothing can be typed into a hidden window.
   */
  release(): void {
    if (this.#paused) return;
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    this.#paused = { promise, resolve };
    this.#alive = false;
    this.#machine?.close();
    this.#machine = undefined;
  }

  /** Allows links again; Doriterm's own reconnect (on visibilitychange) then asks for them. */
  resume(): void {
    const paused = this.#paused;
    this.#paused = undefined;
    paused?.resolve();
  }

  async machine(signal?: AbortSignal): Promise<SshMachine> {
    // While released, wait for resume, but give up with the caller: Doriterm
    // retries on its own clock while hidden, and an abandoned attempt must
    // not open a channel later when the window is shown.
    while (this.#paused) {
      const paused = this.#paused.promise;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        void paused.then(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
    if (this.#machine && this.#alive) return this.#machine;
    this.#connecting ??= this.#connect().finally(() => (this.#connecting = undefined));
    return this.#connecting;
  }

  async #connect(): Promise<SshMachine> {
    const { config, privateKey, passphrase, signer, openCarrier, confirm } = this.session;
    const address = addressOf(config);
    const carrier = await openCarrier(config.host, config.port);
    const machine = await SshMachine.connect({
      carrier,
      address,
      user: config.user,
      privateKey,
      passphrase,
      signer,
      keepAliveMs: 15_000,
      timeoutMs: 20_000,
      checkHostKey: async (info) => {
        const known = pins()[address];
        if (known) {
          if (known.type === info.type && known.fingerprint === info.fingerprint) return true;
          this.changed = new HostKeyChangedError(address, known, info);
          return false;
        }
        const ok = await confirm(info);
        if (ok) pin(address, { type: info.type, fingerprint: info.fingerprint });
        return ok;
      },
    }).catch((error: unknown) => {
      if (this.changed) throw this.changed;
      throw error;
    });
    this.#machine = machine;
    this.#alive = true;
    void machine.done.then(() => {
      if (this.#machine === machine) this.#alive = false;
    });
    return machine;
  }

  /** window.doriface.openHcLink: one exec channel running `hc connect`. */
  async openHcLink(signal?: AbortSignal): Promise<SshByteLink> {
    signal?.throwIfAborted();
    const machine = await this.machine(signal);
    const link = await SshByteLink.open(machine);
    if (signal?.aborted) {
      link.abort();
      signal.throwIfAborted();
    }
    // Once handed over, the link is the connection's: Doriterm closes it (an
    // attempt it gives up on closes what it opened, connect.ts withinDeadline).
    return link;
  }

  /** Revalidates the connection (wake, network change, the window shown again). */
  async revalidate(): Promise<void> {
    if (!this.#machine || !this.#alive) return;
    try {
      await this.#machine.probe(5_000);
    } catch {
      this.#alive = false;
      this.#machine.close();
    }
  }
}
