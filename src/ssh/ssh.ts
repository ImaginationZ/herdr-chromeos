// The app's SSH layer: Go's golang.org/x/crypto/ssh in WebAssembly
// (go/wasm), over a TCP carrier the platform provides (Chrome's Direct
// Sockets in the IWA, node:net in tests). One SshMachine per target machine;
// each SshByteLink is one exec channel running `hc connect`.

import type { TcpCarrier } from "../carrier/carrier.ts";

export type { TcpCarrier };

export interface HostKeyInfo {
  /** host:port as configured; a key is bound to it. */
  address: string;
  type: string;
  /** SHA256:<base64>, as `ssh-keygen -l` prints it. */
  fingerprint: string;
  key: Uint8Array;
}

/** A key whose private half stays elsewhere (the older, non-extractable WebCrypto key): Go asks it for each signature. */
export interface KeySigner {
  /** The SSH wire-format public key (ssh-ed25519). */
  publicKey: Uint8Array;
  /** Signs `data` with Ed25519; resolves the 64-byte signature. */
  sign(data: Uint8Array): Promise<Uint8Array>;
}

export interface MachineOptions {
  carrier: TcpCarrier;
  address: string;
  user: string;
  /** An OpenSSH or PEM private key, offered first. */
  privateKey?: Uint8Array;
  passphrase?: Uint8Array;
  /** Keys held elsewhere (a WebCrypto key), offered after it in order. */
  signers?: KeySigner[];
  /** Resolve true to trust the key. Called once per connection. */
  checkHostKey(info: HostKeyInfo): Promise<boolean>;
  keepAliveMs?: number;
  timeoutMs?: number;
}

interface WasmExec {
  write(bytes: Uint8Array): boolean;
  closeWrite(): void;
  close(): void;
  stderr(): string;
}

/** A client the Go side made (This computer's shell logging in: go/shell, app/shell-host.ts). */
export interface WasmClient {
  exec(command: string, callbacks: { onData(bytes: Uint8Array): void; onClose(error: string | null, status: number): void }): Promise<WasmExec>;
  probe(timeoutMs?: number): Promise<void>;
  close(): void;
  done: Promise<string>;
}

interface WasmSession {
  feed(bytes: Uint8Array): void;
  ended(reason?: string): void;
  ready: Promise<WasmClient>;
}

interface HerdrSshGlobal {
  version: string;
  open(options: object): WasmSession;
}

declare global {
  // eslint-disable-next-line no-var
  var herdrSsh: HerdrSshGlobal | undefined;
  // eslint-disable-next-line no-var
  var Go: (new () => { importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void> }) | undefined;
}

let loading: Promise<HerdrSshGlobal> | undefined;

/**
 * Starts the WebAssembly module once. `wasm` is its bytes or a same-origin
 * URL (compiled with compileStreaming, which the IWA's 'wasm-unsafe-eval'
 * allows); a URL ending in .gz is gzipped and unpacked on the way. Go's
 * wasm_exec.js must already have defined globalThis.Go.
 */
export function loadSsh(wasm: BufferSource | URL | string): Promise<HerdrSshGlobal> {
  loading ??= (async () => {
    if (globalThis.herdrSsh) return globalThis.herdrSsh;
    const GoRuntime = globalThis.Go;
    if (!GoRuntime) throw new Error("wasm_exec.js is not loaded");
    const go = new GoRuntime();
    const module =
      typeof wasm === "string" || wasm instanceof URL
        ? await WebAssembly.compileStreaming(fetchWasm(wasm))
        : await WebAssembly.compile(wasm);
    const instance = await WebAssembly.instantiate(module, go.importObject);
    void go.run(instance);
    for (let i = 0; i < 100 && !globalThis.herdrSsh; i++) await new Promise((r) => setTimeout(r, 10));
    if (!globalThis.herdrSsh) throw new Error("the SSH module did not start");
    return globalThis.herdrSsh;
  })();
  return loading;
}

async function fetchWasm(url: URL | string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`${url}: ${response.status}`);
  if (!String(url).endsWith(".gz")) return response;
  const body = response.body.pipeThrough(new DecompressionStream("gzip"));
  return new Response(body, { headers: { "content-type": "application/wasm" } });
}

/** One authenticated SSH connection to a target machine. */
export class SshMachine {
  readonly address: string;
  readonly #client: WasmClient;
  readonly #carrier: TcpCarrier | undefined;
  readonly done: Promise<string>;

  private constructor(address: string, client: WasmClient, carrier: TcpCarrier | undefined) {
    this.address = address;
    this.#client = client;
    this.#carrier = carrier;
    this.done = client.done;
  }

  static async connect(options: MachineOptions): Promise<SshMachine> {
    const ssh = globalThis.herdrSsh;
    if (!ssh) throw new Error("call loadSsh first");
    const { carrier } = options;
    const session = ssh.open({
      address: options.address,
      user: options.user,
      privateKey: options.privateKey,
      passphrase: options.passphrase,
      signers: (options.signers ?? []).map((k) => ({ publicKey: k.publicKey, sign: (data: Uint8Array) => k.sign(data) })),
      keepAliveMs: options.keepAliveMs,
      timeoutMs: options.timeoutMs,
      write: (bytes: Uint8Array) => carrier.write(bytes),
      close: () => carrier.close(),
      checkHostKey: (info: HostKeyInfo) => options.checkHostKey(info),
    });
    carrier.onData((bytes) => session.feed(bytes));
    carrier.onEnd((reason) => session.ended(reason ?? ""));
    const client = await session.ready;
    return new SshMachine(options.address, client, carrier);
  }

  /** A connection made in Go (a login typed in This computer's shell); closing the client closes its carrier. */
  static adopt(address: string, client: WasmClient): SshMachine {
    return new SshMachine(address, client, undefined);
  }

  /** An exec channel; the target may force its own command. */
  exec(command: string, onData: (bytes: Uint8Array) => void, onClose: (error: string | null, status: number) => void): Promise<WasmExec> {
    return this.#client.exec(command, { onData, onClose });
  }

  /** One keepalive round trip: revalidate after wake or a network change. */
  probe(timeoutMs = 10_000): Promise<void> {
    return this.#client.probe(timeoutMs);
  }

  close(): void {
    this.#client.close();
    this.#carrier?.close();
  }
}
