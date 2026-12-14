// The upstream modules the app builds with patches of this project's: each
// is upstream's module at the version below, from the Go module proxy and
// checked against the checksum database (sum.golang.org) and the hash below,
// with patches/<id>/*.patch applied in order, at third_party/<id>. Those
// folders are generated and git-ignored; go/go.mod's replaces name them, so
// every go command in go/ needs them first: scripts/variants.mjs goTags (and
// so build-ssh.mjs, go-notices.mjs, upstream-check.mjs and the IWA build) and
// package.json's test:go run this first. Each patch is the smallest change
// for what its module's `why` says; none changes what the module does on
// other systems than js/wasm.
//
//   node scripts/patched-modules.mjs           prepares the copies; does nothing for one whose
//                                              stamp (the version and each patch's hash) still holds
//   node scripts/patched-modules.mjs --check   checks each copy is upstream's module plus its
//                                              patches, file by file (scripts/upstream-check.mjs runs it)

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The patched modules. `version` is what go/go.mod requires; `sum` the
 * module's hash, as sum.golang.org has it; `commit` the one it was made from.
 */
export const MODULES = [
  {
    id: "xray-core",
    path: "github.com/xtls/xray-core",
    // Xray v26.11.9 (the owner, 2026-12-07). Its module has no tag of that name: Go names the commit.
    release: "v26.11.9",
    commit: "676eaf66f8f05d4d558ee7a74b4736623d3feeb9",
    version: "v1.260327.1-0.20261109052709-676eaf66f8f0",
    sum: "h1:p2uoadP+ulClbJ9dn+QioF2SfBqRly6VoKJosHqwcRo=",
    why: "Xray-core builds for js/wasm (docs/spike-networks.md, *Xray*)",
  },
  {
    id: "tailscale",
    path: "tailscale.com",
    release: "v1.106.4",
    commit: "495fc46e0376ace00c2c941cafd9d43a7be01e73",
    version: "v1.106.4",
    sum: "h1:ovVFRX+0ftg1mEtfiA6ZO+M3U5UGbQmZE7M9mgA4L7M=",
    why: "in js/wasm, magicsock and netcheck use UDP the page lends them (direct paths, go/tailnet/udp.go); without it, DERP only, as upstream; control's connection sends HTTP/2 pings, so one dead without a word closes, and the fetch of control's key gives up after 10 s (docs/power.md, *The tailnet after a sleep*)",
  },
];

export const patchesDir = (m) => join(root, "patches", m.id);
export const copyDir = (m) => join(root, "third_party", m.id);
/** go/go.mod's replace target, relative to go/. */
export const replaceTarget = (m) => `../third_party/${m.id}`;
const STAMP = ".herdr-chromeos-stamp";

export const patches = (m) => (existsSync(patchesDir(m)) ? readdirSync(patchesDir(m)).filter((n) => n.endsWith(".patch")).sort() : []);

const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** What a copy is made of: the version, its hash, each patch's name and hash. */
function stampText(m) {
  const { why: _, ...pin } = m;
  return JSON.stringify({ ...pin, patches: patches(m).map((n) => `${n} ${sha256(readFileSync(join(patchesDir(m), n)))}`) }, null, 2) + "\n";
}

/** Upstream's module in the module cache, downloaded if need be and checked against sum.golang.org and m.sum. */
function upstreamDir(m) {
  // Outside any module, so go.mod's replace does not apply and the checksum database is asked.
  const out = execFileSync("go", ["mod", "download", "-json", `${m.path}@${m.version}`], { cwd: tmpdir(), encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  const info = JSON.parse(out);
  if (info.Error) throw new Error(`go mod download ${m.path}@${m.version}: ${info.Error}`);
  if (info.Sum !== m.sum) throw new Error(`${m.path}@${m.version} has hash ${info.Sum}, not ${m.sum}`);
  if (info.Origin?.Hash && info.Origin.Hash !== m.commit) throw new Error(`${m.path}@${m.version} is commit ${info.Origin.Hash}, not ${m.commit}`);
  return info.Dir;
}

function writable(dir) {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, d.name);
    chmodSync(p, d.isDirectory() ? 0o755 : 0o644);
    if (d.isDirectory()) writable(p);
  }
}

/** Makes upstream plus the patches in `dir` (which must not exist). */
function build(m, dir) {
  cpSync(upstreamDir(m), dir, { recursive: true });
  chmodSync(dir, 0o755);
  writable(dir);
  for (const name of patches(m)) {
    // As scripts/herdr-app-defaults.mjs applies herdr-app's: strict, no fuzz, a patch that no longer applies fails.
    const args = ["-p1", "--forward", "--batch", "--fuzz=0", "--no-backup-if-mismatch", "--reject-file=-", "-d", dir, "-i", join(patchesDir(m), name)];
    try {
      execFileSync("patch", ["--dry-run", ...args], { stdio: "pipe" });
    } catch (e) {
      throw new Error(`patches/${m.id}/${name} does not apply to ${m.path}@${m.version}:\n${e.stdout ?? ""}${e.stderr ?? ""}`);
    }
    execFileSync("patch", ["--silent", ...args], { stdio: "pipe" });
  }
  writeFileSync(join(dir, STAMP), stampText(m));
}

/** Prepares third_party/<id> unless its stamp says it is already this version with these patches. */
function prepare(m) {
  const copy = copyDir(m);
  const stamp = join(copy, STAMP);
  if (existsSync(stamp) && readFileSync(stamp, "utf-8") === stampText(m)) return false;
  rmSync(copy, { recursive: true, force: true });
  const staging = `${copy}.new`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(dirname(staging), { recursive: true });
  build(m, staging);
  renameSync(staging, copy);
  console.error(`patched-modules: ${m.path} ${m.release} (${m.version}) with ${patches(m).length} patches in ${relative(root, copy)}`);
  return true;
}

/** Prepares every patched module's copy. */
export function preparePatchedModules() {
  for (const m of MODULES) prepare(m);
}

function files(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    return d.isDirectory() ? files(p, base) : [relative(base, p)];
  });
}

/** The ways a copy differs from upstream plus its patches: none when it is exactly that. */
function check(m) {
  const copy = copyDir(m);
  if (!existsSync(copy)) return [`${relative(root, copy)} does not exist: node scripts/patched-modules.mjs makes it`];
  const work = mkdtempSync(join(tmpdir(), `${m.id}-check-`));
  try {
    const fresh = join(work, m.id);
    build(m, fresh);
    const a = new Set(files(copy));
    const b = new Set(files(fresh));
    const problems = [];
    const at = relative(root, copy);
    for (const f of a) if (!b.has(f)) problems.push(`${at}/${f} is not in upstream plus the patches`);
    for (const f of b) if (!a.has(f)) problems.push(`${at}/${f} is missing`);
    for (const f of a) {
      if (!b.has(f)) continue;
      const x = join(copy, f), y = join(fresh, f);
      if (statSync(x).size !== statSync(y).size || !readFileSync(x).equals(readFileSync(y))) problems.push(`${at}/${f} differs from upstream plus the patches`);
    }
    return problems;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Every copy's differences from upstream plus its patches. */
export function checkPatchedModules() {
  return MODULES.flatMap(check);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  preparePatchedModules();
  if (process.argv.includes("--check")) {
    const problems = checkPatchedModules();
    if (problems.length) {
      console.error(`patched-modules: ${problems.length} problem(s):\n- ${problems.slice(0, 20).join("\n- ")}`);
      process.exit(1);
    }
    for (const m of MODULES) console.log(`patched-modules: ${relative(root, copyDir(m))} is ${m.path} ${m.release} plus ${patches(m).join(", ") || "no patches"}`);
  }
}
