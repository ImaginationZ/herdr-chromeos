// The SSH side of the in-app core: one SSH connection per machine, with the
// device key's file, then the older WebCrypto key where there is one
// (app/device-key.ts; tests may pass a private key instead), and on it the exec
// channels running `hc connect` that the core uses as its lines
// (docs/in-app-core.md, *What the app supplies*). A target resolves as ssh
// resolves it, with the app's ~/.ssh/config (app/ssh-config.ts); host keys
// are checked against ~/.ssh/known_hosts (app/known-hosts.ts): a new one is
// confirmed once, a changed one refused. A line never asks a person: what a
// login needs typed (a host key, a password, a code) is asked in a terminal
// by `hc machine login` (go/shell), whose connection the lines then share
// (`adopt`), as hc's ssh shares one with ControlPersist=600.

import { SshByteLink } from "../src/ssh/ssh-link.ts";
import { SshMachine, type HostKeyInfo, type KeySigner, type TcpCarrier, type WasmClient } from "../src/ssh/ssh.ts";
import type { ByteLink, OpenLink } from "../src/core/index.ts";
import { knownHostsName, type HostKeyCheck } from "./known-hosts.ts";
import type { Proxy } from "./ssh-config.ts";

export interface MachineConfig {
  host: string;
  port: number;
  user: string;
  /** The Host's ProxyCommand, of the one form the app takes (app/ssh-config.ts). */
  proxy?: Proxy;
}

export interface Pin {
  type: string;
  fingerprint: string;
}

/**
 * Where host keys are kept, by known_hosts name (`host`, or `[host]:port`
 * off port 22): the only thing SshLines asks of it. app/known-hosts.ts
 * KnownHosts, over the app's ~/.ssh/known_hosts.
 */
export interface HostKeys {
  check(name: string, info: HostKeyInfo): Promise<HostKeyCheck>;
  add(name: string, info: HostKeyInfo): Promise<void>;
}

/** What 0.3.0 kept in localStorage: its one machine and its pinned host keys (moved to known_hosts, app/known-hosts.ts). */
export const LEGACY_CONFIG_KEY = "herdr-chromeos.machine";
export const LEGACY_PINS_KEY = "herdr-chromeos.known-hosts";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function isConfig(raw: unknown): raw is MachineConfig {
  return (
    typeof raw === "object" && raw !== null && typeof Reflect.get(raw, "host") === "string" && Number.isInteger(Reflect.get(raw, "port")) && typeof Reflect.get(raw, "user") === "string"
  );
}

/** 0.3.0's saved machine, if there is one. */
export function legacyConfig(): MachineConfig | undefined {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(LEGACY_CONFIG_KEY) ?? "null");
    if (isConfig(raw)) return { host: raw.host, port: raw.port, user: raw.user };
  } catch {
    /* not saved, or not readable */
  }
  return undefined;
}

/** 0.3.0's pinned host keys. */
export function legacyPins(): Record<string, Pin> {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(LEGACY_PINS_KEY) ?? "{}");
    if (typeof raw !== "object" || raw === null) return {};
    const out: Record<string, Pin> = {};
    for (const [address, p] of Object.entries(raw)) {
      if (typeof p?.type === "string" && typeof p?.fingerprint === "string") out[address] = { type: p.type, fingerprint: p.fingerprint };
    }
    return out;
  } catch {
    return {};
  }
}

export const addressOf = (c: Pick<MachineConfig, "host" | "port">): string => (c.host.includes(":") ? `[${c.host}]:${c.port}` : `${c.host}:${c.port}`);

/** The core's target for a machine: `ssh://user@host:port`, as hc writes `user@host:port`. */
export const targetOf = (c: MachineConfig): string => `ssh://${c.user}@${addressOf(c)}`;

/** The config an `ssh://user@host:port` target names, with no ssh config; a target without a user or port is refused. */
export function configOf(target: string): MachineConfig {
  const m = /^(?:ssh:\/\/)?([^@\s/]+)@(\[[^\]]+\]|[^:\s/[\]]+):([0-9]{1,5})$/.exec(target);
  if (!m) throw Object.assign(new Error(`cannot reach ${target}: the app reaches machines as user@host:port`), { kind: "unreachable" });
  const host = m[2]!.startsWith("[") ? m[2]!.slice(1, -1) : m[2]!;
  return { user: m[1]!, host, port: Number(m[3]) };
}

/** Asks the owner about a key known_hosts does not have; resolves true to trust it and write it there. */
export type ConfirmHostKey = (config: MachineConfig, info: HostKeyInfo) => Promise<boolean>;

/** Why a connection was refused because the known key changed (or is revoked): fail closed, never ask again in place. */
export class HostKeyChangedError extends Error {
  override readonly name = "HostKeyChangedError";
  constructor(readonly address: string, readonly pinned: Pin | undefined, readonly presented: HostKeyInfo) {
    super(
      pinned
        ? `The host key of ${address} changed (known ${pinned.type} ${pinned.fingerprint}, now ${presented.type} ${presented.fingerprint}). Not connecting. If the machine's key did change, remove its line from ~/.ssh/known_hosts.`
        : `The host key of ${address} (${presented.type} ${presented.fingerprint}) is revoked in ~/.ssh/known_hosts. Not connecting.`,
    );
  }
}

/**
 * A first-use host key was not trusted: nothing was written, and the
 * connection was not made. With no one to ask (a line, as ssh with
 * BatchMode), ssh's own words.
 */
export class HostKeyNotTrustedError extends Error {
  override readonly name = "HostKeyNotTrustedError";
  readonly kind = "unreachable";
  constructor(readonly address: string, readonly presented: HostKeyInfo, asked = true) {
    super(
      asked
        ? `The key of ${address} (${presented.type} ${presented.fingerprint}) was not trusted. Not connecting.`
        : `No ${keyKind(presented.type)} host key is known for ${address} and you have requested strict checking. Host key verification failed.`,
    );
  }
}

/** A key type as ssh names it in its messages. */
function keyKind(type: string): string {
  if (type.includes("ed25519")) return "ED25519";
  if (type.startsWith("ecdsa")) return "ECDSA";
  if (type.includes("rsa")) return "RSA";
  return type.toUpperCase();
}

export interface LinesOptions {
  /** The keys, read at each connection: the device key's file, then the older WebCrypto key (app/device-key.ts). */
  keys?(): Promise<{ privateKey?: Uint8Array; signers?: KeySigner[] }>;
  /** A fixed private key (tests), where there is no `keys`. */
  privateKey?: Uint8Array;
  hostKeys: HostKeys;
  /** How ssh reaches a target (app/ssh-config.ts over the app's home); without it, `ssh://user@host:port` only. */
  resolve?(target: string): Promise<MachineConfig>;
  openCarrier(host: string, port: number, proxy?: Proxy): Promise<TcpCarrier>;
  /** Asks a person about a new host key; without it, nothing is asked and the key is refused, as ssh with BatchMode. */
  confirm?: ConfirmHostKey;
  /** How long a connection with no channel stays open (an add's probe is followed by its line). */
  idleMs?: number;
  /** How long opening the TCP connection may take (CONNECT_TIMEOUT_MS). */
  connectTimeoutMs?: number;
}

/**
 * How long a TCP connection may take to open, as the handshake's own 20 s.
 * Chrome's Direct Sockets set no limit of their own: a connect sent before
 * the network (or a VPN) is back after a wake can wait for minutes, and every
 * later dial of that machine would join it. hc's dial gives up after 20 s and
 * kills the ssh it spawned, so its next dial starts afresh (docs/in-app-core.md,
 * *Dialing*); this keeps a given-up connect from outliving the dial.
 */
export const CONNECT_TIMEOUT_MS = 20_000;

/** The carrier, unless opening it takes longer than `ms`; one that opens late is closed. */
function openWithin(open: Promise<TcpCarrier>, ms: number, address: string): Promise<TcpCarrier> {
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      reject(Object.assign(new Error(`cannot reach ${address}: no answer within ${Math.round(ms / 1000)} s`), { kind: "unreachable" }));
    }, ms);
    open.then(
      (c) => {
        clearTimeout(timer);
        if (late) c.close();
        else resolve(c);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

interface Conn {
  machine: SshMachine;
  alive: boolean;
  channels: number;
  idle?: ReturnType<typeof setTimeout>;
  /** How long it stays open with no channel; a login's: ControlPersist=600. */
  persistMs?: number;
}

/** How long a login typed in a terminal stays open with no line on it: hc's ControlPersist=600. */
export const LOGIN_PERSIST_MS = 600_000;

/**
 * The SSH connections the in-app core's lines run on, one per machine
 * address. A line asked for after its connection ended (sleep, a network
 * change) connects again with the same keys. `release` lets go of
 * every connection while the window is hidden; nothing is replayed here.
 */
export class SshLines {
  readonly #conns = new Map<string, Conn>();
  readonly #connecting = new Map<string, Promise<Conn>>();
  /** Several dials of one machine (the core's retries) wait on one question. */
  readonly #asking = new Map<string, Promise<boolean>>();
  #released = false;
  /** An established connection ended by itself since the last `revalidate`. */
  #lost = false;

  constructor(readonly opts: LinesOptions) {}

  get released(): boolean {
    return this.#released;
  }

  /** The number of SSH connections open now (tests). */
  get open(): number {
    return [...this.#conns.values()].filter((c) => c.alive).length;
  }

  /** The core's `openLink`: an exec channel running `hc connect` on the machine. */
  readonly openLink: OpenLink = async (m) => this.link(await this.resolve(m.target));

  /** Where a target leads, as ssh would resolve it. */
  resolve(target: string): Promise<MachineConfig> {
    return this.opts.resolve ? this.opts.resolve(target) : Promise.resolve().then(() => configOf(target));
  }

  /** Connects (or reuses the connection), checking the host key and the device key; the first error says why not. */
  async check(config: MachineConfig): Promise<void> {
    const conn = await this.#conn(config);
    this.#hold(conn);
    this.#letGo(addressOf(config), conn);
  }

  /** An exec channel running `hc connect` on the machine. */
  async link(config: MachineConfig): Promise<ByteLink> {
    const address = addressOf(config);
    const conn = await this.#conn(config);
    this.#hold(conn);
    let link: SshByteLink;
    try {
      link = await SshByteLink.open(conn.machine);
    } catch (e) {
      this.#letGo(address, conn);
      throw e;
    }
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      this.#letGo(address, conn);
    };
    link.onClose(end);
    return {
      send: (b) => link.send(b),
      onData: (l) => link.onData(l),
      onClose: (l) => link.onClose(l),
      close: () => (link.close(), end()),
      abort: () => (link.abort(), end()),
    };
  }

  async #conn(config: MachineConfig): Promise<Conn> {
    if (this.#released) throw Object.assign(new Error("the window is hidden: connections are let go until it is shown"), { kind: "unreachable" });
    const address = addressOf(config);
    const known = this.#conns.get(address);
    if (known?.alive) return known;
    let p = this.#connecting.get(address);
    if (!p) {
      p = this.#connect(config).finally(() => this.#connecting.delete(address));
      this.#connecting.set(address, p);
    }
    return p;
  }

  /**
   * One SSH connection. A key known_hosts does not have is not asked about
   * inside the handshake, where its timeout (and the core's 20 s hello) would
   * run while the owner reads the fingerprint: the handshake is refused, the
   * owner is asked, and a trusted key is written and connected to again. A
   * different key on that second connection is a changed key, refused.
   */
  /**
   * A connection a person logged in with (`hc machine login` in This
   * computer's shell): the machine's lines ride it, as hc's lines ride the
   * ssh master its login left (ControlPersist=600). One already up stays,
   * and the new one closes.
   */
  adopt(address: string, client: WasmClient): void {
    const machine = SshMachine.adopt(address, client);
    const known = this.#conns.get(address);
    if (this.#released || known?.alive) {
      machine.close();
      return;
    }
    const conn: Conn = { machine, alive: true, channels: 1, persistMs: LOGIN_PERSIST_MS };
    this.#conns.set(address, conn);
    void machine.done.then(() => {
      if (!conn.alive) return;
      conn.alive = false;
      this.#lost = true;
      if (this.#conns.get(address) === conn) this.#conns.delete(address);
    });
    this.#letGo(address, conn);
  }

  async #connect(config: MachineConfig): Promise<Conn> {
    const { openCarrier, hostKeys } = this.opts;
    const { privateKey, signers } = this.opts.keys ? await this.opts.keys() : { privateKey: this.opts.privateKey, signers: [] };
    const address = addressOf(config);
    const name = knownHostsName(config.host, config.port);
    const attempt = async (): Promise<{ machine?: SshMachine; unknown?: HostKeyInfo }> => {
      let changed: HostKeyChangedError | undefined;
      let unknown: HostKeyInfo | undefined;
      const carrier = await openWithin(openCarrier(config.host, config.port, config.proxy), this.opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS, address);
      try {
        const machine = await SshMachine.connect({
          carrier,
          address,
          user: config.user,
          privateKey,
          signers,
          keepAliveMs: 15_000,
          timeoutMs: 20_000,
          checkHostKey: async (info) => {
            const known = await hostKeys.check(name, info);
            if (known.status === "known") return true;
            if (known.status === "unknown") unknown = info;
            else changed = new HostKeyChangedError(address, known.status === "changed" ? known.known : undefined, info);
            return false;
          },
        });
        return { machine };
      } catch (error) {
        if (changed) throw changed;
        if (unknown) return { unknown };
        throw error;
      }
    };
    let made = await attempt();
    if (made.unknown) {
      const info = made.unknown;
      if (!this.opts.confirm || !(await this.#ask(config, info))) throw new HostKeyNotTrustedError(address, info, Boolean(this.opts.confirm));
      await hostKeys.add(name, info);
      made = await attempt();
      if (!made.machine) throw new HostKeyChangedError(address, { type: info.type, fingerprint: info.fingerprint }, made.unknown!);
    }
    const machine = made.machine!;
    const conn: Conn = { machine, alive: true, channels: 0 };
    if (this.#released) {
      machine.close();
      throw Object.assign(new Error("the window is hidden: connections are let go until it is shown"), { kind: "unreachable" });
    }
    this.#conns.get(address)?.machine.close();
    this.#conns.set(address, conn);
    void machine.done.then(() => {
      if (!conn.alive) return;
      conn.alive = false;
      this.#lost = true;
      if (this.#conns.get(address) === conn) this.#conns.delete(address);
    });
    return conn;
  }

  #ask(config: MachineConfig, info: HostKeyInfo): Promise<boolean> {
    const key = `${addressOf(config)} ${info.type} ${info.fingerprint}`;
    let p = this.#asking.get(key);
    if (!p) {
      p = (this.opts.confirm?.(config, info) ?? Promise.resolve(false)).finally(() => this.#asking.delete(key));
      this.#asking.set(key, p);
    }
    return p;
  }

  #hold(conn: Conn): void {
    conn.channels++;
    clearTimeout(conn.idle);
    conn.idle = undefined;
  }

  /** A channel ended: a connection left with none is closed after `idleMs` (a removed machine's). */
  #letGo(address: string, conn: Conn): void {
    conn.channels = Math.max(0, conn.channels - 1);
    if (conn.channels > 0 || !conn.alive) return;
    clearTimeout(conn.idle);
    conn.idle = setTimeout(() => {
      if (conn.channels > 0 || !conn.alive) return;
      this.#close(address, conn);
    }, conn.persistMs ?? this.opts.idleMs ?? 10_000);
  }

  #close(address: string, conn: Conn): void {
    conn.alive = false;
    clearTimeout(conn.idle);
    conn.machine.close();
    if (this.#conns.get(address) === conn) this.#conns.delete(address);
  }

  /**
   * Lets go of every connection, and so every line on them, until `resume`:
   * the window has been hidden long enough that its terminals' output is not
   * worth the battery. The terminals run on in hc.
   */
  release(): void {
    this.#released = true;
    for (const [address, conn] of [...this.#conns]) this.#close(address, conn);
  }

  resume(): void {
    this.#released = false;
    this.#lost = false;
  }

  /**
   * Revalidates every connection (wake, a network change, the window shown
   * again): one keepalive round trip each, closing those that do not answer.
   * Resolves true when each connection that was up still is, false when one
   * failed or ended by itself since the last check.
   */
  async revalidate(timeoutMs = 5_000): Promise<boolean> {
    const checks = [...this.#conns].map(async ([address, conn]) => {
      if (!conn.alive) return false;
      try {
        await conn.machine.probe(timeoutMs);
        return true;
      } catch {
        this.#close(address, conn);
        return false;
      }
    });
    const ok = (await Promise.all(checks)).every(Boolean);
    const lost = this.#lost;
    this.#lost = false;
    return ok && !lost;
  }
}
