// The license texts of the crates in rust/syntax's WebAssembly build, as
// herdr-app's THIRD-PARTY-NOTICES gives its own (cargo-about): each crate's
// name, version, license and repository, then its license files as the
// crate ships them. The bundle carries the result in licenses/
// (scripts/app-bundle.ts, `licenses`).
//
//   node scripts/rust-notices.mjs <out>

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(root, "rust/syntax");

export function rustNotices() {
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", "wasm32-unknown-unknown"], { cwd: crate, maxBuffer: 64 << 20 }).toString());
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  // The crates the build links: normal dependencies from the root, not dev or build ones.
  const seen = new Set();
  const stack = [meta.resolve.root];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null)) stack.push(d.pkg);
  }
  seen.delete(meta.resolve.root);
  const out = ["Crates in herdr-syntax.wasm (rust/syntax), with their licenses.", ""];
  for (const p of [...seen].map((id) => packages.get(id)).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = dirname(p.manifest_path);
    const files = readdirSync(dir).filter((f) => /^(LICEN[CS]E|COPYING|UNLICENSE|NOTICE)/i.test(f)).sort();
    if (!files.length) throw new Error(`${p.name} ${p.version} ships no license file in ${dir}`);
    out.push("-".repeat(72), `${p.name} ${p.version} (${p.license}) ${p.repository ?? ""}`.trimEnd(), "");
    for (const f of files) out.push(`${f}:`, "", readFileSync(join(dir, f), "utf8").trimEnd(), "");
  }
  return out.join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const to = process.argv[2];
  if (!to) throw new Error("usage: node scripts/rust-notices.mjs <out>");
  writeFileSync(to, rustNotices());
}
