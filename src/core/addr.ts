// Port of herdr-core crates/herdr-core/src/addr.rs, with the terminal-id
// helpers of terminals.rs:169-209, at 0b968a2f4218 (hc 0.1.23).
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.
//
// Terminal addresses: `t7` or `reviewer` is local, `box/t7` lives on core `box`.

import { RpcError, q } from "./rpc.ts";

/** After `t` and a first digit 1-9, ids count in these 30: no vowels, no `l`. */
const SYMBOLS = "0123456789bcdfghjkmnpqrstvwxyz";

/** Counter `n` (from 1) as written: t1..t9, t10..t9z, t100..t9zz, ... */
export function address(n: number): string {
  let rest = n - 1;
  let size = 9;
  let len = 0;
  while (rest >= size) {
    rest -= size;
    size *= 30;
    len++;
  }
  const tail: string[] = new Array(len);
  for (let i = len - 1; i >= 0; i--) {
    tail[i] = SYMBOLS[rest % 30]!;
    rest = Math.floor(rest / 30);
  }
  return `t${rest + 1}${tail.join("")}`;
}

export function idShaped(local: string): boolean {
  if (!local.startsWith("t")) return false;
  const rest = local.slice(1);
  return /^[1-9]/.test(rest) && [...rest].every((c) => SYMBOLS.includes(c));
}

export function parseId(local: string): number | undefined {
  if (!idShaped(local)) return undefined;
  const symbols = [...local.slice(1)].map((c) => SYMBOLS.indexOf(c));
  let rest = symbols[0]! - 1;
  let before = 0;
  let size = 9;
  for (const v of symbols.slice(1)) {
    rest = rest * 30 + v;
    before += size;
    size *= 30;
    if (before + rest + 1 > 0xffffffff) return undefined;
  }
  const id = before + rest + 1;
  return id <= 0xffffffff ? id : undefined;
}

/** Terminal, machine and session names: typed anywhere without quoting. */
export function checkName(name: string): void {
  const allowed = /^[a-z0-9\-_.]*$/.test(name);
  const starts = /^[a-z0-9]/.test(name);
  if (!starts || name.length > 32 || !allowed || idShaped(name)) {
    throw RpcError.invalidParams(
      `bad name ${q(name)}: use 1-32 of a-z 0-9 - _ . starting with a letter or digit, not shaped like an id (t7)`,
    );
  }
}

export function validName(name: string): boolean {
  try {
    checkName(name);
    return true;
  } catch {
    return false;
  }
}

/** Something a machine calls itself (its hostname) as a valid name. */
export function cleanName(raw: string): string {
  const lower = [...raw.replace(/[A-Z]/g, (c) => c.toLowerCase())].map((c) => (/^[a-z0-9\-_.]$/.test(c) ? c : "-")).join("");
  const name = [...lower.replace(/^[^a-z0-9]+/, "")].slice(0, 32).join("");
  return validName(name) ? name : "local";
}

/** Returns the local part (id or name) of `address` if it names this core. */
export function local(address: string, coreId: string, coreName: string): string {
  const i = address.indexOf("/");
  const machine = i < 0 ? undefined : address.slice(0, i);
  const rest = i < 0 ? address : address.slice(i + 1);
  if (rest === "" || rest.includes("/") || machine === "") {
    throw RpcError.invalidParams(`bad terminal address ${q(address)}`);
  }
  if (machine !== undefined && machine !== coreId && machine !== coreName) {
    throw RpcError.new("machine_unknown", `unknown machine ${q(machine)}`, "this core only runs local terminals; use an address like t7");
  }
  return rest;
}

/** `split_once('/')`. */
export function splitOnce(s: string, sep = "/"): [string, string] | undefined {
  const i = s.indexOf(sep);
  return i < 0 ? undefined : [s.slice(0, i), s.slice(i + sep.length)];
}
