// Test support for the in-app core: a scripted machine at the far end of a
// line, and a core built over memory storage with fast timing.

import { startCore, memoryStorage, type InAppCore } from "../../src/core/index.ts";
import { memoryLinkPair, type ByteLink } from "../../src/core/link.ts";
import { Core, TIMING, type Timing } from "../../src/core/runtime.ts";
import * as wire from "../../src/core/wire.ts";
import type { Machine } from "../../src/core/machines.ts";

const dec = new TextDecoder();
const enc = new TextEncoder();

export type Handler = (params: any, request: any) => unknown | Promise<unknown>;

/** A machine's hc, scripted: it answers hello, events.subscribe and server.status, and whatever a test adds. */
export class FakeMachine {
  readonly id: string;
  readonly name: string;
  features: string[] = ["framed", "attach", "events", "status", "shell", "resize_notifications", "automatic_input", "size_control"];
  terminals: any[] = [];
  readonly handlers = new Map<string, Handler>();
  /** Every hello it was sent, and every frame after. */
  readonly hellos: any[] = [];
  readonly frames: wire.Frame[] = [];
  links: ByteLink[] = [];
  eventsChannel = 1;
  refuse: Error | undefined;
  /** Each frame it gets, as it gets it: for a test that answers on terminal channels. */
  onFrame: ((f: wire.Frame) => void) | undefined;
  #waiters = new Set<() => void>();

  constructor(id: string, name: string) {
    this.id = id;
    this.name = name;
    this.handlers.set("events.subscribe", () => ({ seq: 0, terminals: this.terminals, channel: this.eventsChannel }));
    this.handlers.set("server.status", () => ({ core: { id: this.id, name: this.name }, version: "0.1.23", keeps_running_after_logout: null, logout_linger_user: null }));
  }

  /** The `openLink` for this machine. */
  open = async (): Promise<ByteLink> => {
    if (this.refuse) throw this.refuse;
    const [hub, machine] = memoryLinkPair();
    this.links.push(machine);
    let framed = false;
    let buf = new Uint8Array(0);
    const reader = new wire.FrameReader();
    machine.onData((bytes) => {
      if (framed) {
        for (const f of reader.push(bytes)) this.#frame(machine, f);
        return;
      }
      const all = new Uint8Array(buf.byteLength + bytes.byteLength);
      all.set(buf);
      all.set(bytes, buf.byteLength);
      const nl = all.indexOf(10);
      if (nl < 0) {
        buf = all;
        return;
      }
      const hello = JSON.parse(dec.decode(all.subarray(0, nl)));
      this.hellos.push(hello);
      const result = { generation: 1, version: "0.1.23", core: { id: this.id, name: this.name }, framed: hello.params.framed === true, methods: [], features: this.features, keeps_running_after_logout: null, logout_linger_user: null };
      machine.send(enc.encode(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n`));
      framed = hello.params.framed === true;
      const rest = all.slice(nl + 1);
      if (framed && rest.byteLength) for (const f of reader.push(rest)) this.#frame(machine, f);
      this.#wake();
    });
    return hub;
  };

  get link(): ByteLink {
    return this.links.at(-1)!;
  }

  #frame(link: ByteLink, f: wire.Frame): void {
    this.frames.push(f);
    this.#wake();
    this.onFrame?.(f);
    if (f.channel !== 0 || f.kind !== wire.DATA) return;
    const msg = JSON.parse(dec.decode(f.payload));
    if (msg.id === undefined || msg.method === undefined) return;
    const h = this.handlers.get(msg.method);
    void (async () => {
      let reply: any;
      if (!h) reply = { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method "${msg.method}"`, data: { kind: "unknown_method", hint: "" } } };
      else {
        try {
          const result = await h(msg.params, msg);
          if (result === NO_REPLY) return;
          reply = { jsonrpc: "2.0", id: msg.id, result };
        } catch (e: any) {
          reply = { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: e.message, data: { kind: e.kind ?? "internal", hint: "" } } };
        }
      }
      try {
        link.send(wire.encode(0, wire.DATA, JSON.stringify(reply)));
      } catch {
        /* gone */
      }
    })();
  }

  send(channel: number, kind: number, payload: Uint8Array | string = new Uint8Array(0)): void {
    this.link.send(wire.encode(channel, kind, payload));
  }

  event(params: any): void {
    this.send(this.eventsChannel, wire.DATA, `${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`);
  }

  requests(method?: string): any[] {
    return this.frames
      .filter((f) => f.channel === 0 && f.kind === wire.DATA)
      .map((f) => JSON.parse(dec.decode(f.payload)))
      .filter((m) => m.method !== undefined && (method === undefined || m.method === method));
  }

  #wake(): void {
    for (const w of [...this.#waiters]) w();
  }

  async until<T>(probe: () => T | undefined | false, ms = 2000): Promise<T> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const v = probe();
        if (v !== undefined && v !== false) {
          this.#waiters.delete(check);
          clearTimeout(timer);
          resolve(v as T);
        }
      };
      const timer = setTimeout(() => {
        this.#waiters.delete(check);
        reject(new Error(`fake machine ${this.name}: nothing matched within ${ms} ms`));
      }, ms);
      this.#waiters.add(check);
      check();
    });
  }
}

export const NO_REPLY = Symbol("no reply");

export const FAST: Partial<Timing> = { firstBackoffMs: 20, reconnectMaxMs: 100, helloTimeoutMs: 1000, statusEveryMs: 60_000, machineTimeoutMs: 2_000, listTimeoutMs: 1_000 };

/** A core whose machines are fakes, by target. */
export async function coreWith(fakes: FakeMachine[], opts: { machines?: Machine[]; timing?: Partial<Timing> } = {}): Promise<InAppCore> {
  const byTarget = new Map(fakes.map((f) => [f.name, f]));
  return startCore({
    storage: memoryStorage({ core: { id: "c0ffee00c0ffee00c0ffee00c0ffee00", name: "chromebook" }, machines: opts.machines ?? [] }),
    openLink: async (m) => {
      const f = byTarget.get(m.target);
      if (!f) throw new Error(`no route to ${m.target}`);
      return f.open();
    },
    name: "chromebook",
    timing: { ...FAST, ...opts.timing },
    log: () => {},
  });
}

export function machine(id: string, name: string, target = name): Machine {
  return { name, target, via: false, temporary: false, session: null, id, host: name, version: "0.1.23", keeps_running_after_logout: null, logout_linger_user: null };
}

/** A bare Core for tests that drive the port's functions directly. */
export function bareCore(machines: Machine[] = []): Core {
  return new Core({
    info: { id: "here", name: "here" },
    timing: { ...TIMING, ...FAST },
    storage: memoryStorage(),
    openLink: async () => {
      throw new Error("no links in this test");
    },
    machines,
    docs: new Map(),
    log: () => {},
  });
}

/** Everything a fake line was sent, as frames. */
export function recorder(): { send(b: Uint8Array): void; frames: Uint8Array[]; take(): Uint8Array | undefined; closed: boolean } {
  const r = {
    frames: [] as Uint8Array[],
    closed: false,
    send(b: Uint8Array) {
      if (r.closed) throw new Error("closed");
      r.frames.push(b.slice());
    },
    take() {
      return r.frames.shift();
    },
  };
  return r;
}

export function payload(frame: Uint8Array): Uint8Array {
  return frame.subarray(wire.HEADER);
}

export function json(frame: Uint8Array): any {
  return JSON.parse(dec.decode(payload(frame)));
}

export const tick = () => new Promise((r) => setTimeout(r, 0));

/** A terminal record as hc sends one (the fields Doriterm checks). */
export function record(address: string, extra: Record<string, unknown> = {}): any {
  return { address, name: null, labels: {}, argv: ["/bin/sh"], cwd: "/", state: "live", created_ms: 1, screen: "main", cols: 80, rows: 24, pid: 42, ...extra };
}

export async function eventually<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, ms = 3000, what = "condition"): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false) return v as T;
    if (Date.now() > until) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
