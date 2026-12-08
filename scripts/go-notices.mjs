// The license texts of the Go modules in herdr-ssh.wasm (go/wasm: the SSH
// layer, This computer's shell and the tailnet device), as rust-notices.mjs
// gives the crates': each module's path and version, then its license files
// as the module ships them. The Go standard library's license is Go's own
// LICENSE. The bundle carries the result in licenses/ (scripts/app-bundle.ts,
// `licenses`). Only the modules of the components built in are listed.
//
//   node scripts/go-notices.mjs <out> [--with=<ids>]   (scripts/build-ssh.mjs runs it)

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { componentsArg, goTags } from "./variants.mjs";
import { MODULES } from "./patched-modules.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const go = join(root, "go");

export function goNotices(ids) {
  const run = (args, env = {}) => execFileSync("go", args, { cwd: go, env: { ...process.env, ...env }, maxBuffer: 64 << 20 }).toString();
  const tags = goTags(ids);
  // The packages the wasm links, with their modules: the same tags and target as scripts/build-ssh.mjs.
  const lines = run(["list", "-deps", "-tags", tags, "-f", "{{if .Module}}{{.Module.Path}}\t{{.Module.Version}}\t{{.Module.Dir}}{{end}}", "./wasm"], { GOOS: "js", GOARCH: "wasm" });
  const modules = new Map();
  for (const line of lines.split("\n").filter(Boolean)) {
    const [path, version, dir] = line.split("\t");
    if (path === "github.com/ImaginationZ/herdr-chromeos/go") continue; // this project: LICENSE
    modules.set(path, { path, version, dir });
  }
  const goroot = run(["env", "GOROOT"]).trim();
  const out = ["Go modules in herdr-ssh.wasm (go/wasm), with their licenses.", ""];
  out.push("-".repeat(72), `Go standard library ${run(["env", "GOVERSION"]).trim()} https://go.dev`, "", "LICENSE:", "", readFileSync(join(goroot, "LICENSE"), "utf8").trimEnd(), "");
  for (const m of [...modules.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const files = readdirSync(m.dir, { withFileTypes: true }).filter((f) => f.isFile() && /^(LICEN[CS]E|COPYING|UNLICENSE|NOTICE|PATENTS)/i.test(f.name)).map((f) => f.name).sort();
    if (!files.length) throw new Error(`${m.path} ${m.version} ships no license file in ${m.dir}`);
    // The modules built with patches of this project's (scripts/patched-modules.mjs).
    const p = MODULES.find((x) => x.path === m.path);
    const patched = p ? ` with this project's js/wasm patches (patches/${p.id})` : "";
    out.push("-".repeat(72), `${m.path} ${m.version}${patched}`, "");
    for (const f of files) out.push(`${f}:`, "", readFileSync(join(m.dir, f), "utf8").trimEnd(), "");
  }
  return out.join("\n");
}

export function writeGoNotices(to, ids) {
  writeFileSync(to, goNotices(ids));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const to = process.argv[2];
  if (!to) throw new Error("usage: node scripts/go-notices.mjs <out> [--with=<ids>]");
  writeGoNotices(to, componentsArg(process.argv.slice(3)));
}
