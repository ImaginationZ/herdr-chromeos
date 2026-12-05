// Shared test support: the WebAssembly SSH module in bun, a node:net carrier,
// and the testsshd fixture (go/cmd/testsshd) with an isolated hc core.

import { connect, type Socket } from "node:net";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadSsh, SshMachine, type TcpCarrier } from "../src/ssh/ssh.ts";

export const root = join(import.meta.dir, "..");

export async function loadWasm(): Promise<void> {
  if (!globalThis.Go) await import(join(root, "dist/wasm_exec.js"));
  await loadSsh(await readFile(join(root, "dist/herdr-ssh.wasm")));
}

/** A TcpCarrier on node:net, the stand-in for Direct Sockets. */
export function nodeCarrier(host: string, port: number): Promise<TcpCarrier & { socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, noDelay: true });
    const data: Array<(b: Uint8Array) => void> = [];
    const end: Array<(r?: string) => void> = [];
    let ended = false;
    const finish = (reason?: string) => {
      if (ended) return;
      ended = true;
      for (const l of end) l(reason);
    };
    socket.on("data", (b: Buffer) => {
      const bytes = new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice();
      for (const l of data) l(bytes);
    });
    socket.on("end", () => finish());
    socket.on("close", (hadError) => finish(hadError ? "socket error" : undefined));
    let connected = false;
    socket.on("error", (e) => (connected ? finish(e.message) : reject(e)));
    socket.once("connect", () => {
      connected = true;
      resolve({
        socket,
        write: (b) => void socket.write(b),
        close: () => socket.end(),
        onData: (l) => void data.push(l),
        onEnd: (l) => void end.push(l),
      });
    });
  });
}

export interface Fixture {
  address: string;
  fingerprint: string;
  key: Uint8Array;
  /** The client key's file (OpenSSH format, mode 600). */
  keyPath: string;
  /** testsshd's authorized_keys, read on each login. */
  authorizedKeys: string;
  /** The machine's scratch home (HOME there). */
  scratch: string;
  stop(): Promise<void>;
}

/** Starts testsshd; each exec runs `hc connect` against a fresh, isolated core. `flags`: testsshd's own (-sh, -password, -code). */
export async function startTestSshd(flags: string[] = []): Promise<Fixture> {
  const child = Bun.spawn([join(root, "dist/testsshd"), ...flags], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("testsshd exited before listening");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const info = JSON.parse(text.split("\n")[0]!) as { address: string; fingerprint: string; key: string; authorizedKeys: string; scratch: string };
  // A shell started there (a new space) finds a startup file, so zsh asks no first-use questions.
  await writeFile(join(info.scratch, ".zshrc"), "PS1='$ '\n");
  return {
    address: info.address,
    fingerprint: info.fingerprint,
    key: new Uint8Array(await readFile(info.key)),
    keyPath: info.key,
    authorizedKeys: info.authorizedKeys,
    scratch: info.scratch,
    async stop() {
      void child.stdin.end();
      await child.exited;
    },
  };
}

export async function machineFor(f: Fixture, opts: { trust?: (fp: string) => boolean; keepAliveMs?: number } = {}) {
  const [host, port] = splitAddress(f.address);
  const carrier = await nodeCarrier(host, port);
  const machine = await SshMachine.connect({
    carrier,
    address: f.address,
    user: "tester",
    privateKey: f.key,
    keepAliveMs: opts.keepAliveMs,
    checkHostKey: async (info) => (opts.trust ?? ((fp) => fp === f.fingerprint))(info.fingerprint),
  });
  return { machine, carrier };
}

export function splitAddress(address: string): [string, number] {
  const i = address.lastIndexOf(":");
  return [address.slice(0, i).replace(/^\[|\]$/g, ""), Number(address.slice(i + 1))];
}

export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms))]);
}
