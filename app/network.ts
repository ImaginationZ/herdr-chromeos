// Settings > Network (docs/herdr-parity.md, deviation 17, proposed): a page
// of the Settings frame for the network components this build has
// (scripts/variants.mjs), Tailscale, WireGuard and Xray, each a group of its
// own; a build with none has no page. Each group reads and drives the same
// device, tunnels and service as This computer's `tailscale`, `wg-quick`,
// `wg` and `xray` (herdrSsh.tailnet, .wireguard and .xray: go/wasm), so the
// page and the terminal always agree. Nothing here parses a command's
// output.
//
// What stays off the screen: a WireGuard private key goes from Go's
// `wg genkey` into its file and never to the frame; Xray's log lines lose
// their user IDs and emails; no key, UUID or auth key is shown back.
// An imported file is checked as `wg-quick up` or `xray test` would read it
// before it is written, and one that would replace a file asks first.

import { HOME, type AppHome } from "./home.ts";

/** What herdrSsh.tailnet answers to the page (go/wasm/tailnet.go). */
interface TailnetModule {
  status(): Promise<{ state: string; authURL: string; self: { name: string; dns: string; ips: string[] }; peers: number; online: number }>;
  up(o: { authKey?: string; loginServer?: string }, browse: (url: string) => void): Promise<"running" | "cancelled">;
  cancelUp(): void;
  down(): Promise<void>;
  logout(): Promise<void>;
}

/** herdrSsh.wireguard (go/wasm/wireguard.go). */
interface WireguardModule {
  status(): Promise<Array<{ name: string; path: string; addresses: string[]; dns: string[]; peers: Array<{ endpoint: string; allowedIPs: string[]; lastHandshake: number; rx: number; tx: number }> }>>;
  up(name: string, path: string, text: string): Promise<{ warnings: string[] }>;
  down(name: string): Promise<void>;
  parse(text: string): Promise<{ warnings: string[] }>;
  genkey(): Promise<{ privateKey: string; publicKey: string }>;
}

/** herdrSsh.xray (go/wasm/xray.go). */
interface XrayModule {
  status(): Promise<{ running: boolean; config: string; since: number; kept: string; inbounds: Array<{ tag: string; protocol: string; address: string; listener: string }>; warnings: string[] }>;
  up(path: string, text: string): Promise<unknown>;
  down(): Promise<void>;
  check(text: string): Promise<{ warnings: string[] }>;
  log(n: number): string[];
}

export interface NetworkModules {
  tailnet?: TailnetModule;
  wireguard?: WireguardModule;
  xray?: XrayModule;
}

/** The modules this build's herdr-ssh.wasm has: undefined for a network component it lacks. */
export function wasmModules(): NetworkModules {
  const all = (globalThis as { herdrSsh?: Record<string, unknown> }).herdrSsh ?? {};
  const pick = <T>(k: string) => (typeof all[k] === "object" && all[k] !== null && typeof (all[k] as { status?: unknown }).status === "function" ? (all[k] as T) : undefined);
  return { tailnet: pick<TailnetModule>("tailnet"), wireguard: pick<WireguardModule>("wireguard"), xray: pick<XrayModule>("xray") };
}

/** A file picked in ChromeOS's picker: its name and text; null when dismissed. */
export type PickFile = (kind: "wireguard" | "xray") => Promise<{ name: string; text: string } | null>;

export const WIREGUARD_DIR = `${HOME}/.config/wireguard`;
export const XRAY_CONFIG = `${HOME}/.config/xray/config.json`;
/** How many of Xray's log lines the page shows. */
export const LOG_LINES = 8;

/** wg-quick's rule for an interface name (go/wgquick ValidName). */
export const validName = (name: string) => /^[a-zA-Z0-9_=+.-]{1,15}$/.test(name);

/** A path of the home as the shell shows it: `~/…`. */
export const shown = (path: string) => (path === HOME ? "~" : path.startsWith(`${HOME}/`) ? `~${path.slice(HOME.length)}` : path);

/** wg's pretty_time: "1 minute, 5 seconds" (go/shell/wg.go wgDuration). */
export function duration(secs: number): string {
  const parts: string[] = [];
  for (const [n, name] of [[365 * 24 * 3600, "year"], [24 * 3600, "day"], [3600, "hour"], [60, "minute"], [1, "second"]] as const) {
    const v = Math.floor(secs / n);
    if (v > 0) {
      secs -= v * n;
      parts.push(`${v} ${name}${v === 1 ? "" : "s"}`);
    }
  }
  return parts.join(", ");
}

/** wg's "latest handshake": "Now", or the time since followed by "ago"; null for none yet. */
export function handshake(at: number, now: number): string | null {
  if (!at) return null;
  const d = Math.floor(now / 1000) - Math.floor(at / 1000);
  return d <= 0 ? "Now" : `${duration(d)} ago`;
}

/** What ChromeOS's manual proxy setting takes for an inbound that listens for it (docs/xray.md, *ChromeOS's proxy*); null for none. */
export function chromeosProxy(inbound: { protocol: string; address: string; listener: string }): string | null {
  if (inbound.listener !== "listening") return null;
  const port = /:(\d+)$/.exec(inbound.address)?.[1];
  if (!port) return null;
  if (inbound.protocol === "socks") return `SOCKS host 127.0.0.1, port ${port}`;
  if (inbound.protocol === "http") return `HTTP proxy 127.0.0.1, port ${port}, the same proxy for all protocols`;
  return null;
}

/** A log line with its private values out: user IDs (UUIDs) and emails. */
export function redact(line: string): string {
  return line
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "(id hidden)")
    .replace(/\bemail: \S+/g, "email: (hidden)")
    .replace(/[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/g, "(email hidden)");
}

/**
 * A wg-quick file with `key` as its [Interface]'s PrivateKey: the line
 * replaced where there is one, else added under [Interface], else a new
 * [Interface] at the top. A file that is not there yet gets the keys wg-quick
 * reads, the others commented out for the person to fill in.
 */
export function withPrivateKey(text: string | null, key: string): string {
  if (text === null || !text.trim()) {
    return [
      "[Interface]",
      `PrivateKey = ${key}`,
      "# Address = 10.0.0.2/32",
      "# DNS = 10.0.0.1",
      "",
      "[Peer]",
      "# PublicKey = the peer's public key",
      "# Endpoint = host:51820",
      "# AllowedIPs = 10.0.0.0/24",
      "",
    ].join("\n");
  }
  const lines = text.split("\n");
  let section = "";
  let iface = -1;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i]!.replace(/#.*/, "").trim();
    const head = /^\[(.+)\]$/.exec(s);
    if (head) {
      section = head[1]!.trim().toLowerCase();
      if (section === "interface" && iface < 0) iface = i;
      continue;
    }
    if (section === "interface" && /^privatekey\s*=/i.test(s)) {
      lines[i] = `PrivateKey = ${key}`;
      return lines.join("\n");
    }
  }
  if (iface >= 0) {
    lines.splice(iface + 1, 0, `PrivateKey = ${key}`);
    return lines.join("\n");
  }
  return `[Interface]\nPrivateKey = ${key}\n\n${text}`;
}

const message = (e: unknown) => String((e as Error)?.message ?? e);

export interface NetworkOptions {
  home: AppHome;
  modules?: NetworkModules;
  pickFile: PickFile;
  /** Opens a link in the browser (Tailscale's login). */
  open(url: string): void;
  now?: () => number;
}

/** Settings > Network's side in the app, for src/herdr's `network` (deviation 17). */
export function networkIn(o: NetworkOptions) {
  const m = o.modules ?? wasmModules();
  const now = o.now ?? Date.now;
  const components = [...(m.tailnet ? ["tailscale"] : []), ...(m.wireguard ? ["wireguard"] : []), ...(m.xray ? ["xray"] : [])];
  // Tailscale's up runs until the device is in (a login may take minutes): its progress is the page's to show.
  const ts = { busy: false, url: "", error: null as string | null };
  // A picked file that would replace one: written only once the person says so.
  let pending: { kind: "wireguard" | "xray"; path: string; text: string } | null = null;

  const read = (path: string) => o.home.readTextFile(path);
  const write = async (path: string, text: string) => {
    for (;;) {
      const was = await read(path);
      try {
        await o.home.shellWrite(path, text, was);
        return;
      } catch (e) {
        if (!/changed outside/.test(message(e))) throw e;
      }
    }
  };
  const confPath = (name: string) => `${WIREGUARD_DIR}/${name}.conf`;
  const xrayPath = async () => (m.xray ? (await m.xray.status()).kept : "") || XRAY_CONFIG;

  async function tailscaleStatus() {
    const s = await m.tailnet!.status();
    return {
      state: s.state,
      name: s.self.name,
      dns: s.self.dns,
      ips: s.self.ips,
      peers: s.peers,
      online: s.online,
      loginURL: s.state === "Running" ? "" : s.authURL || ts.url,
      busy: ts.busy,
      error: ts.error,
    };
  }

  async function wireguardStatus() {
    const up = await m.wireguard!.status();
    const files = (await o.home.files())
      .filter((p) => p.startsWith(`${WIREGUARD_DIR}/`) && p.endsWith(".conf"))
      .map((p) => p.slice(WIREGUARD_DIR.length + 1, -".conf".length))
      .filter((n) => validName(n));
    const names = [...new Set([...files, ...up.map((t) => t.name)])].sort();
    const at = now();
    return {
      tunnels: names.map((name) => {
        const t = up.find((x) => x.name === name);
        return {
          name,
          file: shown(t?.path || confPath(name)),
          up: Boolean(t),
          addresses: t?.addresses ?? [],
          peers: (t?.peers ?? []).map((p) => ({ endpoint: p.endpoint, allowedIPs: p.allowedIPs, handshake: handshake(p.lastHandshake, at) })),
        };
      }),
      folder: shown(WIREGUARD_DIR),
    };
  }

  async function xrayStatus() {
    const s = await m.xray!.status();
    const path = s.config || s.kept || XRAY_CONFIG;
    return {
      running: s.running,
      config: shown(path),
      exists: (await read(path)) !== null,
      since: s.since,
      inbounds: s.inbounds.map((i) => ({ tag: i.tag, protocol: i.protocol, address: i.address || "(a port range)", listener: i.listener, chromeos: chromeosProxy(i) })),
      warnings: s.warnings,
      log: m.xray!.log(LOG_LINES).map(redact),
    };
  }

  async function pick(kind: "wireguard" | "xray") {
    const f = await o.pickFile(kind);
    if (!f) return null;
    let path: string;
    if (kind === "wireguard") {
      const name = f.name.replace(/\.conf$/, "");
      if (!f.name.endsWith(".conf") || !validName(name)) throw new Error(`${f.name}: a wg-quick file is NAME.conf, NAME 1 to 15 of a-z A-Z 0-9 _ = + . -`);
      await m.wireguard!.parse(f.text).catch((e) => Promise.reject(new Error(`${f.name}: ${message(e)}`)));
      path = confPath(name);
    } else {
      await m.xray!.check(f.text).catch((e) => Promise.reject(new Error(`${f.name}: ${message(e)}`)));
      path = XRAY_CONFIG;
    }
    const was = await read(path);
    if (was !== null && was !== f.text) {
      pending = { kind, path, text: f.text };
      return { file: shown(path), replaces: true, written: false };
    }
    await write(path, f.text);
    return { file: shown(path), replaces: false, written: true };
  }

  async function confirm(kind: "wireguard" | "xray", yes: boolean) {
    const p = pending;
    pending = null;
    if (!p || p.kind !== kind) throw new Error("Nothing to import: pick the file again.");
    if (yes) await write(p.path, p.text);
    return { file: shown(p.path), replaces: true, written: yes };
  }

  const actions: Record<string, Record<string, (a: Record<string, unknown>) => Promise<unknown>>> = {
    tailscale: {
      async up(a) {
        if (ts.busy) return null;
        ts.busy = true;
        ts.error = null;
        ts.url = "";
        const opts = { ...(typeof a.authKey === "string" && a.authKey ? { authKey: a.authKey } : {}), ...(typeof a.loginServer === "string" && a.loginServer ? { loginServer: a.loginServer } : {}) };
        void m.tailnet!.up(opts, (url) => (ts.url = url))
          .catch((e) => (ts.error = message(e)))
          .finally(() => {
            ts.busy = false;
            ts.url = "";
          });
        return null;
      },
      async cancel() {
        m.tailnet!.cancelUp();
        return null;
      },
      down: () => m.tailnet!.down().then(() => null),
      logout: () => m.tailnet!.logout().then(() => null),
      async open() {
        const s = await tailscaleStatus();
        if (!/^https?:\/\//.test(s.loginURL)) throw new Error("No login link right now.");
        o.open(s.loginURL);
        return null;
      },
    },
    wireguard: {
      async up(a) {
        const name = String(a.name ?? "");
        if (!validName(name)) throw new Error(`\`${name}' is not a valid interface name`);
        const path = confPath(name);
        const text = await read(path);
        if (text === null) throw new Error(`\`${shown(path)}' does not exist`);
        return m.wireguard!.up(name, path, text);
      },
      down: (a) => m.wireguard!.down(String(a.name ?? "")).then(() => null),
      import: () => pick("wireguard"),
      "import-confirm": () => confirm("wireguard", true),
      "import-cancel": () => confirm("wireguard", false),
      async "new-key"(a) {
        const name = String(a.name ?? "");
        if (!validName(name)) throw new Error(`\`${name}' is not a valid interface name: 1 to 15 of a-z A-Z 0-9 _ = + . -`);
        const path = confPath(name);
        const was = await read(path);
        if (was !== null && a.replace !== true) return { name, file: shown(path), exists: true, publicKey: null };
        const { privateKey, publicKey } = await m.wireguard!.genkey();
        await write(path, withPrivateKey(was, privateKey));
        return { name, file: shown(path), exists: was !== null, publicKey };
      },
    },
    xray: {
      async up() {
        const path = await xrayPath();
        const text = await read(path);
        if (text === null) throw new Error(`${shown(path)}: No such file or directory`);
        await m.xray!.up(path, text);
        return null;
      },
      down: () => m.xray!.down().then(() => null),
      import: () => pick("xray"),
      "import-confirm": () => confirm("xray", true),
      "import-cancel": () => confirm("xray", false),
    },
  };

  return {
    components,
    /** Each component's state now: one call per poll, cheap (Go's own status calls and the home's paths). */
    async status() {
      const out: Record<string, unknown> = {};
      const one = async (key: string, f: () => Promise<unknown>) => {
        try {
          out[key] = await f();
        } catch (e) {
          out[key] = { error: message(e) };
        }
      };
      await Promise.all([
        m.tailnet && one("tailscale", tailscaleStatus),
        m.wireguard && one("wireguard", wireguardStatus),
        m.xray && one("xray", xrayStatus),
      ]);
      return out;
    },
    async run(component: string, action: string, args: Record<string, unknown> = {}) {
      const f = components.includes(component) ? actions[component]?.[action] : undefined;
      if (!f) throw new Error(`No ${component} ${action} in this app.`);
      return f(args ?? {});
    },
  };
}

/** ChromeOS's file picker, for one wg-quick file or one Xray config. */
export async function pickFileInChromeOS(kind: "wireguard" | "xray"): Promise<{ name: string; text: string } | null> {
  const pick = Reflect.get(globalThis, "showOpenFilePicker") as ((o: object) => Promise<FileSystemFileHandle[]>) | undefined;
  if (!pick) throw new Error("This Chrome has no file picker (File System Access).");
  const types =
    kind === "wireguard"
      ? [{ description: "wg-quick file", accept: { "text/plain": [".conf"] } }]
      : [{ description: "Xray config", accept: { "application/json": [".json"] } }];
  try {
    const [handle] = await pick({ id: `herdr-${kind}`, types, excludeAcceptAllOption: false, multiple: false });
    if (!handle) return null;
    const file = await handle.getFile();
    if (file.size > 1024 * 1024) throw new Error(`${file.name}: larger than 1 MiB`);
    return { name: file.name, text: await file.text() };
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") return null;
    throw e;
  }
}
