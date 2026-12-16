// The in-app Linux's dedicated worker (docs/in-app-linux.md, *Where it
// runs*): @wasmer/sdk, its runtime, its WebAssembly memory and its own
// workers live here, and the page terminates this worker to get that memory
// back. Everything outside (the carriers, the helpers' commands and the
// home) is the page's, reached by messages (app/linux/protocol.ts).
//
// At start it loads /linux/linux.json (scripts/build-linux.mjs): Wasmer's
// packages (bash, coreutils, grep, sed, nano, less) as they are, and the
// app's own package with OpenSSH's and git's programs and files and the
// helper under the names the page gives; every file gzipped, unpacked here.

import { installBridge, type BridgeCarrier } from "./bridge.ts";
import type { FromWorker, SpawnSpec, StartOptions, ToWorker } from "./protocol.ts";

interface LinuxJson {
  sdk: string;
  webc: string[];
  modules: Record<string, string>;
  commands: Record<string, string>;
  files: string;
  fileBytes: Record<string, string>;
  env: Record<string, string>;
}

// The SDK's types, as far as this file uses them.
interface SdkProcess {
  stdin: { write(b: Uint8Array): Promise<void>; close(): Promise<void> } | null;
  stdout: AsyncIterable<Uint8Array> | null;
  stderr: AsyncIterable<Uint8Array> | null;
  wait(o: { check: false }): Promise<{ exitCode: number | null; reason: string }>;
  kill(): Promise<void>;
  resizeTerminal(cols: number, rows: number): void;
}
interface SdkSandbox {
  command(name: string, args: string[], o: { cwd?: string; env?: Record<string, string> }): { spawn(o: object): Promise<SdkProcess> };
  close(): Promise<void>;
}
interface SdkWasmer {
  packages: { loadMany(b: Uint8Array[]): Promise<unknown[]>; create(d: object): Promise<unknown> };
  sandboxes: { create(o: object): Promise<SdkSandbox> };
  close(): Promise<void>;
}

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

// The SDK's runtime workers send each call on a mounted path to the worker that started them (the
// SDK's host-filesystem.js): this worker. Each goes on to the page, which answers it (app/linux/home-fs.ts).
// Caught before the SDK's own handler sees it: it does not know these messages.
const NativeWorker = self.Worker;
self.Worker = class extends NativeWorker {
  constructor(url: string | URL, options?: WorkerOptions) {
    super(url, options);
    this.addEventListener("message", (e: MessageEvent) => {
      if (e.data?.type !== "wasmer-filesystem-rpc") return;
      e.stopImmediatePropagation();
      post(e.data);
    });
  }
};

let sandbox: SdkSandbox | null = null;
let wasmer: SdkWasmer | null = null;
const programs = new Map<number, SdkProcess>();
const carriers = new Map<number, { resolve(c: BridgeCarrier): void; reject(e: Error): void; data?: (b: Uint8Array) => void; end?: (r?: string) => void; early: Uint8Array[]; ended?: { reason?: string } }>();
let nextCarrier = 1;

async function gunzip(url: string): Promise<Uint8Array> {
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new Error(`${url}: ${r.status}`);
  return new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

/** Opens a carrier in the page. */
function openCarrier(host: string, port: number): Promise<BridgeCarrier> {
  const id = nextCarrier++;
  return new Promise((resolve, reject) => {
    carriers.set(id, { resolve, reject, early: [] });
    post({ t: "open", id, host, port });
  });
}

function carrierFor(id: number): BridgeCarrier {
  const entry = carriers.get(id)!;
  return {
    write: (b) => post({ t: "carrier-write", id, b }),
    close: () => {
      carriers.delete(id);
      post({ t: "carrier-close", id });
    },
    onData: (f) => {
      entry.data = f;
      for (const b of entry.early.splice(0)) f(b);
    },
    onEnd: (f) => {
      entry.end = f;
      if (entry.ended) {
        carriers.delete(id);
        f(entry.ended.reason);
      }
    },
  };
}

async function start(o: StartOptions): Promise<number> {
  const t0 = performance.now();
  const base = new URL(o.base, location.href).href;
  // Trusted Types: the SDK starts its own workers by URL, which the app's policy checks in this realm too.
  await import(new URL("../trusted-types.js", import.meta.url).href);
  const desc: LinuxJson = await (await fetch(new URL("linux.json", base))).json();
  const pkg = (name: string) => gunzip(new URL(`pkgs/${name}`, base).href);
  const sdk = await import(new URL("sdk/dist/index.js", base).href);
  const wisp = await import(new URL("sdk/dist/wisp-network.js", base).href);
  installBridge(wisp.WispNetworkBridge, openCarrier);
  wisp.installWispNetworkGlobals();
  const module = await WebAssembly.compile(await gunzip(new URL("sdk/pkg/wasmer_sdk_js_bg.wasm.gz", base).href) as BufferSource);
  wasmer = (await sdk.Wasmer.create({ wasm: module })) as SdkWasmer;

  const names = [...new Set([...Object.values(desc.modules), ...Object.values(desc.fileBytes)])];
  const [webc, blobs, texts] = await Promise.all([
    Promise.all(desc.webc.map(pkg)),
    Promise.all(names.map(pkg)).then((all) => new Map(names.map((n, i) => [n, all[i]!]))),
    pkg(desc.files).then((b) => JSON.parse(new TextDecoder().decode(b)) as Record<string, string>),
  ]);
  const loaded = await wasmer.packages.loadMany(webc);
  // OpenSSH's and git's programs in a package of the app's own: theirs mount their own /bin, which would hide bash's.
  const files: Record<string, string | Uint8Array> = { ...texts, "/etc/passwd": `${o.user}:x:0:0:${o.user}:${o.home}:/bin/bash\n` };
  for (const [path, name] of Object.entries(desc.fileBytes)) files[path] = blobs.get(name)!;
  const tools = await wasmer.packages.create({
    modules: Object.fromEntries(Object.entries(desc.modules).map(([m, name]) => [m, blobs.get(name)!])),
    commands: Object.fromEntries([...Object.entries(desc.commands), ...o.helpers.map((h) => [h, "helper"])].map(([c, m]) => [c, { module: m }])),
    entrypoint: "ssh",
    files,
  });
  sandbox = await wasmer.sandboxes.create({
    packages: [...loaded, tools],
    env: { HOME: o.home, USER: o.user, LOGNAME: o.user, ...desc.env, ...o.env },
    // "wisp" turns on the SDK's socket bridge, whose methods installBridge replaced: nothing goes to this URL.
    network: { mode: "wisp", url: "wss://in-app-linux.invalid/" },
    hostMounts: o.mounts,
  });
  // The SDK gives each program started here a file system of its own but /workspace and the mounts
  // (the home and /tmp): what a program writes elsewhere, its children see, other programs do not.
  return Math.round(performance.now() - t0);
}

/**
 * bash's arguments to go to `cwd`, then run `then` with `args` as its parameters. The SDK checks a
 * program's working folder before the page answers the mounts, so a folder in the home cannot be
 * given to it: every program starts at / and bash goes there first, as a login shell would cd.
 */
function inFolder(cwd: string, then: string[], args: string[]): string[] {
  return ["-c", `cd -- "$1" || exit 1; shift; ${then.join(" ")}`, "bash", cwd || "/", ...args];
}

async function spawn(id: number, spec: SpawnSpec): Promise<void> {
  if (!sandbox) throw new Error("the in-app Linux has not started");
  if (!spec.argv[0]) throw new Error("no program");
  // A program by its name as bash finds it on PATH: the SDK's own lookup refuses a name two packages
  // have (bash's package also has mkdir, among others).
  const proc = await sandbox.command("bash", inFolder(spec.cwd, ["exec", '"$@"'], spec.argv), { cwd: "/", env: spec.env }).spawn({ terminal: { columns: spec.cols, rows: spec.rows } });
  programs.set(id, proc);
  // A terminal shows both streams (bash writes its prompt and its echo to stderr).
  const pump = async (stream: AsyncIterable<Uint8Array> | null) => {
    if (!stream) return;
    for await (const chunk of stream) post({ t: "output", id, b: chunk });
  };
  const exited = proc.wait({ check: false });
  await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const out = await exited;
  programs.delete(id);
  post({ t: "exit", id, status: out.exitCode ?? (out.reason === "terminated" ? 137 : 1) });
}

/** A bash script with no terminal: the tests' way in. */
async function run(id: number, script: string, cwd: string): Promise<void> {
  if (!sandbox) throw new Error("the in-app Linux has not started");
  const proc = await sandbox.command("bash", inFolder(cwd, ["eval", '"$1"'], [script]), { cwd: "/" }).spawn({ stdin: "closed", stdout: "pipe", stderr: "pipe" });
  const read = async (stream: AsyncIterable<Uint8Array> | null) => {
    const d = new TextDecoder();
    let text = "";
    if (stream) for await (const chunk of stream) text += d.decode(chunk, { stream: true });
    return text + d.decode();
  };
  const [stdout, stderr, out] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.wait({ check: false })]);
  post({ t: "ran", id, stdout, stderr, code: out.exitCode ?? -1 });
}

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  switch (m.t) {
    case "start":
      start(m.opts).then(
        (ms) => post({ t: "started", ms }),
        (err) => post({ t: "start-failed", error: String((err as Error)?.message ?? err) }),
      );
      break;
    case "spawn":
      spawn(m.id, m.spec).catch((err) => post({ t: "spawn-failed", id: m.id, error: String((err as Error)?.message ?? err) }));
      break;
    case "input":
      void programs.get(m.id)?.stdin?.write(m.b);
      break;
    case "resize":
      programs.get(m.id)?.resizeTerminal(m.cols, m.rows);
      break;
    case "kill":
      void programs.get(m.id)?.kill();
      break;
    case "run":
      run(m.id, m.script, m.cwd).catch((err) => post({ t: "ran", id: m.id, stdout: "", stderr: String((err as Error)?.message ?? err), code: -1 }));
      break;
    case "opened": {
      const entry = carriers.get(m.id);
      entry?.resolve(carrierFor(m.id));
      break;
    }
    case "open-failed":
      carriers.get(m.id)?.reject(new Error(m.error));
      carriers.delete(m.id);
      break;
    case "carrier-data": {
      const entry = carriers.get(m.id);
      if (entry?.data) entry.data(m.b);
      else entry?.early.push(m.b);
      break;
    }
    case "carrier-end": {
      const entry = carriers.get(m.id);
      if (!entry) break;
      if (entry.end) {
        carriers.delete(m.id);
        entry.end(m.reason);
      } else entry.ended = { reason: m.reason };
      break;
    }
    case "close":
      void (async () => {
        for (const p of programs.values()) await p.kill().catch(() => {});
        await sandbox?.close().catch(() => {});
        await wasmer?.close().catch(() => {});
        post({ t: "closed" });
      })();
      break;
  }
};
