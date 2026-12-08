// Builds go/wasm (the SSH layer, This computer's shell and the components)
// into dist/herdr-ssh.wasm, with wasm_exec.js, the test servers and the Go
// modules' licenses:
//
//   node scripts/build-ssh.mjs [--with=<ids>] [--out=<file>] [--wasm-only]
//
// --with picks the components (scripts/variants.mjs; default: all of them,
// as the tests want). --wasm-only builds the wasm alone (scripts/repro-check.mjs).
// The tags are Tailscale's own (go/cmd/tstags: cmd/tsconnect's wasmbuild.Tags)
// and each component's; the flags make the build reproducible. Every go command
// here needs the patched modules first (scripts/patched-modules.mjs), which goTags makes.

import { execFileSync } from "node:child_process";
import { copyFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeGoNotices } from "./go-notices.mjs";
import { componentsArg, goTags } from "./variants.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const go = join(root, "go");

/** `go build`'s arguments for the wasm (run in go/, with GOOS=js GOARCH=wasm). */
export function wasmBuildArgs(ids, out) {
  return ["build", "-tags", goTags(ids), "-trimpath", "-ldflags=-s -w", "-o", out, "./wasm"];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const ids = componentsArg(argv);
  const outArg = argv.find((a) => a.startsWith("--out="));
  const out = resolve(outArg ? outArg.slice("--out=".length) : join(root, "dist/herdr-ssh.wasm"));
  mkdirSync(dirname(out), { recursive: true });
  const run = (args, env = {}) => execFileSync("go", args, { cwd: go, stdio: "inherit", env: { ...process.env, ...env } });
  run(wasmBuildArgs(ids, out), { GOOS: "js", GOARCH: "wasm" });
  console.log(`built ${out} (components: ${ids.join(", ") || "none"})`);
  if (!argv.includes("--wasm-only")) {
    const goroot = execFileSync("go", ["env", "GOROOT"], { cwd: go, encoding: "utf-8" }).trim();
    copyFileSync(join(goroot, "lib/wasm/wasm_exec.js"), join(root, "dist/wasm_exec.js"));
    chmodSync(join(root, "dist/wasm_exec.js"), 0o644);
    run(["build", "-o", join(root, "dist/testsshd"), "./cmd/testsshd"]);
    run(["build", "-o", join(root, "dist/testtailnet"), "./cmd/testtailnet"]);
    run(["build", "-o", join(root, "dist/testwireguard"), "./cmd/testwireguard"]);
    run(["build", "-o", join(root, "dist/testxray"), "./cmd/testxray"]);
    writeGoNotices(join(root, "dist/herdr-ssh-notices.txt"), ids);
  }
}
