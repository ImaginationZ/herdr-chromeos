// The in-app core's state: the part of herdr-core's runtime.rs (`State`,
// runtime.rs:53-120, at 0b968a2f4218, hc 0.1.23) that the in-app core keeps,
// plus what the app injects (storage, links, timing, the program its own
// terminals run: local.ts).
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import type { ByteLink } from "./link.ts";
import type { Machine } from "./machines.ts";
import type { Json, JsonObject } from "./rpc.ts";
import type { LineState } from "./remote.ts";
import type { Relayed } from "./remote/viewers.ts";
import type { Sub } from "./events.ts";
import type { LocalTerminals, SavedTerminals } from "./local.ts";

/** The hc version whose behavior the port follows (its hello and server.status say it). */
export { VERSION } from "./version.ts";
export const GENERATION = 1;

export interface CoreInfo {
  id: string;
  name: string;
}

export interface Doc {
  value: Json;
  version: number;
}

/** What the app keeps for the core between runs. */
export interface Saved {
  core?: CoreInfo;
  machines?: Machine[];
  docs?: Record<string, Doc>;
  /** This computer's terminals (local.ts). */
  terminals?: SavedTerminals;
}

/** Each save writes the whole of what it names. A failed `saveDocs` fails its `doc.set`. */
export interface CoreStorage {
  load(): Promise<Saved>;
  saveCore(info: CoreInfo): Promise<void>;
  saveMachines(machines: Machine[]): Promise<void>;
  saveDocs(docs: Record<string, Doc>): Promise<void>;
  /** This computer's terminals; a storage without it keeps them for the run only. */
  saveTerminals?(terminals: SavedTerminals): Promise<void>;
}

/** A link to `hc connect` on the machine (an SSH exec channel). It may throw an error with a `kind`. */
export type OpenLink = (machine: Pick<Machine, "name" | "target" | "id">) => Promise<ByteLink>;

/** hc's constants (config.rs, server.rs, remote.rs, machines.rs), in milliseconds unless named. */
export interface Timing {
  machineTimeoutMs: number;
  heartbeatMs: number;
  firstBackoffMs: number;
  reconnectMaxMs: number;
  loginBackoffMs: readonly number[];
  helloTimeoutMs: number;
  statusEveryMs: number;
  statusDeadlineMs: number;
  readyMs: number;
  waitTimeoutS: number;
  listTimeoutMs: number;
}

export const TIMING: Timing = {
  machineTimeoutMs: 30_000,
  heartbeatMs: 15_000,
  firstBackoffMs: 250,
  reconnectMaxMs: 30_000,
  loginBackoffMs: [120_000, 300_000, 600_000],
  helloTimeoutMs: 20_000,
  statusEveryMs: 3_000,
  statusDeadlineMs: 2_000,
  readyMs: 60_000,
  waitTimeoutS: 180,
  listTimeoutMs: 3_000,
};

/** tokio's Notify::notify_waiters: wakes whoever waits now. */
export class Notify {
  #waiters = new Set<() => void>();
  notified(): Promise<void> {
    return new Promise((resolve) => this.#waiters.add(resolve));
  }
  notifyWaiters(): void {
    const waiters = this.#waiters;
    this.#waiters = new Set();
    for (const w of waiters) w();
  }
}

/** A task the core keeps running (a machine's supervisor); `abort` ends it at its next step. */
export interface Task {
  aborted: boolean;
  abort(): void;
}

export class Core {
  readonly info: CoreInfo;
  readonly timing: Timing;
  readonly storage: CoreStorage;
  readonly openLink: OpenLink;
  readonly started = Date.now();
  readonly log: (message: string) => void;
  machines: Machine[];
  docs: Map<string, Doc>;
  /** The line to each machine, by its core id, and the task keeping it up. */
  readonly lines = new Map<string, LineState>();
  readonly lineTasks = new Map<string, Task>();
  /** Viewers here on terminals there, by `${conn.id}/${here}`. */
  readonly relayed = new Map<string, Relayed>();
  /** Each machine's terminals as seen from here: machine id → address (`rohan/t7`) → record. */
  readonly mirrors = new Map<string, Map<string, JsonObject>>();
  readonly mirrorBytes = new Map<string, number>();
  readonly events: { seq: number; subs: Sub[] } = { seq: 0, subs: [] };
  /** This computer's terminals, when the app gave the core a program to run (index.ts `spawn`). */
  local: LocalTerminals | undefined;
  readonly changed = new Notify();
  #saving: Promise<void> = Promise.resolve();
  /** doc.set runs one at a time: hc holds its state lock across the write. */
  docLock: Promise<unknown> = Promise.resolve();

  constructor(opts: {
    info: CoreInfo;
    timing: Timing;
    storage: CoreStorage;
    openLink: OpenLink;
    machines: Machine[];
    docs: Map<string, Doc>;
    log: (message: string) => void;
  }) {
    this.info = opts.info;
    this.timing = opts.timing;
    this.storage = opts.storage;
    this.openLink = opts.openLink;
    this.machines = opts.machines;
    this.docs = opts.docs;
    this.log = opts.log;
  }

  /** `machines::save`: written whole, in order; a failure is logged, as hc logs it. */
  saveMachines(): void {
    const snapshot = this.machines.map((m) => ({ ...m }));
    this.#saving = this.#saving.then(() =>
      this.storage.saveMachines(snapshot).catch((e) => this.log(`core: cannot save machines: ${String(e)}`)),
    );
  }

  /** Resolves once every save asked for so far is done (tests, shutdown). */
  saved(): Promise<void> {
    return this.#saving;
  }
}

export function relayKey(connId: number, here: number): string {
  return `${connId}/${here}`;
}

export function randomHex(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Sleeps `ms`, or less if `task` is aborted meanwhile. */
export function sleep(ms: number, task?: { aborted: boolean; onAbort?: Set<() => void> }): Promise<void> {
  return new Promise((resolve) => {
    if (task?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      task?.onAbort?.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    task?.onAbort?.add(done);
  });
}
