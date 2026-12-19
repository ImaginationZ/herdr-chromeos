// The page's side of the in-app Linux (docs/in-app-linux.md, *Where it
// runs*): starts its dedicated worker (app/linux/worker.ts) when a program
// first asks for it, opens the carriers the worker's programs ask for, and
// terminates the worker 30 s after its last program ended, the only way its
// WebAssembly memory comes back (docs/spike-in-app-linux.md, *On demand*).
// A program asked for while it closes starts a new one.

import type { TcpCarrier } from "../../src/carrier/carrier.ts";
import { memoryHomeStore, type HomeStore } from "../home.ts";
import { HELPER_ADDRESS } from "./bridge.ts";
import { helperCarrier, type RunHelper } from "./helpers.ts";
import { HostFs, respond, type HostFsRequest, type VirtualFiles } from "./home-fs.ts";
import type { FromWorker, SpawnSpec, ToWorker } from "./protocol.ts";

/** How long the in-app Linux stays after its last program ended (the owner, 2026-12-15). */
export const CLOSE_AFTER_MS = 30_000;

export interface InAppLinuxOptions {
  /** The app's carrier opener, as the app's SSH uses it (app/boot.ts). */
  openCarrier(host: string, port: number): Promise<TcpCarrier>;
  home: string;
  user: string;
  /** The app's home's store (app/store.ts), mounted at `home`; its older key's files. */
  homeStore: HomeStore;
  virtual?: VirtualFiles;
  /** The helpers (app/linux/helpers.ts): their names, and how the Go side runs one; none without. */
  helpers?: { names(): string[]; run: RunHelper };
  /** Where the in-app Linux's files are (scripts/build-linux.mjs puts them at /linux/). */
  base?: string;
  /** Where the worker's script is. */
  workerUrl?: string;
  closeAfterMs?: number;
}

export interface LinuxProgram {
  input(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface LinuxProgramIo {
  output(bytes: Uint8Array): void;
  exit(status: number): void;
}

interface Running {
  worker: Worker;
  ready: Promise<number>;
  /** Programs sent to the worker; `live` once they were. */
  programs: Map<number, LinuxProgramIo & { live: boolean }>;
  runs: Map<number, (r: { stdout: string; stderr: string; code: number }) => void>;
  carriers: Map<number, TcpCarrier>;
  /** How long the start took, once it has. */
  startMs?: number;
}

export class InAppLinux {
  #o: InAppLinuxOptions;
  #running: Running | null = null;
  #next = 1;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The mounts by id: the home, and a /tmp in memory that lasts while the in-app Linux runs. */
  #mounts = new Map<number, HostFs>();

  constructor(o: InAppLinuxOptions) {
    this.#o = o;
  }

  #serve(m: HostFsRequest): void {
    const fs = this.#mounts.get(m.mount);
    if (!fs) return respond(m, { error: { code: "ENOENT", message: `no mount ${m.mount}` } });
    fs.call(m.method, m.args).then(
      (value) => respond(m, { value }),
      (e: Error & { code?: string }) => respond(m, { error: { code: e.code ?? "EIO", message: String(e.message ?? e) } }),
    );
  }

  /** Whether the worker runs now. */
  get running(): boolean {
    return this.#running !== null;
  }

  /** The last start's time in ms, once started. */
  get startMs(): number | undefined {
    return this.#running?.startMs;
  }

  /** Starts the in-app Linux if it is not running; resolves once programs can start. */
  async start(): Promise<void> {
    await this.#ensure().ready;
  }

  /** Starts a program on a terminal of its own; rejects when it cannot start. */
  async spawn(spec: SpawnSpec, io: LinuxProgramIo): Promise<LinuxProgram> {
    clearTimeout(this.#closeTimer);
    const r = this.#ensure();
    const id = this.#next++;
    const p = { ...io, live: false };
    r.programs.set(id, p);
    try {
      await r.ready;
    } catch (e) {
      r.programs.delete(id);
      throw e;
    }
    // The worker says only when it fails (spawn-failed); a started program's output and exit come later.
    p.live = true;
    this.#send(r, { t: "spawn", id, spec });
    return {
      input: (b) => this.#send(r, { t: "input", id, b: new Uint8Array(b) }),
      resize: (cols, rows) => this.#send(r, { t: "resize", id, cols, rows }),
      kill: () => this.#send(r, { t: "kill", id }),
    };
  }

  /** Runs a bash script with no terminal (the tests' way in). */
  async run(script: string, cwd = "/"): Promise<{ stdout: string; stderr: string; code: number }> {
    clearTimeout(this.#closeTimer);
    const r = this.#ensure();
    await r.ready;
    const id = this.#next++;
    const done = new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => r.runs.set(id, resolve));
    this.#send(r, { t: "run", id, script, cwd });
    try {
      return await done;
    } finally {
      this.#idle(r);
    }
  }

  /** Ends the in-app Linux now: its programs end with it. */
  close(): void {
    clearTimeout(this.#closeTimer);
    const r = this.#running;
    if (!r) return;
    this.#running = null;
    r.worker.terminate();
    for (const fs of this.#mounts.values()) fs.reset();
    this.#mounts.clear();
    for (const c of r.carriers.values()) c.close();
    for (const p of r.programs.values()) if (p.live) p.exit(129);
    for (const done of r.runs.values()) done({ stdout: "", stderr: "the in-app Linux closed", code: -1 });
  }

  #send(r: Running, m: ToWorker): void {
    if (this.#running === r) r.worker.postMessage(m);
  }

  #idle(r: Running): void {
    if (this.#running !== r || r.programs.size > 0 || r.runs.size > 0) return;
    clearTimeout(this.#closeTimer);
    this.#closeTimer = setTimeout(() => this.#running === r && this.close(), this.#o.closeAfterMs ?? CLOSE_AFTER_MS);
  }

  #ensure(): Running {
    if (this.#running) return this.#running;
    const worker = new Worker(this.#o.workerUrl ?? "/app/linux/worker.js", { type: "module", name: "in-app Linux" });
    let started!: (ms: number) => void;
    let failed!: (e: Error) => void;
    const ready = new Promise<number>((a, b) => ((started = a), (failed = b)));
    const r: Running = { worker, ready, programs: new Map(), runs: new Map(), carriers: new Map() };
    this.#running = r;
    const asked = performance.now();
    ready.then(
      (ms) => {
        r.startMs = ms;
        console.info(`herdr-chromeos: the in-app Linux started ${Math.round(asked)} ms after the page opened, ready in ${Math.round(performance.now() - asked)} ms`);
      },
      () => this.#running === r && this.close(),
    );
    worker.onerror = (e) => failed(new Error(`the in-app Linux's worker failed: ${e.message}`));
    worker.onmessage = (e: MessageEvent<FromWorker>) => this.#onMessage(r, e.data, started, failed);
    this.#mounts = new Map([
      [1, new HostFs(this.#o.home, this.#o.homeStore, this.#o.virtual)],
      [2, new HostFs("/tmp", memoryHomeStore())],
    ]);
    const mounts = [{ path: this.#o.home, id: 1 }, { path: "/tmp", id: 2 }];
    const helpers = this.#o.helpers?.names() ?? [];
    this.#send(r, { t: "start", opts: { base: this.#o.base ?? "/linux/", home: this.#o.home, user: this.#o.user, env: {}, mounts, helpers } });
    return r;
  }

  /** A carrier for the worker: the helpers' address is answered here, never sent out. */
  async #open(host: string, port: number): Promise<TcpCarrier> {
    if (`${host}:${port}` !== HELPER_ADDRESS) return this.#o.openCarrier(host, port);
    if (!this.#o.helpers) throw new Error("connection refused");
    // What a helper's command did not read goes back to the terminal it ran in.
    return helperCarrier(this.#o.helpers.run, (tty, b) => {
      const r = this.#running;
      if (r?.programs.get(tty)?.live) this.#send(r, { t: "input", id: tty, b });
    });
  }

  #onMessage(r: Running, m: FromWorker, started: (ms: number) => void, failed: (e: Error) => void): void {
    if ("type" in m) return this.#serve(m);
    switch (m.t) {
      case "started":
        started(m.ms);
        break;
      case "start-failed":
        failed(new Error(`the in-app Linux could not start: ${m.error}`));
        break;
      case "output":
        r.programs.get(m.id)?.output(m.b);
        break;
      case "exit": {
        const p = r.programs.get(m.id);
        r.programs.delete(m.id);
        p?.exit(m.status);
        this.#idle(r);
        break;
      }
      case "spawn-failed": {
        const p = r.programs.get(m.id);
        r.programs.delete(m.id);
        // Its spawn already resolved: the terminal says why, as a program that could not start does.
        p?.output(new TextEncoder().encode(`${m.error}\r\n`));
        p?.exit(127);
        this.#idle(r);
        break;
      }
      case "ran":
        r.runs.get(m.id)?.(m);
        r.runs.delete(m.id);
        break;
      case "open":
        this.#open(m.host, m.port).then(
          (c) => {
            if (this.#running !== r) return c.close();
            r.carriers.set(m.id, c);
            this.#send(r, { t: "opened", id: m.id });
            c.onData((b) => this.#send(r, { t: "carrier-data", id: m.id, b: new Uint8Array(b) }));
            c.onEnd((reason) => {
              r.carriers.delete(m.id);
              this.#send(r, { t: "carrier-end", id: m.id, ...(reason ? { reason } : {}) });
            });
          },
          (err) => this.#send(r, { t: "open-failed", id: m.id, error: String((err as Error)?.message ?? err) }),
        );
        break;
      case "carrier-write":
        r.carriers.get(m.id)?.write(m.b);
        break;
      case "carrier-close":
        r.carriers.get(m.id)?.close();
        r.carriers.delete(m.id);
        break;
      case "closed":
        break;
    }
  }
}
