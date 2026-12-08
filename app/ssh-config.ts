// `~/.ssh/config` in the app's home, read as ssh reads it (ssh_config(5)),
// for the keywords the app's SSH uses: Host, Match all, Include, HostName,
// User, Port, IdentityFile and ProxyCommand (one form only: a proxy on the
// app's loopback, `nc -X 5 -x 127.0.0.1:PORT %h %p`). For each keyword the first value found wins,
// IdentityFile adds up, and a target's own user and port come before the
// file's. Other keywords are skipped, as `IgnoreUnknown *` would; a line ssh
// would refuse is skipped with a warning, so it never stops a connection.
// docs/ssh-home.md lists where this differs from OpenSSH.

import { defaultName } from "../src/core/machines.ts";
import { CHANGED_OUTSIDE, CONFIG, DEVICE_KEY, HOME, homePath, SSH_DIR, type AppHome } from "./home.ts";

/** What a target names before the config is read: `[user@]host`, `ssh://[user@]host[:port]`, or hc's `user@host:port`. */
export interface Target {
  user?: string;
  host: string;
  port?: number;
}

/** A target resolved: where to connect, as whom, and the alias the config was matched with. */
export interface Resolved {
  alias: string;
  host: string;
  port: number;
  user: string;
  identityFiles: string[];
  warnings: string[];
  /** The ProxyCommand, where there is one (not `none`). */
  proxy?: Proxy;
}

/**
 * A ProxyCommand of the one form the app takes, as OpenBSD netcat runs it on
 * a laptop: `nc -X 5 -x 127.0.0.1:PORT %h %p` (SOCKS5) or `nc -X connect -x
 * 127.0.0.1:PORT %h %p` (HTTP CONNECT). The app's SSH runs no program: it
 * does what nc would, to the app's own loopback, where the app's Xray
 * listens (go/proxydial). Every other ProxyCommand is an error to show.
 */
export interface Proxy {
  kind: "socks5" | "http";
  port: number;
}

/** The form the app takes, for the error a ProxyCommand of another form gets. */
export const PROXY_FORM = "`nc -X 5 -x 127.0.0.1:PORT %h %p` (or -X connect)";

/**
 * A ProxyCommand's words as the app takes them: a proxy; null for `none` and
 * for `tailscale nc %h %p` (the app's own tailnet device routes tailnet hosts
 * with no ProxyCommand, as before, and every other host directly); or
 * undefined for any other form.
 */
export function parseProxyCommand(args: string[]): Proxy | null | undefined {
  if (args.length === 1 && args[0]!.toLowerCase() === "none") return null;
  if (args.join(" ") === "tailscale nc %h %p") return null;
  if (args[0] !== "nc" || args.length !== 7 || args[5] !== "%h" || args[6] !== "%p") return undefined;
  let kind: Proxy["kind"] | undefined;
  let address: string | undefined;
  for (let i = 1; i < 5; i += 2) {
    const flag = args[i];
    const value = args[i + 1]!;
    if (flag === "-X" && kind === undefined) {
      kind = value === "5" ? "socks5" : value.toLowerCase() === "connect" ? "http" : undefined;
      if (kind === undefined) return undefined;
    } else if (flag === "-x" && address === undefined) address = value;
    else return undefined;
  }
  // nc's own default ports: 1080 for SOCKS, 3128 for CONNECT.
  const m = /^(127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?$/.exec(address ?? "");
  if (!kind || !m) return undefined;
  const port = m[2] !== undefined ? Number(m[2]) : kind === "socks5" ? 1080 : 3128;
  if (port < 1 || port > 65535) return undefined;
  return { kind, port };
}

const unreachable = (message: string) => Object.assign(new Error(message), { kind: "unreachable" });

/** Reads a file of the home; tests and Add machine pass one with a file changed. */
export type ReadFile = (path: string) => Promise<string | null>;

export function parseTarget(target: string): Target {
  const uri = target.startsWith("ssh://");
  const rest = uri ? target.slice(6).replace(/\/$/, "") : target;
  const at = rest.lastIndexOf("@");
  const user = at >= 0 ? rest.slice(0, at) : undefined;
  let host = at >= 0 ? rest.slice(at + 1) : rest;
  let port: number | undefined;
  const bracketed = /^\[([^\]]+)\](?::([0-9]+))?$/.exec(host);
  if (bracketed) {
    host = bracketed[1]!;
    if (bracketed[2] !== undefined) port = Number(bracketed[2]);
  } else {
    const m = /^([^:]+):([0-9]+)$/.exec(host);
    // A port after one colon: ssh's URI form, and hc's `user@host:port` (machines.rs:127-140).
    if (m && (uri || user !== undefined)) {
      host = m[1]!;
      port = Number(m[2]);
    }
  }
  if (host === "" || host.startsWith("-") || /[\s/@]/.test(host) || user === "" || /[\s:]/.test(user ?? ""))
    throw unreachable(`cannot reach ${target}: not an ssh target ([user@]host, or user@host:port)`);
  if (port !== undefined && (port < 1 || port > 65535)) throw unreachable(`cannot reach ${target}: bad port ${port}`);
  return { host, ...(user !== undefined ? { user } : {}), ...(port !== undefined ? { port } : {}) };
}

/** ssh's argv_split: words, with "…" and '…' quoting and \ escaping; a word starting with # ends the line. Undefined when a quote is open. */
export function words(s: string): string[] | undefined {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i]!)) i++;
    if (i >= s.length) break;
    if (s[i] === "#") break;
    let word = "";
    let quote: string | undefined;
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (quote) {
        if (c === "\\" && (s[i + 1] === quote || s[i + 1] === "\\")) word += s[++i];
        else if (c === quote) quote = undefined;
        else word += c;
      } else if (/\s/.test(c)) break;
      else if (c === '"' || c === "'") quote = c;
      else if (c === "\\" && i + 1 < s.length && /[\s"'\\]/.test(s[i + 1]!)) word += s[++i];
      else word += c;
    }
    if (quote) return undefined;
    out.push(word);
  }
  return out;
}

/** One line: its keyword (lowercased) and arguments; `Keyword value`, `Keyword=value` and `Keyword = value`. */
export function splitLine(line: string): { keyword: string; args: string[] } | undefined | "bad" {
  const m = /^\s*([^\s=#]+)\s*(?:=\s*|\s+|$)(.*)$/.exec(line);
  if (!m || /^\s*(#|$)/.test(line)) return undefined;
  const args = words(m[2]!);
  if (!args) return "bad";
  return { keyword: m[1]!.toLowerCase(), args };
}

/** ssh's match_pattern: `*` and `?`, nothing else special; case-insensitive here (docs/ssh-home.md). */
export function matchPattern(name: string, pattern: string): boolean {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "is").test(name);
}

/** A Host line's patterns: one matches and no `!pattern` does (readconf.c, `Host`). */
export function matchHost(name: string, patterns: string[]): boolean {
  let hit = false;
  for (const p of patterns) {
    if (p.startsWith("!")) {
      if (matchPattern(name, p.slice(1))) return false;
    } else if (matchPattern(name, p)) hit = true;
  }
  return hit;
}

/** A path as ssh expands it: `~` and `%d` are the home, `%%` is `%`; relative paths are under `base`. */
export function expandPath(p: string, base: string): string {
  let s = p.replace(/%(.)/g, (all, c: string) => (c === "d" ? HOME : c === "%" ? "%" : all));
  if (s === "~" || s.startsWith("~/")) s = `${HOME}${s.slice(1)}`;
  else if (!s.startsWith("/")) s = `${base}/${s}`;
  return homePath(s) ?? s;
}

/** Include's pattern over the home's files: `*`, `?` and `[…]` within one path segment, sorted as glob(3) sorts them. */
function globFiles(pattern: string, files: string[]): string[] {
  if (!/[*?[]/.test(pattern)) return files.includes(pattern) ? [pattern] : [];
  const re = pattern
    .split(/(\[[^\]]*\]|\*|\?)/)
    .map((part) => (part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.startsWith("[") && part.endsWith("]") ? part.replace(/^\[!/, "[^") : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  const r = new RegExp(`^${re}$`, "s");
  return files.filter((f) => r.test(f)).sort();
}

/** ssh stops at 16 nested Includes (READCONF_MAX_DEPTH). */
const MAX_DEPTH = 16;

interface Found {
  hostname?: string;
  user?: string;
  port?: number;
  identityFiles: string[];
  warnings: string[];
  /** The first ProxyCommand: a proxy, null for `none`, or where a line of another form is. */
  proxy?: Proxy | null | { other: string };
}

interface Source {
  read: ReadFile;
  files(): Promise<string[]>;
}

async function readConfig(src: Source, alias: string, path: string, found: Found, depth: number, active: boolean, neverMatch: boolean): Promise<void> {
  const text = await src.read(path);
  if (text === null) return;
  const where = (n: number) => `${path.replace(HOME, "~")}:${n}`;
  const lines = text.split(/\r?\n/);
  for (let n = 1; n <= lines.length; n++) {
    const parsed = splitLine(lines[n - 1]!);
    if (parsed === undefined) continue;
    if (parsed === "bad") {
      found.warnings.push(`${where(n)}: an unclosed quote, line skipped`);
      continue;
    }
    const { keyword, args } = parsed;
    switch (keyword) {
      case "host":
        active = !neverMatch && matchHost(alias, args);
        continue;
      case "match":
        if (args.length === 1 && args[0]!.toLowerCase() === "all") active = !neverMatch;
        else {
          active = false;
          found.warnings.push(`${where(n)}: only "Match all" is read here; this Match block is skipped`);
        }
        continue;
      case "include": {
        if (depth >= MAX_DEPTH) {
          found.warnings.push(`${where(n)}: Includes nested over ${MAX_DEPTH} deep, skipped`);
          continue;
        }
        const files = await src.files();
        for (const arg of args) {
          for (const file of globFiles(expandPath(arg, SSH_DIR), files)) {
            // An included file's Host lines end at its end; an Include in a block that does not match applies nothing.
            await readConfig(src, alias, file, found, depth + 1, active, neverMatch || !active);
          }
        }
        continue;
      }
    }
    if (!active) continue;
    const value = args[0];
    if (value === undefined) {
      found.warnings.push(`${where(n)}: ${keyword} without a value, skipped`);
      continue;
    }
    switch (keyword) {
      case "hostname":
        found.hostname ??= value.replace(/%([h%])/g, (_, c: string) => (c === "h" ? alias : "%"));
        break;
      case "user":
        found.user ??= value;
        break;
      case "port": {
        const port = /^[0-9]{1,5}$/.test(value) ? Number(value) : NaN;
        if (port >= 1 && port <= 65535) found.port ??= port;
        else found.warnings.push(`${where(n)}: bad port ${value}, skipped`);
        break;
      }
      case "identityfile":
        if (value.toLowerCase() !== "none") found.identityFiles.push(expandPath(value, HOME));
        break;
      case "proxycommand":
        if (found.proxy === undefined) {
          const p = parseProxyCommand(args);
          found.proxy = p === undefined ? { other: `${where(n)}: ProxyCommand ${args.join(" ")}` } : p;
        }
        break;
      default:
      // Not one the app's SSH uses: skipped, as `IgnoreUnknown *` would.
    }
  }
}

function source(home: AppHome, read?: ReadFile): Source {
  return { read: read ?? ((p) => home.readTextFile(p)), files: () => home.files() };
}

/**
 * How ssh would reach `target` with the home's config: the target's own user
 * and port first, then the first value for each keyword, then port 22. No
 * user anywhere is an error (the app has no local user name to fall back on),
 * and so is an IdentityFile other than the device key's.
 */
export async function resolveTarget(home: AppHome, target: string, read?: ReadFile): Promise<Resolved> {
  const t = parseTarget(target);
  const found: Found = { identityFiles: [], warnings: [] };
  await readConfig(source(home, read), t.host, CONFIG, found, 0, true, false);
  const user = t.user ?? found.user;
  if (!user) throw unreachable(`no user for ${t.host}: give it as user@${t.host}, or add a User to its Host in ~/.ssh/config`);
  const other = found.identityFiles.find((f) => f !== DEVICE_KEY);
  if (other) {
    throw unreachable(
      `~/.ssh/config gives ${t.host} IdentityFile ${other.replace(HOME, "~")}: the app's SSH signs only with this app's key, ~/.ssh/id_ed25519. Remove that IdentityFile, or name ~/.ssh/id_ed25519.`,
    );
  }
  if (found.proxy && "other" in found.proxy) {
    throw unreachable(
      `${found.proxy.other}: the app's SSH runs no program; the one ProxyCommand it takes is ${PROXY_FORM}, to a proxy of the app's Xray. Remove that ProxyCommand, or write it in that form.`,
    );
  }
  const proxy = found.proxy ? { proxy: found.proxy } : {};
  return { alias: t.host, host: found.hostname ?? t.host, port: t.port ?? found.port ?? 22, user, identityFiles: found.identityFiles, warnings: found.warnings, ...proxy };
}

/** A Host that names hosts, as Add machine lists them: its first name, its other names, and its HostName and User if given. */
export interface HostEntry {
  alias: string;
  aliases: string[];
  hostname: string | null;
  user: string | null;
}

/** The named Hosts (no patterns) of the config and its Includes, in order, as herdr-app's machine-add reads them. */
export async function configHosts(home: AppHome, read?: ReadFile): Promise<HostEntry[]> {
  const src = source(home, read);
  const hosts: HostEntry[] = [];
  const walk = async (path: string, depth: number): Promise<void> => {
    const text = await src.read(path);
    if (text === null) return;
    let cur: HostEntry | null = null;
    for (const line of text.split(/\r?\n/)) {
      const parsed = splitLine(line);
      if (!parsed || parsed === "bad") continue;
      const { keyword, args } = parsed;
      if (keyword === "host" || keyword === "match") {
        const names = keyword === "host" ? args.filter((h) => h && !/[*?!]/.test(h) && !hosts.some((x) => x.alias === h || x.aliases.includes(h))) : [];
        cur = names.length ? { alias: names[0]!, aliases: names.slice(1), hostname: null, user: null } : null;
        if (cur) hosts.push(cur);
      } else if (keyword === "include" && depth < MAX_DEPTH) {
        const files = await src.files();
        for (const arg of args) for (const f of globFiles(expandPath(arg, SSH_DIR), files)) await walk(f, depth + 1);
      } else if (cur && keyword === "hostname") cur.hostname ??= args[0] ?? null;
      else if (cur && keyword === "user") cur.user ??= args[0] ?? null;
    }
  };
  await walk(CONFIG, 0);
  return hosts;
}

/** A value as ssh_config takes it: quoted when it has a space, a quote or a #. */
const quoteValue = (v: string): string => (/[\s"'#\\]/.test(v) ? `"${v.replace(/(["\\])/g, "\\$1")}"` : v);

/** The Host block Add machine writes for a typed target; Port only off 22, unless `port` says so. */
export function hostBlock(alias: string, to: { host: string; port: number; user: string }, port = to.port !== 22): string {
  return [`Host ${quoteValue(alias)}`, `  HostName ${quoteValue(to.host)}`, `  User ${quoteValue(to.user)}`, ...(port ? [`  Port ${to.port}`] : []), ""].join("\n");
}

const same = (a: Pick<Resolved, "host" | "port" | "user">, b: Pick<Resolved, "host" | "port" | "user">) =>
  a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port && a.user === b.user;

/**
 * A `Host` for a typed `user@host[:port]`, so the machine is reached by its
 * alias from then on, as a Host picked from the list would be. The alias is
 * the name hc would give the machine (`default_name`); a Host of that name
 * that reaches the same user, host and port is used as it is, and one that
 * reaches another gets a `-2`, `-3` … alias instead: an existing Host is
 * never changed. `taken` says which names the in-app core has for other
 * machines. The block goes at the end of the file, or at its start when an
 * earlier block (a `Host *`) would give the alias other values; with a
 * `Port 22` too when such a block sets another port.
 * Resolves the alias.
 */
export async function addHost(home: AppHome, typed: { host: string; port: number; user: string }, taken: (name: string) => boolean = () => false): Promise<string> {
  const host = typed.host.includes(":") ? `[${typed.host}]` : typed.host;
  const target = `ssh://${typed.user}@${host}:${typed.port}`;
  const want = await resolveTarget(home, target);
  const named = new Map<string, Resolved | undefined>();
  for (const h of await configHosts(home)) {
    for (const name of [h.alias, ...h.aliases]) named.set(name, await resolveTarget(home, name).catch(() => undefined));
  }
  let reuse: string | undefined;
  const alias = defaultName(target, (name) => {
    if (taken(name)) return true;
    if (!named.has(name)) return false;
    const r = named.get(name);
    if (r && same(r, want)) {
      reuse = name;
      return false;
    }
    return true;
  });
  if (alias === undefined) throw unreachable(`can't make a name from ${target}`);
  if (reuse === alias) return alias;

  const current = await home.readTextFile(CONFIG);
  const text = current ?? "";
  const candidates = [hostBlock(alias, want), hostBlock(alias, want, true)].flatMap((block) =>
    text === "" ? [block] : [`${text}${text.endsWith("\n") ? "" : "\n"}\n${block}`, `${block}\n${text}`],
  );
  for (const next of candidates) {
    const r = await resolveTarget(home, alias, (p) => (homePath(p) === CONFIG ? Promise.resolve(next) : home.readTextFile(p)));
    if (!same(r, want)) continue;
    try {
      await home.writeTextFile(CONFIG, next, current);
    } catch (e) {
      // Another window wrote the file meanwhile: decide again on what it holds now.
      if (e instanceof Error && e.message === CHANGED_OUTSIDE) return addHost(home, typed, taken);
      throw e;
    }
    return alias;
  }
  throw unreachable(`~/.ssh/config would not reach ${typed.user}@${host}:${typed.port} as ${alias}: an earlier line sets it otherwise`);
}
