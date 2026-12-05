// `~/.ssh/known_hosts` in the app's home, in OpenSSH's format (sshd(8),
// SSH_KNOWN_HOSTS FILE FORMAT): `[marker] hosts keytype base64-key [comment]`,
// hosts a comma-separated list of patterns (`*`, `?`, `!negated`) or one
// hashed name (`|1|salt|hash`, HMAC-SHA1). A name is the host for port 22
// and `[host]:port` otherwise, as ssh writes them. A key seen for the first
// time is asked in the page and written as a plain line; a known key for the
// name passes; any other key for it is refused (fail closed).
//
// The pins kept before this file (fingerprints only, app/store.ts and 0.3.0's
// localStorage) move in as comment lines ssh skips, `# herdr-chromeos-pin
// <name> <type> <fingerprint>`: they still decide here, and the first
// connection that presents the pinned key replaces its line with the key.

import type { HostKeyInfo } from "../src/ssh/ssh.ts";
import { KNOWN_HOSTS, type AppHome } from "./home.ts";
import type { Pin } from "./machine.ts";
import { matchPattern } from "./ssh-config.ts";

export const PIN_MARK = "# herdr-chromeos-pin";
const PIN_HEADER = [
  "# herdr-chromeos: host keys trusted before this file, kept by fingerprint;",
  "# each line below becomes the full key on the next connection to it.",
];

/** The name ssh looks a host up by: `host` on port 22, else `[host]:port`; lowercased. */
export function knownHostsName(host: string, port: number): string {
  const h = host.toLowerCase();
  return port === 22 ? h : `[${h}]:${port}`;
}

/** 0.3.0's and the core store's pin keys, `host:port` or `[v6]:port`, as known_hosts names. */
export function nameOfAddress(address: string): string | undefined {
  const m = /^(?:\[([^\]]+)\]|([^:[\]]+)):([0-9]{1,5})$/.exec(address);
  if (!m) return undefined;
  return knownHostsName(m[1] ?? m[2]!, Number(m[3]));
}

export type HostKeyCheck =
  | { status: "known" }
  | { status: "unknown" }
  | { status: "changed"; known: Pin }
  | { status: "revoked" };

interface Line {
  index: number;
  marker?: string;
  hosts: string;
  type: string;
  key: string;
  /** A pin from before this file: a fingerprint, no key. */
  pin?: boolean;
}

const base64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));
const unbase64 = (s: string): Uint8Array | undefined => {
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
};

export async function fingerprint(wire: Uint8Array): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", wire as BufferSource));
  return `SHA256:${base64(sum).replace(/=+$/, "")}`;
}

export function parseKnownHosts(text: string): Line[] {
  const out: Line[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line.startsWith(`${PIN_MARK} `)) {
      const [hosts, type, key] = line.slice(PIN_MARK.length).trim().split(/\s+/);
      if (hosts && type && key?.startsWith("SHA256:")) out.push({ index, hosts, type, key, pin: true });
      return;
    }
    if (line === "" || line.startsWith("#")) return;
    const fields = line.split(/\s+/);
    const marker = fields[0]!.startsWith("@") ? fields.shift() : undefined;
    const [hosts, type, key] = fields;
    if (!hosts || !type || !key) return;
    out.push({ index, ...(marker ? { marker } : {}), hosts, type, key });
  });
  return out;
}

/** ssh's match_hostname over a line's hosts field: hashed, or patterns where a `!pattern` that matches rules the line out. */
async function matchesName(hosts: string, name: string): Promise<boolean> {
  if (hosts.startsWith("|1|")) {
    const [, , salt, hash] = hosts.split("|");
    const key = salt ? unbase64(salt) : undefined;
    if (!key || !hash) return false;
    const hmac = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
    const sum = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(name)));
    return base64(sum) === hash;
  }
  let hit = false;
  for (const p of hosts.split(",")) {
    if (p.startsWith("!")) {
      if (matchPattern(name, p.slice(1))) return false;
    } else if (matchPattern(name, p)) hit = true;
  }
  return hit;
}

export class KnownHosts {
  constructor(readonly home: AppHome, readonly path = KNOWN_HOSTS) {}

  async #lines(name: string): Promise<Line[]> {
    const text = (await this.home.readTextFile(this.path)) ?? "";
    const out: Line[] = [];
    for (const l of parseKnownHosts(text)) if (await matchesName(l.hosts, name)) out.push(l);
    return out;
  }

  /** What the file says of `info` for `name`: a pin from before this file that it matches is replaced with the key. */
  async check(name: string, info: HostKeyInfo): Promise<HostKeyCheck> {
    const presented = base64(info.key);
    const lines = await this.#lines(name);
    if (lines.some((l) => l.marker === "@revoked" && l.key === presented)) return { status: "revoked" };
    // @cert-authority lines vouch for certificates, which the app's SSH does not take.
    const plain = lines.filter((l) => l.marker === undefined);
    if (plain.some((l) => !l.pin && l.type === info.type && l.key === presented)) return { status: "known" };
    if (plain.some((l) => l.pin && l.type === info.type && l.key === info.fingerprint)) {
      await this.#upgrade(name, info);
      return { status: "known" };
    }
    const other = plain[0];
    if (!other) return { status: "unknown" };
    const wire = other.pin ? undefined : unbase64(other.key);
    return { status: "changed", known: { type: other.type, fingerprint: other.pin ? other.key : wire ? await fingerprint(wire) : "(unreadable)" } };
  }

  /** Writes a key confirmed in the page, as ssh adds one: a plain line at the end. */
  async add(name: string, info: HostKeyInfo): Promise<void> {
    const line = `${name} ${info.type} ${base64(info.key)}`;
    await this.home.update(this.path, (text) => {
      const now = text ?? "";
      if (now.split(/\r?\n/).includes(line)) return undefined;
      return `${now}${now === "" || now.endsWith("\n") ? "" : "\n"}${line}\n`;
    });
  }

  /** A pin's line replaced with the key it pinned, in place. */
  async #upgrade(name: string, info: HostKeyInfo): Promise<void> {
    const pin = `${PIN_MARK} ${name} ${info.type} ${info.fingerprint}`;
    await this.home.update(this.path, (text) => {
      const lines = (text ?? "").split("\n");
      const at = lines.findIndex((l) => l.trim().split(/\s+/).join(" ") === pin);
      if (at < 0) return undefined;
      lines[at] = `${name} ${info.type} ${base64(info.key)}`;
      return lines.join("\n");
    });
  }

  /**
   * Moves pins from before this file in: each address no line names yet,
   * as a pin line. Resolves how many were written.
   */
  async migrate(pins: Record<string, Pin>): Promise<number> {
    const add: string[] = [];
    for (const [address, pin] of Object.entries(pins)) {
      const name = nameOfAddress(address);
      if (!name || !/^SHA256:\S+$/.test(pin.fingerprint) || !/^\S+$/.test(pin.type)) continue;
      if ((await this.#lines(name)).length > 0 || add.some((l) => l.split(" ")[2] === name)) continue;
      add.push(`${PIN_MARK} ${name} ${pin.type} ${pin.fingerprint}`);
    }
    if (add.length === 0) return 0;
    await this.home.update(this.path, (now) => {
      const base = now ?? "";
      return `${base}${base === "" || base.endsWith("\n") ? "" : "\n"}${[...PIN_HEADER, ...add].join("\n")}\n`;
    });
    return add.length;
  }
}
