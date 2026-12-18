// Reads a webc file (Wasmer's package format, version 3) without Wasmer's
// tools: its atoms (the WebAssembly modules) and its volumes' files, so the
// build takes only the files the in-app Linux needs out of a package
// (scripts/build-linux.mjs). The layout is the webc crate's (webc 12.1,
// src/v3/tags.rs):
//
//   "\0webc" "003"
//   the index:  tag 2, length (u64 LE), CBOR (not read here)
//   then each:  tag (1 manifest, 3 atoms, 4 volume), SHA-256 (32),
//               length (u64 LE), body
//
// An atoms body is a header and data, each length-prefixed; a volume body is
// its name, header and data, each length-prefixed. A header is a tree from
// offset 0: a directory (tag 30, length, 3 timestamps, SHA-256, then entries
// of offset, SHA-256, name length, name), a file (tag 31, start and end in
// the data, SHA-256, 3 timestamps) or a symbolic link (tag 32, target length,
// target, SHA-256, 3 timestamps). Every file's SHA-256 is checked.

import { createHash } from "node:crypto";

const sha256 = (b) => createHash("sha256").update(b).digest();

function u64(b, at) {
  const v = b.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`webc: length ${v} too large`);
  return Number(v);
}

/** The tree of one header: path → { file: Buffer } or { link: target }, directories as "path/". */
function tree(header, data, what) {
  const out = new Map();
  const walk = (offset, path) => {
    const tag = header[offset];
    if (tag === 30) {
      const end = offset + 9 + u64(header, offset + 1);
      let at = offset + 9 + 24 + 32;
      if (path) out.set(`${path}/`, { dir: true });
      while (at < end) {
        const child = u64(header, at);
        const len = u64(header, at + 40);
        const name = header.subarray(at + 48, at + 48 + len).toString("utf8");
        if (!name || name.includes("/") || name === "." || name === "..") throw new Error(`webc: ${what}: bad name ${JSON.stringify(name)}`);
        at += 48 + len;
        if (child <= offset) throw new Error(`webc: ${what}: entry before its directory`);
        walk(child, path ? `${path}/${name}` : name);
      }
    } else if (tag === 31) {
      const start = u64(header, offset + 1);
      const stop = u64(header, offset + 9);
      const sum = header.subarray(offset + 17, offset + 49);
      const file = data.subarray(start, stop);
      if (!sha256(file).equals(sum)) throw new Error(`webc: ${what}: ${path}: checksum mismatch`);
      out.set(path, { file });
    } else if (tag === 32) {
      const len = u64(header, offset + 1);
      out.set(path, { link: header.subarray(offset + 9, offset + 9 + len).toString("utf8") });
    } else throw new Error(`webc: ${what}: unknown entry tag ${tag} at ${offset}`);
  };
  walk(0, "");
  return out;
}

function prefixed(b, at) {
  const len = u64(b, at);
  return [b.subarray(at + 8, at + 8 + len), at + 8 + len];
}

/**
 * Reads a webc: { manifest: Buffer (CBOR), atoms: Map name → Buffer,
 * volumes: Map volume name → Map path → { file } | { link } | { dir } }.
 */
export function readWebc(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.subarray(0, 8).toString("latin1") !== "\0webc003") throw new Error("webc: not a version 3 webc");
  if (b[8] !== 2) throw new Error("webc: no index after the header");
  let at = 9 + 8 + u64(b, 9);
  const result = { manifest: null, atoms: new Map(), volumes: new Map() };
  while (at < b.length) {
    const tag = b[at];
    const sum = b.subarray(at + 1, at + 33);
    const len = u64(b, at + 33);
    const body = b.subarray(at + 41, at + 41 + len);
    if (body.length !== len) throw new Error("webc: a section runs past the end");
    at += 41 + len;
    if (tag === 1) result.manifest = body;
    else if (tag === 3) {
      const [header, next] = prefixed(body, 0);
      const [data] = prefixed(body, next);
      for (const [name, e] of tree(header, data, "atoms")) if (e.file) result.atoms.set(name, e.file);
    } else if (tag === 4) {
      const [name, a] = prefixed(body, 0);
      const [header, c] = prefixed(body, a);
      const [data] = prefixed(body, c);
      result.volumes.set(name.toString("utf8"), tree(header, data, `volume ${name}`));
    } else throw new Error(`webc: unknown section tag ${tag}`);
    void sum; // A section's SHA-256 is not checked: the whole file is, by its pin, and each file by its own.
  }
  return result;
}

/**
 * Decodes CBOR (RFC 8949) as far as a webc manifest uses it: integers,
 * byte and text strings, arrays, maps, tags (their content), true, false,
 * null and floats. Byte strings come back as arrays of numbers, as serde's
 * JSON writes them.
 */
export function decodeCbor(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const arg = (info) => {
    if (info < 24) return info;
    const n = 1 << (info - 24);
    if (info > 27) throw new Error(`cbor: argument ${info} not handled`);
    const v = n === 1 ? b[at] : n === 2 ? b.readUInt16BE(at) : n === 4 ? b.readUInt32BE(at) : Number(b.readBigUInt64BE(at));
    at += n;
    return v;
  };
  const item = () => {
    const head = b[at++];
    const major = head >> 5;
    const info = head & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22 || info === 23) return null;
      if (info === 25) throw new Error("cbor: half floats not handled");
      if (info === 26) return (at += 4), b.readFloatBE(at - 4);
      if (info === 27) return (at += 8), b.readDoubleBE(at - 8);
      throw new Error(`cbor: simple value ${info} not handled`);
    }
    if (info === 31) throw new Error("cbor: indefinite lengths not handled");
    const n = arg(info);
    switch (major) {
      case 0: return n;
      case 1: return -1 - n;
      case 2: return [...b.subarray(at, (at += n))];
      case 3: return b.subarray(at, (at += n)).toString("utf8");
      case 4: return Array.from({ length: n }, item);
      case 5: { const o = {}; for (let i = 0; i < n; i++) { const k = item(); o[String(k)] = item(); } return o; }
      default: return item(); // 6: a tag, its content as it is
    }
  };
  const value = item();
  if (at !== b.length) throw new Error("cbor: bytes after the value");
  return value;
}
