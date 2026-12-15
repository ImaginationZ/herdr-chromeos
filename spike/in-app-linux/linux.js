// The in-app Linux spike's SDK side (PLAN.md, *In-app Linux*): bash,
// coreutils and OpenSSH on @wasmer/sdk, in a dedicated worker
// (linux-worker.js, whose termination frees the runtime's memory), in the
// app's test page itself, or in a frame (frame.html), to compare
// (docs/spike-in-app-linux.md).
//
// - Sockets: the SDK's browser bridge (WispNetworkBridge) gets its methods
//   replaced, as spike-wasmer.md's host-sockets.js did, but each connection
//   goes through the app's own carrier opener (boot.ts's openCarrier: the
//   tailnet device, WireGuard tunnels, nc proxies, then Direct Sockets or the
//   test relay), so the in-app Linux reaches what the app's SSH reaches.
// - Helpers: herdr-helper (helper/src/main.rs) connects to 192.0.2.1:1; that
//   connection never leaves the page: it runs the Go side's command of the
//   helper's name (herdrSsh.shell, as a terminal of This computer would) and
//   carries its terminal both ways.
//
// The test build exposes the app's shell host and carrier opener as
// globalThis.herdrSpike (a one-line patch of the spike's copy of boot.js);
// appCalls below reaches them, or worker-host.js does for the worker.

import { Wasmer } from "./sdk/dist/index.js";
import { WispNetworkBridge, installWispNetworkGlobals } from "./sdk/dist/wisp-network.js";

const HELPER = "192.0.2.1:1";

/**
 * The app's two calls the in-app Linux needs: open a carrier (as the app's
 * SSH does) and run one of This computer's commands on a terminal. In the
 * page or a frame (frame.html) they are the app's objects, the parent page's
 * in a frame, with bytes made in that realm (Go's CopyBytesToGo and the
 * carriers check for its Uint8Array); in a worker (linux-worker.js), messages
 * to the page.
 */
let appCalls = (() => {
  const app = globalThis.parent ?? globalThis;
  const appBytes = (b) => new app.Uint8Array(b);
  return {
    async openCarrier(host, port) {
      const c = await app.herdrSpike.openCarrier(host, port);
      return { write: (b) => c.write(appBytes(b)), close: () => c.close(), onData: (f) => c.onData(f), onEnd: (f) => c.onEnd(f) };
    },
    shell({ argv, cols, rows, write, exit }) {
      const p = app.herdrSsh.shell({
        argv: app.Array.from(argv),
        env: app.Object.assign(new app.Object(), { TERM: "xterm-256color" }),
        cols,
        rows,
        write,
        exit,
        host: app.herdrSpike.host,
      });
      if (p.error) return { error: p.error };
      return { input: (b) => p.input(appBytes(b)), resize: (c, r) => p.resize(c, r), kill: () => p.kill() };
    },
  };
})();
export function setAppCalls(calls) {
  appCalls = calls;
}
const enc = new TextEncoder();
const dec = new TextDecoder();

export const stats = { carriers: [], helpers: [], refused: [] };

// ---- Sockets -------------------------------------------------------------

const states = new WeakMap();
function state(bridge) {
  let s = states.get(bridge);
  if (!s) states.set(bridge, (s = { socks: new Map(), names: new Map(), byName: new Map(), nextName: 1, nextId: 1, wake: () => true }));
  return s;
}
function emit(s, id, event) {
  if (!s.wake(id, event)) setTimeout(() => emit(s, id, event), 0);
}
function parsePeer(text) {
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(text);
  if (!m) throw new Error(`bad peer ${text}`);
  return { host: m[1], port: Number(m[2]) };
}
const isIp = (h) => /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":");

const P = WispNetworkBridge.prototype;
P.setWakeCallback = function (cb) {
  state(this).wake = cb;
};
// Names resolve where the carrier opens them (MagicDNS in the tailnet, the
// relay's own resolver): the guest gets a stand-in from 198.18.0.0/15, which
// no tailnet (100.64.0.0/10) or LAN uses, mapped back in connectTcp.
P.resolve = async function (host) {
  const h = host.replace(/^\[|\]$/g, "");
  if (isIp(h)) return [h];
  const s = state(this);
  const n = h.toLowerCase();
  let a = s.byName.get(n);
  if (!a) {
    const i = s.nextName++;
    a = `198.18.${(i >> 8) & 255}.${i & 255}`;
    s.byName.set(n, a);
    s.names.set(a, n);
  }
  return [a];
};
P.connectTcp = async function (_local, peerText) {
  const s = state(this);
  const { host, port } = parsePeer(peerText);
  const id = s.nextId++;
  const sock = { chunks: [], offset: 0, buffered: 0, ended: false, write: null, close: null };
  const push = (bytes) => {
    if (sock.ended) return;
    sock.chunks.push(bytes);
    sock.buffered += bytes.byteLength;
    emit(s, id, "readable");
  };
  const end = () => {
    if (sock.ended) return;
    sock.ended = true;
    emit(s, id, "close");
  };
  if (`${host}:${port}` === HELPER) {
    helperSession(sock, push, end);
  } else {
    const target = s.names.get(host) ?? host;
    let c;
    try {
      c = await appCalls.openCarrier(target, port);
    } catch (e) {
      stats.refused.push(`${target}:${port}: ${e?.message ?? e}`);
      throw e;
    }
    stats.carriers.push(`${target}:${port}`);
    c.onData((b) => push(new Uint8Array(b)));
    c.onEnd(() => end());
    sock.write = (b) => c.write(b);
    sock.close = () => c.close();
  }
  s.socks.set(id, sock);
  queueMicrotask(() => emit(s, id, "writable"));
  return { id, local: "0.0.0.0:0", peer: peerText };
};
P.socketRead = function (id, maximum) {
  const sock = state(this).socks.get(id);
  if (!sock) return null;
  if (sock.buffered === 0) return sock.ended ? null : undefined;
  const out = new Uint8Array(Math.min(maximum, sock.buffered));
  let n = 0;
  while (n < out.byteLength) {
    const c = sock.chunks[0];
    const k = Math.min(out.byteLength - n, c.byteLength - sock.offset);
    out.set(c.subarray(sock.offset, sock.offset + k), n);
    n += k;
    sock.offset += k;
    sock.buffered -= k;
    if (sock.offset === c.byteLength) {
      sock.chunks.shift();
      sock.offset = 0;
    }
  }
  return out;
};
P.socketWrite = function (id, bytes) {
  const sock = state(this).socks.get(id);
  if (!sock || sock.ended) throw new Error("socket closed");
  sock.write(Uint8Array.from(bytes));
  return bytes.byteLength;
};
P.socketFlush = function (id) {
  return !!state(this).socks.get(id) && !state(this).socks.get(id).ended;
};
P.socketClose = function (id) {
  const s = state(this);
  const sock = s.socks.get(id);
  if (!sock) return;
  sock.ended = true;
  sock.close?.();
  s.socks.delete(id);
};
P.socketReadable = function (id) {
  const sock = state(this).socks.get(id);
  if (!sock) return 0;
  return sock.buffered || (sock.ended ? 0 : -1);
};
P.socketWritable = function (id) {
  const sock = state(this).socks.get(id);
  return sock && !sock.ended ? 64 * 1024 : 0;
};
P.socketSetNoDelay = function () {};
P.socketSetKeepAlive = function () {};
P.socketRefresh = function (id) {
  const s = state(this);
  queueMicrotask(() => {
    const sock = s.socks.get(id);
    if (!sock) return;
    if (sock.buffered > 0) emit(s, id, "readable");
    if (sock.ended) emit(s, id, "close");
    else emit(s, id, "writable");
  });
};
P.close = function () {
  const s = state(this);
  for (const sock of s.socks.values()) sock.close?.();
  s.socks.clear();
  s.wake = () => true;
};

// ---- Helpers -------------------------------------------------------------

function frame(type, payload) {
  const b = new Uint8Array(5 + payload.byteLength);
  b[0] = type;
  new DataView(b.buffer).setUint32(1, payload.byteLength, true);
  b.set(payload, 5);
  return b;
}

/** A diagnostic alias for the spike: herdr-sh LINE runs `sh -c LINE` in This computer's shell. */
function goArgv(argv) {
  if (argv[0] === "herdr-sh") return ["sh", "-c", argv.slice(1).join(" ")];
  return argv;
}

function helperSession(sock, push, end) {
  let buf = new Uint8Array(0);
  let program = null;
  let done = false;
  const counts = { in: 0, out: 0, afterExit: 0 };
  // The helper closes the connection once it has the exit frame; the page
  // never closes it first, so nothing the helper still writes fails.
  const finish = (status) => {
    if (done) return;
    done = true;
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, status, true);
    push(frame(4, b));
  };
  sock.close = () => {
    if (!done) program?.kill();
    done = true;
  };
  sock.write = (bytes) => {
    if (done) {
      counts.afterExit += bytes.byteLength;
      return;
    }
    counts.in += bytes.byteLength;
    const joined = new Uint8Array(buf.byteLength + bytes.byteLength);
    joined.set(buf);
    joined.set(bytes, buf.byteLength);
    buf = joined;
    while (buf.byteLength >= 5) {
      const len = new DataView(buf.buffer, buf.byteOffset).getUint32(1, true);
      if (buf.byteLength < 5 + len) break;
      const type = buf[0];
      const body = buf.slice(5, 5 + len);
      buf = buf.slice(5 + len);
      const dv = new DataView(body.buffer);
      if (type === 0) {
        const cols = dv.getUint16(0, true);
        const rows = dv.getUint16(2, true);
        const flags = body[4];
        const argv = dec.decode(body.subarray(5)).split("\0").slice(0, -1);
        const go = goArgv(argv);
        const t0 = performance.now();
        const started = appCalls.shell({
          argv: go,
          cols,
          rows,
          write: (out) => {
            counts.out += out.length;
            push(frame(1, new Uint8Array(out)));
          },
          exit: (status) => {
            stats.helpers.push({ argv, cols, rows, flags, status, ms: Math.round(performance.now() - t0), counts });
            finish(status);
          },
        });
        if (started.error) {
          push(frame(1, enc.encode(`${argv[0]}: ${started.error}\r\n`)));
          stats.helpers.push({ argv, error: started.error });
          finish(127);
        } else program = started;
      } else if (type === 1) program?.input(body);
      else if (type === 2) program?.resize(dv.getUint16(0, true), dv.getUint16(2, true));
      // type 3, the end of input: This computer's shell has no call for it yet.
    }
  };
}

// ---- The in-app Linux ----------------------------------------------------

export { Wasmer };
export async function fetchBytes(path) {
  const r = await fetch(new URL(path, import.meta.url));
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/**
 * A sandbox with bash, coreutils, the app's own package (ssh, the helpers,
 * /etc/passwd) and any extra packages (paths of .webc files under pkgs/).
 */
export async function sandboxWith({ files = {}, cache, extra = [], home = "/workspace", env = {} } = {}) {
  installWispNetworkGlobals();
  const wasmer = await Wasmer.create(cache === undefined ? {} : { cache });
  const loaded = await wasmer.packages.loadMany(
    await Promise.all(["pkgs/bash.webc", "pkgs/coreutils.webc", ...extra].map(fetchBytes)),
  );
  // OpenSSH's package mounts its own /bin, which hides bash's and coreutils'
  // (a package's directories replace, not merge): its ssh module goes into a
  // package of ours instead, with the helpers and /etc/passwd.
  const [sshBytes, helperBytes] = await Promise.all(["pkgs/ssh.wasm", "pkgs/herdr-helper.wasm"].map(fetchBytes));
  const names = ["tailscale", "hc", "wg", "wg-quick", "xray", "nc", "herdr-sh"];
  const tools = await wasmer.packages.create({
    modules: { ssh: sshBytes, helper: helperBytes },
    commands: { ssh: { module: "ssh" }, ...Object.fromEntries(names.map((n) => [n, { module: "helper" }])) },
    entrypoint: "ssh",
    files: { "/etc/passwd": `root:x:0:0:root:${home}:/bin/bash\n` },
  });
  const sandbox = await wasmer.sandboxes.create({
    packages: [...loaded, tools],
    files,
    env: { HOME: home, TERM: "xterm-256color", PS1: "linux$ ", USER: "root", ...env },
    network: { mode: "wisp", url: "wss://in-app-linux.invalid/" },
  });
  return { wasmer, sandbox };
}

/**
 * Runs a bash script with no terminal: its stdout, stderr and exit status.
 * onChunk(text) sees the output as it comes (stderr folded in).
 */
export async function runScript(sandbox, script, { cwd = "/workspace", onChunk } = {}) {
  const proc = await sandbox.command("bash", ["-c", script], { cwd }).spawn({ stdin: "closed", stdout: "pipe", stderr: "pipe" });
  const read = async (stream) => {
    const d = new TextDecoder();
    let text = "";
    for await (const chunk of stream) {
      const t = d.decode(chunk, { stream: true });
      text += t;
      onChunk?.(t);
    }
    return text;
  };
  const [stdout, stderr, out] = await Promise.all([read(proc.stdout), read(proc.stderr), proc.wait({ check: false })]);
  return { stdout, stderr, code: out.exitCode, reason: out.reason };
}

/** A started in-app Linux with one bash on a terminal; its screen is kept as text. */
export async function start({ cols = 100, rows = 30, files = {}, cache, onOutput, extra = [] } = {}) {
  const t0 = performance.now();
  const { wasmer, sandbox } = await sandboxWith({ files, cache, extra });
  const tSdk = t0;
  const proc = await sandbox.command("bash", ["-i"], { cwd: "/workspace" }).spawn({ terminal: { columns: cols, rows } });
  let screen = "";
  let firstOutput = 0;
  // bash writes its prompt and its echo to stderr: the terminal shows both streams.
  for (const stream of [proc.stdout, proc.stderr]) {
    const d = new TextDecoder();
    void (async () => {
      for await (const chunk of stream) {
        if (!firstOutput) firstOutput = performance.now();
        const text = d.decode(chunk, { stream: true });
        screen += text;
        onOutput?.(text);
      }
    })();
  }
  const exited = proc.wait({ check: false }).then((o) => o);
  return {
    timings: { sdk: Math.round(tSdk - t0), started: Math.round(performance.now() - t0), firstOutput: () => (firstOutput ? Math.round(firstOutput - t0) : 0) },
    type: (text) => proc.stdin.write(text),
    screen: () => screen,
    clear: () => {
      screen = "";
    },
    resize: (c, r) => proc.resizeTerminal(c, r),
    sandbox,
    exited,
    async close() {
      await proc.kill().catch(() => {});
      await sandbox.close();
      await wasmer.close();
    },
  };
}
