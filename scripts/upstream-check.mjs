// Checks that the Go code in herdr-ssh.wasm uses its upstream modules as
// they were published (Tailscale, x/crypto, mvdan/sh, …): nothing replaced,
// copied or reached into. The modules come from the Go module proxy, checked
// against the checksum database (sum.golang.org), and only this repository's
// own glue code is ours (go/tailnet, go/wasm, go/shell, go/sshlink).
//
//   node scripts/upstream-check.mjs        (bun run test:go runs it)
//
// It fails on:
//   - a replace or exclude in go/go.mod, a go.work, or a go/vendor/ folder;
//   - `go mod verify` finding a module whose files differ from go.sum;
//   - Go settings that skip or loosen the checksum database;
//   - `unsafe` or `//go:linkname` in this repository's Go code (Go's way
//     to reach another package's unexported internals);
//   - the wasm's tags not being Tailscale's own (cmd/tsconnect's
//     wasmbuild.Tags, via go/cmd/tstags) and the components' (scripts/build-ssh.mjs);
//   - a test-only Tailscale package (testcontrol, the DERP server, tsnet,
//     tstest) in the wasm's dependencies, or any Tailscale package in a
//     build without it;
//   - a Go module tracked here other than go/go.mod and the spikes' own
//     (spike/, never built into the app), or upstream source copied in (a
//     tracked tailscale.com/ path).

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const go = join(root, "go");
const problems = [];
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: go, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// 1. go.mod as published: no replace, no exclude, no workspace, no vendor folder.
const mod = JSON.parse(run("go", ["mod", "edit", "-json"]));
for (const r of mod.Replace ?? []) problems.push(`go/go.mod replaces ${r.Old.Path} with ${r.New.Path}${r.New.Version ? `@${r.New.Version}` : ""}`);
for (const e of mod.Exclude ?? []) problems.push(`go/go.mod excludes ${e.Path}@${e.Version}`);
if (existsSync(join(go, "vendor"))) problems.push("go/vendor/ exists: modules would build from copies here");
const env = JSON.parse(run("go", ["env", "-json", "GOWORK", "GOFLAGS", "GOSUMDB", "GONOSUMDB", "GONOSUMCHECK", "GOPRIVATE", "GONOPROXY", "GOINSECURE", "GOPROXY"]));
if (env.GOWORK) problems.push(`a go.work is in use (${env.GOWORK}): it can replace modules`);

// 2. Every module's files as go.sum records them.
try {
  run("go", ["mod", "verify"]);
} catch (e) {
  problems.push(`go mod verify failed:\n${e.stdout}${e.stderr}`);
}

// 3. The checksum database on: modules are the ones everyone gets.
if (env.GOSUMDB === "off" || !env.GOSUMDB) problems.push(`GOSUMDB is ${env.GOSUMDB || "empty"}: modules are not checked against sum.golang.org`);
for (const k of ["GONOSUMDB", "GONOSUMCHECK", "GOPRIVATE", "GONOPROXY", "GOINSECURE"]) if (env[k]) problems.push(`${k}=${env[k]} skips the checksum database or the proxy for some modules`);
if (/-mod=(mod|vendor)|-insecure/.test(env.GOFLAGS)) problems.push(`GOFLAGS=${env.GOFLAGS} changes how modules are taken`);
if (env.GOPROXY.split(/[,|]/)[0] === "direct" || env.GOPROXY === "off") problems.push(`GOPROXY=${env.GOPROXY}: modules are not taken from the module proxy`);

// 4. Our own Go code: no unsafe, no linkname.
const goFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? goFiles(join(dir, d.name)) : d.name.endsWith(".go") ? [join(dir, d.name)] : []));
for (const f of goFiles(go)) {
  const src = readFileSync(f, "utf-8");
  const rel = f.slice(root.length + 1);
  if (/^\s*(import\s+)?(\w+\s+)?"unsafe"/m.test(src)) problems.push(`${rel} imports unsafe`);
  if (/^\/\/go:linkname/m.test(src)) problems.push(`${rel} has //go:linkname`);
}

// 5. The wasm's tags are Tailscale's own, and the components'.
const { components, goTags } = await import("./variants.mjs");
const allTags = goTags(Object.keys(components));
const tsTags = run("go", ["run", "./cmd/tstags"]).trim();
if (allTags !== [tsTags, ...Object.values(components).map((c) => c.tag)].join(",")) problems.push(`scripts/build-ssh.mjs's tags are not go/cmd/tstags' and the components': ${allTags}`);
const tstags = readFileSync(join(go, "cmd/tstags/main.go"), "utf-8");
if (!/func main\(\) \{ fmt\.Println\(wasmbuild\.Tags\(\)\) \}/.test(tstags)) problems.push("go/cmd/tstags prints something other than wasmbuild.Tags()");

// 6. No test-only Tailscale package in the wasm.
let deps = [];
try {
  deps = run("go", ["list", "-tags", allTags, "-deps", "./wasm"], { env: { ...process.env, GOOS: "js", GOARCH: "wasm" } }).split("\n");
} catch (e) {
  problems.push(`listing the wasm's packages failed:\n${e.stderr}`);
}
for (const d of deps) if (/^tailscale\.com\/(tstest|tsnet$|derp\/derpserver|cmd\/tsconnect\/wasm$)/.test(d)) problems.push(`the wasm depends on ${d}, which is for tests`);
if (!deps.includes("tailscale.com/ipn/ipnlocal")) problems.push("the wasm has no tailscale.com/ipn/ipnlocal: the dependency list is not what this check expects");
// A build without Tailscale (the base variant) links none of it.
try {
  const base = run("go", ["list", "-tags", goTags([]), "-deps", "./wasm"], { env: { ...process.env, GOOS: "js", GOARCH: "wasm" } }).split("\n");
  const ts = base.filter((d) => d.startsWith("tailscale.com/") || d.startsWith("gvisor.dev/") || d.startsWith("golang.zx2c4.com/"));
  if (ts.length) problems.push(`the wasm without Tailscale still links ${ts.length} of its packages (${ts.slice(0, 3).join(", ")}…)`);
} catch (e) {
  problems.push(`listing the base wasm's packages failed:\n${e.stderr}`);
}

// 7. One Go module here, and no upstream source copied in.
const tracked = run("git", ["ls-files"], { cwd: root }).split("\n");
for (const f of tracked) {
  if (f.endsWith("go.mod") && f !== "go/go.mod" && !f.startsWith("spike/")) problems.push(`${f}: a Go module other than go/go.mod`);
  if (/(^|\/)tailscale\.com(\/|@)/.test(f)) problems.push(`${f}: Tailscale's source copied into this repository`);
}

if (problems.length) {
  console.error(`upstream-check: ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
const ts = mod.Require.find((r) => r.Path === "tailscale.com");
console.log(`upstream-check: ok (tailscale.com ${ts?.Version}, ${mod.Require.length} modules as published, ${deps.length} packages in the wasm)`);
