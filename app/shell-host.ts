// What This computer's shell (go/shell, in the SSH module's WebAssembly)
// reaches outside itself, and the in-app core's `spawn` that starts it for
// each of This computer's terminals (docs/in-app-core.md, *This computer's
// terminals*). The shell's files are the app's home (app/home.ts); its `hc`
// is the in-app core; its `ssh` dials with the app's carrier, resolves with
// the app's ~/.ssh/config and checks ~/.ssh/known_hosts; a login it makes for
// `hc machine add` or `hc machine login` is handed to the machine's lines
// (app/machine.ts `adopt`). `shellExec` runs one command in it with no
// terminal, for the mods' exec on this computer (src/herdr `exec` without
// `on`).

import type { InAppCore, Program, ProgramIo, ProgramSpec, Spawn } from "../src/core/index.ts";
import type { HelperProgram, HelperSpec } from "./linux/helpers.ts";
import { deviceKey } from "./device-key.ts";
import type { HostKeyInfo, KeySigner, TcpCarrier, WasmClient } from "../src/ssh/ssh.ts";
import { INSTALLER, updateMachine } from "../src/herdr/hc-cli.ts";
import { aliasFor } from "./add.ts";
import type { AppHome } from "./home.ts";
import type { KnownHosts } from "./known-hosts.ts";
import type { SshLines } from "./machine.ts";
import { resolveTarget } from "./ssh-config.ts";

interface ShellStarted {
  input(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  end(): void;
  kill(): void;
}

interface ShellModule {
  shell?(options: object): ShellStarted | { error: string };
  helpers?: string[];
  exec?(options: object): Promise<{ code: number; stdout: Uint8Array; stderr: Uint8Array; timedOut: boolean }>;
}

export interface ShellHostOptions {
  core: () => InAppCore;
  lines: SshLines;
  home: AppHome;
  knownHosts: KnownHosts;
  /** The keys at this moment: the device key's file, then the older WebCrypto key (app/device-key.ts). */
  keys(): Promise<{ privateKey: Uint8Array; signers: KeySigner[] }>;
  openCarrier(host: string, port: number): Promise<TcpCarrier>;
}

type Reply = { result: unknown } | { error: { kind: string; message: string; hint: string } };

/** One call on a plain connection of the app's own, with hc's error as it is (its kind and hint). */
export async function rawCall(core: InAppCore, method: string, params: unknown): Promise<Reply> {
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
    if (reply.error) {
      const data = reply.error.data ?? {};
      return { error: { kind: String(data.kind ?? "internal"), message: String(reply.error.message), hint: String(data.hint ?? "") } };
    }
    return { result: reply.result };
  } finally {
    link.close();
  }
}

const failed = (e: unknown, kind = "internal"): Reply => {
  const err = e as { kind?: string | null; message?: string };
  // hc's own message, without the method a client puts in front.
  return { error: { kind: err?.kind ?? kind, message: String(err?.message ?? e).replace(/^[a-z]+\.[a-z_]+: /, ""), hint: "" } };
};

/** The host object go/wasm/shell.go reads. */
export function shellHost(opts: ShellHostOptions): object {
  const { home, knownHosts } = opts;
  const plain = {
    call: (method: string, params?: object) =>
      rawCall(opts.core(), method, params ?? {}).then((r) => {
        if ("error" in r) throw Object.assign(new Error(`${method}: ${r.error.message}`), { kind: r.error.kind });
        return r.result;
      }),
  };
  return {
    home: home.home,
    readFile: (path: string) => home.readTextFile(path),
    writeFile: (path: string, text: string, expected: string | null) => home.shellWrite(path, text, expected ?? null),
    async remove(path: string) {
      if (path.endsWith("/")) {
        await home.store.swap(path, "", undefined);
        return;
      }
      await home.shellWrite(path, null, await home.readTextFile(path));
    },
    files: () => home.entries(),
    mkdir: (path: string) => home.mkdir(path),
    async call(method: string, paramsJson: string): Promise<string> {
      let params: Record<string, unknown> = JSON.parse(paramsJson) ?? {};
      if (method === "machine.add" && typeof params.target === "string" && params.via === undefined) {
        // A typed user@host:port gets a Host in ~/.ssh/config, as Add machine writes one.
        try {
          const { alias, name } = await aliasFor(opts.core(), home, params.target, typeof params.name === "string" ? params.name : undefined);
          params = { ...params, target: alias, ...(name ? { name } : {}) };
        } catch (e) {
          return JSON.stringify(failed(e, "unreachable"));
        }
      }
      return JSON.stringify(await rawCall(opts.core(), method, params));
    },
    async updateMachine(name: string): Promise<string> {
      try {
        return JSON.stringify({ result: await updateMachine(plain, name) });
      } catch (e) {
        return JSON.stringify(failed(e));
      }
    },
    resolve: (target: string) => resolveTarget(home, target),
    openCarrier: (host: string, port: number) => opts.openCarrier(host, port),
    async knownHost(name: string, info: HostKeyInfo) {
      const known = await knownHosts.check(name, info);
      return known.status === "changed" ? { status: "changed", type: known.known.type, fingerprint: known.known.fingerprint } : { status: known.status };
    },
    addKnownHost: (name: string, info: HostKeyInfo) => knownHosts.add(name, info),
    // The keys and the device key's line, read when the shell needs them.
    async keys() {
      const k = await opts.keys();
      return { privateKey: k.privateKey, signers: k.signers.map((s) => ({ publicKey: s.publicKey, sign: (data: Uint8Array) => s.sign(data) })) };
    },
    async deviceKey() {
      const k = await deviceKey(home);
      return { line: k.line, fingerprint: k.fingerprint };
    },
    adopt: (address: string, client: WasmClient) => opts.lines.adopt(address, client),
    installer: INSTALLER,
  };
}

/** What exec resolves on this computer: as herdr-app's, with text output. */
export interface ShellExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * herdr-app's exec on this computer (no `on`): argv in the app's shell with
 * no terminal (go/shell/exec.go). Rejects for a program the shell lacks, as
 * herdr-core words a program that is not there.
 */
export function shellExec(host: () => object): (argv: string[], cwd: string | null, timeoutMs: number) => Promise<ShellExecResult> {
  return async (argv, cwd, timeoutMs) => {
    const ssh = globalThis.herdrSsh as unknown as ShellModule | undefined;
    if (!ssh?.exec) throw new Error("This computer's shell is not loaded");
    const r = await ssh.exec({ argv, cwd: cwd ?? "", timeout: timeoutMs, host: host() });
    const dec = new TextDecoder();
    return { code: r.code, stdout: dec.decode(r.stdout), stderr: dec.decode(r.stderr), timedOut: r.timedOut };
  };
}

/** The in-app core's `spawn`: This computer's shell for one terminal; throws for a program it lacks. */
export function shellSpawn(host: () => object): Spawn {
  return (spec: ProgramSpec, io: ProgramIo): Program => {
    const ssh = globalThis.herdrSsh as unknown as ShellModule | undefined;
    if (!ssh?.shell) throw new Error("This computer's shell is not loaded");
    const started = ssh.shell({
      argv: spec.argv,
      env: spec.env,
      cwd: spec.cwd,
      cols: spec.cols,
      rows: spec.rows,
      write: (bytes: Uint8Array) => io.output(bytes),
      exit: (status: number) => io.exit(status, null),
      host: host(),
    });
    if ("error" in started) throw new Error(started.error);
    return started;
  };
}

/**
 * The in-app Linux's helpers (app/linux/helpers.ts): the Go side's commands
 * they run, and how one runs, in This computer's shell with the streams
 * the helper has.
 */
export function shellHelpers(host: () => object): { names(): string[]; run(spec: HelperSpec): HelperProgram | { error: string } } {
  const ssh = () => globalThis.herdrSsh as unknown as ShellModule | undefined;
  return {
    names: () => [...(ssh()?.helpers ?? [])],
    run(spec) {
      const shell = ssh()?.shell;
      if (!shell) return { error: "This computer's shell is not loaded" };
      return shell({ ...spec, env: {}, host: host() });
    },
  };
}
