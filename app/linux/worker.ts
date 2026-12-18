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
  /** Registry packages by name, for the SDK's lookups (see fetch below). */
  registry: Record<string, { version: string; sha256: string; file: string; size: number; manifest: string }>;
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

// Nothing but the app's own files by fetch. bash's package names wasmer/coreutils as a dependency,
// which the SDK looks up in Wasmer's registry although the same package is loaded here: the
// registry's two answers (the package's versions, then its webc) come from the pinned package
// (linux.json's registry, scripts/build-linux.mjs), and nothing else leaves the app.
let registry: { base: string; packages: LinuxJson["registry"] } | null = null;
const REGISTRY = "https://registry.wasmer.io/graphql";
const WEBC = /^https:\/\/cdn\.wasmer\.io\/webcimages\/([0-9a-f]{64})\.webc$/;
const nativeFetch = self.fetch.bind(self);
self.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  if (new URL(request.url).origin === location.origin) return nativeFetch(request);
  const refuse = () => Promise.reject(new TypeError(`the in-app Linux does not fetch ${request.url}`));
  if (!registry) return refuse();
  if (request.url === REGISTRY && request.method === "POST") {
    const asked = /getPackage\(name:\s*"([^"]+)"\)/.exec(JSON.parse(await request.text()).query ?? "")?.[1];
    const p = asked && Object.hasOwn(registry.packages, asked) ? registry.packages[asked]! : null;
    if (!p) return refuse();
    const [namespace, packageName] = asked!.split("/");
    const none = { piritaDownloadUrl: null, piritaSha256Hash: null, webcManifest: null, webcSize: null };
    const v3 = { piritaDownloadUrl: `https://cdn.wasmer.io/webcimages/${p.sha256}.webc`, piritaSha256Hash: p.sha256, webcManifest: p.manifest, webcSize: p.size };
    const data = { getPackage: { packageName, namespace, versions: [{ version: p.version, isArchived: false, v2: none, v3 }] }, info: { defaultFrontend: "https://wasmer.io" } };
    return Response.json({ data });
  }
  const sha = WEBC.exec(request.url)?.[1];
  const p = Object.values(registry.packages).find((x) => x.sha256 === sha);
  if (request.method === "GET" && p) return new Response(await gunzip(new URL(`pkgs/${p.file}`, registry.base).href) as BodyInit);
  return refuse();
};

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
/**
 * A terminal's size, held while its program starts: a resize before bash has its handlers, or while
 * it `exec`s a program (inFolder), ends it with status 27, WASI's EINTR (step 5's findings). The
 * size goes to the program at bash's first OSC 7 (/etc/bash.bashrc says it before the first
 * prompt), or 2 s after the first output for a program that says none; the last size then.
 */
const heldSizes = new Map<number, { cols: number; rows: number } | null>();
const HOLD_AFTER_OUTPUT_MS = 2000;
/** Input for a program the SDK is still starting. */
const starting = new Map<number, Uint8Array[]>();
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
  registry = { base, packages: desc.registry };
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

/** Whether bytes hold OSC 7's start (ESC ] 7 ;). */
function osc7(b: Uint8Array): boolean {
  for (let i = 0; i + 3 < b.length; i++) if (b[i] === 0x1b && b[i + 1] === 0x5d && b[i + 2] === 0x37 && b[i + 3] === 0x3b) return true;
  return false;
}

async function spawn(id: number, spec: SpawnSpec): Promise<void> {
  if (!sandbox) throw new Error("the in-app Linux has not started");
  if (!spec.argv[0]) throw new Error("no program");
  heldSizes.set(id, null);
  starting.set(id, []);
  // A program by its name as bash finds it on PATH: the SDK's own lookup refuses a name two packages
  // have (bash's package also has mkdir, among others).
  // A login shell (each of This computer's terminals) starts as it is, /etc/profile going to HERDR_CD:
  // no `exec` in between, which a resize would end.
  const login = spec.argv[0] === "bash" && ["-l", "-lc", "--login"].includes(spec.argv[1] ?? "");
  const args = login ? spec.argv.slice(1) : inFolder(spec.cwd, ["exec", '"$@"'], spec.argv);
  // HERDR_TTY: the terminal's id, which a helper names so the page gives its unread input back here.
  const env = { ...spec.env, HERDR_TTY: String(id), ...(login ? { HERDR_CD: spec.cwd || "/" } : {}) };
  const proc = await sandbox.command("bash", args, { cwd: "/", env }).spawn({ terminal: { columns: spec.cols, rows: spec.rows } });
  programs.set(id, proc);
  // What was typed while the SDK started it.
  for (const b of starting.get(id) ?? []) void proc.stdin?.write(b);
  starting.delete(id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    if (!heldSizes.has(id) || programs.get(id) !== proc) return;
    const size = heldSizes.get(id);
    heldSizes.delete(id);
    if (size) proc.resizeTerminal(size.cols, size.rows);
  };
  // A terminal shows both streams (bash writes its prompt and its echo to stderr).
  const pump = async (stream: AsyncIterable<Uint8Array> | null) => {
    if (!stream) return;
    for await (const chunk of stream) {
      if (heldSizes.has(id)) {
        if (osc7(chunk)) release();
        else if (!timer) timer = setTimeout(release, HOLD_AFTER_OUTPUT_MS);
      }
      post({ t: "output", id, b: onlcr(chunk) });
    }
  };
  // ONLCR, as a terminal's line discipline: a \n alone goes out as \r\n. The SDK's terminal leaves
  // it to the emulator (its own uses xterm.js's convertEol). One state for both streams, which
  // reach one terminal.
  let lastCr = false;
  const onlcr = (b: Uint8Array): Uint8Array => {
    let n = 0;
    for (let i = 0; i < b.length; i++) if (b[i] === 0x0a && !(i > 0 ? b[i - 1] === 0x0d : lastCr)) n++;
    const out = n === 0 ? b : new Uint8Array(b.length + n);
    if (n > 0) {
      for (let i = 0, j = 0; i < b.length; i++) {
        if (b[i] === 0x0a && !(i > 0 ? b[i - 1] === 0x0d : lastCr)) out[j++] = 0x0d;
        out[j++] = b[i]!;
      }
    }
    if (b.length) lastCr = b[b.length - 1] === 0x0d;
    return out;
  };
  const exited = proc.wait({ check: false });
  await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const out = await exited;
  clearTimeout(timer);
  programs.delete(id);
  heldSizes.delete(id);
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
      spawn(m.id, m.spec).catch((err) => (starting.delete(m.id), heldSizes.delete(m.id), post({ t: "spawn-failed", id: m.id, error: String((err as Error)?.message ?? err) })));
      break;
    case "input":
      if (starting.has(m.id)) starting.get(m.id)!.push(m.b);
      else void programs.get(m.id)?.stdin?.write(m.b);
      break;
    case "resize":
      if (heldSizes.has(m.id)) heldSizes.set(m.id, { cols: m.cols, rows: m.rows });
      else programs.get(m.id)?.resizeTerminal(m.cols, m.rows);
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
