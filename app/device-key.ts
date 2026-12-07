// This Chromebook's SSH key, as on a laptop (the owner, 2026-12-07): an
// ordinary OpenSSH key pair in the app's home, `~/.ssh/id_ed25519` and
// `~/.ssh/id_ed25519.pub`, made on first use and shown as one
// authorized_keys line for the owner to add on each machine. It travels with
// the home: an export carries it, an import in another install or variant
// brings it back (DESIGN.md, *Credentials*).
//
// Up to 0.6.0 the key was a non-extractable WebCrypto key in IndexedDB
// (store `keys`, `device-key`). Where one is there, it is the *older key*: it
// is offered after the file's key, so the machines that know only it keep
// working until `ssh-copy-id` adds the new line there, and it reads as
// `~/.ssh/id_ed25519_webcrypto` (a handle) and its `.pub`. Removing the
// handle forgets it. It is never made again, and no export carries it.

import type { KeySigner } from "../src/ssh/ssh.ts";
import type { AppHome } from "./home.ts";
import { KEYS, kv } from "./store.ts";

export const COMMENT = "herdr-chromeos";
export const KEY_FILE = "~/.ssh/id_ed25519";

/** The device key: its private file's bytes, for the app's SSH; its line and fingerprint. */
export interface DeviceKey {
  privateKey: Uint8Array;
  /** The authorized_keys line: `ssh-ed25519 <base64> <comment>`. */
  line: string;
  /** SHA256:<base64, no padding>, as `ssh-keygen -lf` prints it. */
  fingerprint: string;
}

/** The WebCrypto key 0.6.0 and before made: it signs, and nothing reads it. */
export interface OlderKey extends KeySigner {
  line: string;
  fingerprint: string;
}

/** Where the older key pair is kept; IndexedDB in the app, memory in tests. */
export interface KeyStore {
  get(): Promise<CryptoKeyPair | undefined>;
  put(pair: CryptoKeyPair): Promise<void>;
  remove(): Promise<void>;
}

const ID = "device-key";

/** The older key pair in IndexedDB (app/store.ts, store `keys`). */
export function indexedDbStore(): KeyStore {
  const keys = kv(KEYS);
  return {
    async get() {
      const value = await keys.get(ID);
      return isPair(value) ? value : undefined;
    },
    put: (pair) => keys.put(ID, pair),
    remove: () => keys.put(ID, undefined),
  };
}

function isPair(v: unknown): v is CryptoKeyPair {
  return typeof v === "object" && v !== null && Reflect.get(v, "privateKey") instanceof CryptoKey && Reflect.get(v, "publicKey") instanceof CryptoKey;
}

/** SSH's `string`: a big-endian uint32 length, then the bytes. */
function sshString(bytes: Uint8Array): Uint8Array {
  return concat(uint32(bytes.length), bytes);
}

function uint32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const text = (s: string) => new TextEncoder().encode(s);
const base64 = (b: Uint8Array): string => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
};

/** The wire-format ssh-ed25519 public key for a raw 32-byte Ed25519 key (RFC 8709). */
export function ed25519Wire(raw: Uint8Array): Uint8Array {
  return concat(sshString(text("ssh-ed25519")), sshString(raw));
}

async function fingerprintOf(wire: Uint8Array): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", wire as BufferSource));
  return `SHA256:${base64(sum).replace(/=+$/, "")}`;
}

/**
 * An unencrypted OpenSSH private key file (PROTOCOL.key: `openssh-key-v1`,
 * cipher and KDF `none`) for an Ed25519 seed and its public key, as
 * `ssh-keygen -t ed25519 -N ''` writes one.
 */
export function openSshPrivateKey(seed: Uint8Array, pub: Uint8Array, comment: string): string {
  const wire = ed25519Wire(pub);
  const check = crypto.getRandomValues(new Uint8Array(4));
  let priv = concat(check, check, sshString(text("ssh-ed25519")), sshString(pub), sshString(concat(seed, pub)), sshString(text(comment)));
  const pad = (8 - (priv.length % 8)) % 8;
  priv = concat(priv, Uint8Array.from({ length: pad }, (_, i) => i + 1));
  const body = concat(text("openssh-key-v1\0"), sshString(text("none")), sshString(text("none")), sshString(new Uint8Array()), uint32(1), sshString(wire), sshString(priv));
  const b64 = base64(body).replace(/.{1,70}/g, "$&\n");
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}-----END OPENSSH PRIVATE KEY-----\n`;
}

/** A new Ed25519 key pair: the private file's text and the public line. */
export async function newKeyPair(comment = COMMENT): Promise<{ privateText: string; line: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const seed = pkcs8.slice(pkcs8.length - 32); // PKCS #8 for Ed25519 ends with the 32-byte seed (RFC 8410)
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateText: openSshPrivateKey(seed, pub, comment), line: `ssh-ed25519 ${base64(ed25519Wire(pub))} ${comment}` };
}

/** The fingerprint of an authorized_keys line, or undefined if it is not one. */
export async function lineFingerprint(line: string): Promise<string | undefined> {
  const b64 = line.trim().split(/\s+/)[1];
  if (!b64) return undefined;
  try {
    return await fingerprintOf(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

/**
 * The device key in the home, made there on first use: `~/.ssh/id_ed25519`
 * and its `.pub`, as ssh-keygen leaves them. A home with a private file but
 * no `.pub` (one copied in by hand) gets no new key: its line is unknown, so
 * the line is empty until the `.pub` is there.
 */
export async function deviceKey(home: AppHome): Promise<DeviceKey> {
  let privateText = await home.readTextFile(KEY_FILE);
  if (privateText === null) {
    const made = await newKeyPair();
    // Only where there is none: a second window making one at the same time keeps the first.
    if (await home.createFile(KEY_FILE, made.privateText)) await home.createFile(`${KEY_FILE}.pub`, `${made.line}\n`);
    privateText = (await home.readTextFile(KEY_FILE)) ?? made.privateText;
    // Ask Chrome not to evict the home under storage pressure; best effort.
    await navigator.storage?.persist?.().catch(() => false);
  }
  const line = ((await home.readTextFile(`${KEY_FILE}.pub`)) ?? "").split("\n")[0]!.trim();
  return { privateKey: text(privateText), line, fingerprint: (await lineFingerprint(line)) ?? "" };
}

/** The older WebCrypto key, where 0.6.0 or before made one; never made now. */
export async function olderKey(store: KeyStore = indexedDbStore()): Promise<OlderKey | undefined> {
  const pair = await store.get();
  if (!pair) return undefined;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const publicKey = ed25519Wire(raw);
  const { privateKey } = pair;
  return {
    publicKey,
    line: `ssh-ed25519 ${base64(publicKey)} ${COMMENT}`,
    fingerprint: await fingerprintOf(publicKey),
    sign: async (data) => new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, data as BufferSource)),
  };
}
