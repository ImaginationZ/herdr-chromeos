// This Chromebook's SSH key, as Herdr's own apps do it: made in the app on
// first use, kept, and shown as one authorized_keys line for the owner to add
// on each machine. An Ed25519 key in WebCrypto, generated non-extractable and
// stored as a CryptoKey in IndexedDB (as Doriterm keeps its device key,
// apps/web/src/connection/device-key.ts): the page can sign with it but never
// read it, so it is in no file, log or clipboard. It has no backup: if the
// app's data is cleared, a new key is made and must be authorized again,
// and the old line removed on each machine.

import type { KeySigner } from "../src/ssh/ssh.ts";

export interface DeviceKey extends KeySigner {
  /** The authorized_keys line: `ssh-ed25519 <base64> <comment>`. */
  line: string;
  /** SHA256:<base64, no padding>, as `ssh-keygen -lf` prints it. */
  fingerprint: string;
}

/** Where the key pair is kept; IndexedDB in the app, memory in tests. */
export interface KeyStore {
  get(): Promise<CryptoKeyPair | undefined>;
  put(pair: CryptoKeyPair): Promise<void>;
}

export const COMMENT = "herdr-chromeos";
const DB = "herdr-chromeos";
const STORE = "keys";
const ID = "device-key";

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function indexedDbStore(): KeyStore {
  const open = () => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    return request(r);
  };
  return {
    async get() {
      const db = await open();
      try {
        const value: unknown = await request(db.transaction(STORE).objectStore(STORE).get(ID));
        return isPair(value) ? value : undefined;
      } finally {
        db.close();
      }
    },
    async put(pair) {
      const db = await open();
      try {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(pair, ID);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    },
  };
}

function isPair(v: unknown): v is CryptoKeyPair {
  return typeof v === "object" && v !== null && Reflect.get(v, "privateKey") instanceof CryptoKey && Reflect.get(v, "publicKey") instanceof CryptoKey;
}

/** SSH's `string`: a big-endian uint32 length, then the bytes. */
function sshString(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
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

const base64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b));

/** The wire-format ssh-ed25519 public key for a raw 32-byte Ed25519 key (RFC 8709). */
export function ed25519Wire(raw: Uint8Array): Uint8Array {
  return concat(sshString(new TextEncoder().encode("ssh-ed25519")), sshString(raw));
}

async function fingerprintOf(wire: Uint8Array): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", wire));
  return `SHA256:${base64(sum).replace(/=+$/, "")}`;
}

/** The device key, made and stored on first use. */
export async function deviceKey(store: KeyStore = indexedDbStore()): Promise<DeviceKey> {
  let pair = await store.get();
  if (!pair) {
    pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
    await store.put(pair);
    // Ask Chrome not to evict the key under storage pressure; best effort.
    await navigator.storage?.persist?.().catch(() => false);
  }
  const { privateKey } = pair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const publicKey = ed25519Wire(raw);
  return {
    publicKey,
    line: `ssh-ed25519 ${base64(publicKey)} ${COMMENT}`,
    fingerprint: await fingerprintOf(publicKey),
    sign: async (data) => new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, data)),
  };
}
