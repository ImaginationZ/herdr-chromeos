// Checks that the Go code in herdr-ssh.wasm uses its upstream modules as
// they were published (Tailscale, x/crypto, mvdan/sh, …): nothing replaced,
// copied or reached into, but for the patched modules: Xray-core and
// Tailscale, each built with this project's js/wasm patches (patches/<id>)
// from a copy of upstream's module that scripts/patched-modules.mjs makes
// and a replace in go/go.mod names.
// The modules come from the Go module proxy, checked against the checksum
// database (sum.golang.org), and only this repository's own glue code is
// ours (go/tailnet, go/wgquick, go/xray, go/proxydial, go/wasm, go/shell, go/sshlink).
//
//   node scripts/upstream-check.mjs        (bun run test:go runs it)
//
// It fails on:
//   - a replace or exclude in go/go.mod, a go.work, or a go/vendor/ folder,
//     but for each patched module's, to third_party/<id> at the version
//     scripts/patched-modules.mjs pins;
//   - a third_party/<id> differing, by a single file, from upstream's
//     module (its hash checked against sum.golang.org) plus the patches;
//   - `go mod verify` finding a module whose files differ from go.sum;
//   - Go settings that skip or loosen the checksum database;
//   - `unsafe` or `//go:linkname` in this repository's Go code (Go's way
//     to reach another package's unexported internals);
//   - the wasm's tags not being Tailscale's own (cmd/tsconnect's
//     wasmbuild.Tags, via go/cmd/tstags), less the two the direct paths keep
//     (udptransport, nattraversal), and the components' (scripts/build-ssh.mjs);
//   - a test-only package (Tailscale's testcontrol, DERP server, tsnet and
//     tstest; go/xray/xraytest) in the wasm's dependencies, or any package
//     of a component in a build without it (Tailscale's, gVisor's and
//     WireGuard's in the base; Xray's in every build without Xray;
//     wireguard-go in a build without WireGuard); a build with WireGuard that
//     does not link it;
//   - a Go module tracked here other than go/go.mod and the spikes' own
//     (spike/, never built into the app), or upstream source copied in (a
//     tracked tailscale.com/ or golang.zx2c4.com/ path, or anything under third_party/).

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkPatchedModules, MODULES, patches, replaceTarget } from "./patched-modules.mjs";

const XRAY = MODULES.find((m) => m.id === "xray-core");

const root = join(import.meta.dirname, "..");
const go = join(root, "go");
const problems = [];
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: go, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], ...opts });

// 0. The patched modules' copies: upstream plus the patches, file by file (and made first: every go command needs them).
const { components, goTags } = await import("./variants.mjs");
const allTags = goTags(Object.keys(components));
problems.push(...checkPatchedModules());

// 1. go.mod as published: no replace but the patched modules', no exclude, no workspace, no vendor folder.
const mod = JSON.parse(run("go", ["mod", "edit", "-json"]));
for (const r of mod.Replace ?? []) {
  if (MODULES.some((m) => r.Old.Path === m.path && !r.Old.Version && r.New.Path === replaceTarget(m) && !r.New.Version)) continue;
  problems.push(`go/go.mod replaces ${r.Old.Path} with ${r.New.Path}${r.New.Version ? `@${r.New.Version}` : ""}`);
}
for (const m of MODULES) {
  const req = mod.Require.find((r) => r.Path === m.path);
  if (!req || req.Version !== m.version) problems.push(`go/go.mod requires ${m.path} ${req?.Version ?? "not at all"}, not ${m.version} (scripts/patched-modules.mjs)`);
  if (!(mod.Replace ?? []).some((r) => r.Old.Path === m.path)) problems.push(`go/go.mod has no replace of ${m.path} with ${replaceTarget(m)}`);
}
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
const tsTags = run("go", ["run", "./cmd/tstags"]).trim();
if (allTags !== [tsTags, ...Object.values(components).map((c) => c.tag)].join(",")) problems.push(`scripts/build-ssh.mjs's tags are not go/cmd/tstags' and the components': ${allTags}`);
// Tailscale's own wasm tags, but for the two features the direct paths keep (go/cmd/tstags).
const tstags = readFileSync(join(go, "cmd/tstags/main.go"), "utf-8");
if (!tstags.includes('var kept = []string{"ts_omit_udptransport", "ts_omit_nattraversal"}') || !tstags.includes("strings.Split(wasmbuild.Tags(), \",\")"))
  problems.push("go/cmd/tstags prints something other than wasmbuild.Tags() less udptransport and nattraversal");

// 6. No test-only package in the wasm; no component's packages in a build without it.
const wasmDeps = (ids) => run("go", ["list", "-tags", goTags(ids), "-deps", "./wasm"], { env: { ...process.env, GOOS: "js", GOARCH: "wasm" }, maxBuffer: 64 << 20 }).split("\n");
let deps = [];
try {
  deps = wasmDeps(Object.keys(components));
} catch (e) {
  problems.push(`listing the wasm's packages failed:\n${e.stderr}`);
}
for (const d of deps) if (/^tailscale\.com\/(tstest|tsnet$|derp\/derpserver|cmd\/tsconnect\/wasm$)/.test(d)) problems.push(`the wasm depends on ${d}, which is for tests`);
for (const d of deps) if (d.startsWith("github.com/ImaginationZ/herdr-chromeos/go/xray/xraytest")) problems.push(`the wasm depends on ${d}, which is for tests`);
if (!deps.includes("tailscale.com/ipn/ipnlocal")) problems.push("the wasm has no tailscale.com/ipn/ipnlocal: the dependency list is not what this check expects");
if (!deps.includes(`${XRAY.path}/core`)) problems.push(`the wasm has no ${XRAY.path}/core: the dependency list is not what this check expects`);
const without = (ids, what, test) => {
  try {
    const found = wasmDeps(ids).filter(test);
    if (found.length) problems.push(`the wasm with ${ids.join(", ") || "no component"} still links ${found.length} of ${what}'s packages (${found.slice(0, 3).join(", ")}…)`);
  } catch (e) {
    problems.push(`listing the packages of the wasm with ${ids.join(", ") || "no component"} failed:\n${e.stderr}`);
  }
};
// The base variant links none of any component.
without([], "the components", (d) => /^(tailscale\.com|gvisor\.dev|golang\.zx2c4\.com|github\.com\/xtls)\//.test(d) || d === "github.com/ImaginationZ/herdr-chromeos/go/xray");
// Every build without Xray links none of it; one without Tailscale, none of Tailscale.
without(Object.keys(components).filter((id) => id !== "xray"), "Xray", (d) => d.startsWith("github.com/xtls/") || d === "github.com/ImaginationZ/herdr-chromeos/go/xray");
without(Object.keys(components).filter((id) => id !== "tailscale"), "Tailscale", (d) => d.startsWith("tailscale.com/") || d === "github.com/ImaginationZ/herdr-chromeos/go/tailnet");

// Every build without WireGuard links none of go/wgquick, and, unless Xray is in it (Xray-core has a
// WireGuard outbound of its own), none of wireguard-go (Tailscale has its own fork).
without(Object.keys(components).filter((id) => id !== "wireguard"), "go/wgquick", (d) => d === "github.com/ImaginationZ/herdr-chromeos/go/wgquick");
without(Object.keys(components).filter((id) => id !== "wireguard" && id !== "xray"), "WireGuard", (d) => d.startsWith("golang.zx2c4.com/wireguard/") && !d.startsWith("golang.zx2c4.com/wireguard/windows"));

// A build with Tailscale alone links no wireguard-go (Tailscale has its own fork), and one with WireGuard links it.
const depsOf = (ids) => run("go", ["list", "-tags", goTags(ids), "-deps", "./wasm"], { env: { ...process.env, GOOS: "js", GOARCH: "wasm" } }).split("\n");
try {
  const tsOnly = depsOf(["tailscale"]).filter((d) => d.startsWith("golang.zx2c4.com/wireguard/") && !d.startsWith("golang.zx2c4.com/wireguard/windows"));
  if (tsOnly.length) problems.push(`the wasm with Tailscale alone links wireguard-go (${tsOnly.slice(0, 3).join(", ")}…)`);
  const wgOnly = depsOf(["wireguard"]);
  if (!wgOnly.includes("golang.zx2c4.com/wireguard/device")) problems.push("the wasm with WireGuard has no golang.zx2c4.com/wireguard/device: the dependency list is not what this check expects");
  const tsInWg = wgOnly.filter((d) => d.startsWith("tailscale.com/"));
  if (tsInWg.length) problems.push(`the wasm with WireGuard alone links ${tsInWg.length} Tailscale packages (${tsInWg.slice(0, 3).join(", ")}…)`);
} catch (e) {
  problems.push(`listing the component builds' packages failed:\n${e.stderr}`);
}

// 7. One Go module here, and no upstream source copied in.
const tracked = run("git", ["ls-files"], { cwd: root }).split("\n");
for (const f of tracked) {
  if (f.endsWith("go.mod") && f !== "go/go.mod" && !f.startsWith("spike/")) problems.push(`${f}: a Go module other than go/go.mod`);
  if (/(^|\/)tailscale\.com(\/|@)/.test(f)) problems.push(`${f}: Tailscale's source copied into this repository`);
  if (/(^|\/)golang\.zx2c4\.com(\/|@)/.test(f)) problems.push(`${f}: wireguard-go's source copied into this repository`);
  if (f.startsWith("third_party/")) problems.push(`${f}: third_party/ is made by scripts/patched-modules.mjs, never tracked`);
}

if (problems.length) {
  console.error(`upstream-check: ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
const ts = mod.Require.find((r) => r.Path === "tailscale.com");
const wg = mod.Require.find((r) => r.Path === "golang.zx2c4.com/wireguard");
console.log(
  `upstream-check: ok (tailscale.com ${ts?.Version}, golang.zx2c4.com/wireguard ${wg?.Version}, ${mod.Require.length} modules as published but ${MODULES.length}, ${deps.length} packages in the wasm; ` +
    `patched, each copy checked file by file: ${MODULES.map((m) => `${m.path} ${m.release} plus ${patches(m).length} patches`).join(", ")})`,
);
