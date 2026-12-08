// Xray-core as the app builds it (the Xray network component, scripts/variants.mjs):
// upstream's module at the version below, from the Go module proxy and
// checked against the checksum database (sum.golang.org) and the hash below,
// with patches/xray-core/*.patch applied in order, at third_party/xray-core.
// That folder is generated and git-ignored; go/go.mod's replace names it, so
// every go command in go/ needs it first: scripts/variants.mjs goTags (and so
// build-ssh.mjs, go-notices.mjs, upstream-check.mjs and the IWA build) and
// package.json's test:go run this first. The patches are the smallest
// changes that let Xray-core build for js/wasm (docs/spike-networks.md,
// *Xray*); none changes what it does on other systems.
//
//   node scripts/xray-core.mjs           prepares the copy; does nothing when its stamp
//                                        (the version and each patch's hash) still holds
//   node scripts/xray-core.mjs --check   checks the copy is upstream's module plus the patches,
//                                        file by file (scripts/upstream-check.mjs runs it)

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Upstream's release: Xray v26.11.9 (the owner, 2026-12-07). Its module has no tag of that name: Go names the commit. */
export const XRAY = {
  path: "github.com/xtls/xray-core",
  release: "v26.11.9",
  commit: "676eaf66f8f05d4d558ee7a74b4736623d3feeb9",
  version: "v1.260327.1-0.20261109052709-676eaf66f8f0",
  /** The module's hash, as sum.golang.org has it. */
  sum: "h1:p2uoadP+ulClbJ9dn+QioF2SfBqRly6VoKJosHqwcRo=",
};
export const PATCHES = join(root, "patches/xray-core");
export const COPY = join(root, "third_party/xray-core");
/** go/go.mod's replace target, relative to go/. */
export const REPLACE = "../third_party/xray-core";
const STAMP = ".herdr-chromeos-stamp";

export const patches = () => (existsSync(PATCHES) ? readdirSync(PATCHES).filter((n) => n.endsWith(".patch")).sort() : []);

const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** What the copy is made of: the version, its hash, each patch's name and hash. */
function stampText() {
  return JSON.stringify({ ...XRAY, patches: patches().map((n) => `${n} ${sha256(readFileSync(join(PATCHES, n)))}`) }, null, 2) + "\n";
}

/** Upstream's module in the module cache, downloaded if need be and checked against sum.golang.org and XRAY.sum. */
function upstreamDir() {
  // Outside any module, so go.mod's replace does not apply and the checksum database is asked.
  const out = execFileSync("go", ["mod", "download", "-json", `${XRAY.path}@${XRAY.version}`], { cwd: tmpdir(), encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
  const info = JSON.parse(out);
  if (info.Error) throw new Error(`go mod download ${XRAY.path}@${XRAY.version}: ${info.Error}`);
  if (info.Sum !== XRAY.sum) throw new Error(`${XRAY.path}@${XRAY.version} has hash ${info.Sum}, not ${XRAY.sum}`);
  if (info.Origin?.Hash && info.Origin.Hash !== XRAY.commit) throw new Error(`${XRAY.path}@${XRAY.version} is commit ${info.Origin.Hash}, not ${XRAY.commit}`);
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
function build(dir) {
  cpSync(upstreamDir(), dir, { recursive: true });
  chmodSync(dir, 0o755);
  writable(dir);
  for (const name of patches()) {
    // As scripts/herdr-app-defaults.mjs applies herdr-app's: strict, no fuzz, a patch that no longer applies fails.
    const args = ["-p1", "--forward", "--batch", "--fuzz=0", "--no-backup-if-mismatch", "--reject-file=-", "-d", dir, "-i", join(PATCHES, name)];
    try {
      execFileSync("patch", ["--dry-run", ...args], { stdio: "pipe" });
    } catch (e) {
      throw new Error(`patches/xray-core/${name} does not apply to ${XRAY.path}@${XRAY.version}:\n${e.stdout ?? ""}${e.stderr ?? ""}`);
    }
    execFileSync("patch", ["--silent", ...args], { stdio: "pipe" });
  }
  writeFileSync(join(dir, STAMP), stampText());
}

/** Prepares third_party/xray-core unless its stamp says it is already this version with these patches. */
export function prepareXrayCore() {
  const stamp = join(COPY, STAMP);
  if (existsSync(stamp) && readFileSync(stamp, "utf-8") === stampText()) return false;
  rmSync(COPY, { recursive: true, force: true });
  const staging = `${COPY}.new`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(dirname(staging), { recursive: true });
  build(staging);
  renameSync(staging, COPY);
  console.error(`xray-core: ${XRAY.path} ${XRAY.release} (${XRAY.version}) with ${patches().length} patches in ${relative(root, COPY)}`);
  return true;
}

function files(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    return d.isDirectory() ? files(p, base) : [relative(base, p)];
  });
}

/** The ways the copy differs from upstream plus the patches: none when it is exactly that. */
export function checkXrayCore() {
  if (!existsSync(COPY)) return [`${relative(root, COPY)} does not exist: node scripts/xray-core.mjs makes it`];
  const work = mkdtempSync(join(tmpdir(), "xray-core-check-"));
  try {
    const fresh = join(work, "xray-core");
    build(fresh);
    const a = new Set(files(COPY));
    const b = new Set(files(fresh));
    const problems = [];
    for (const f of a) if (!b.has(f)) problems.push(`${relative(root, COPY)}/${f} is not in upstream plus the patches`);
    for (const f of b) if (!a.has(f)) problems.push(`${relative(root, COPY)}/${f} is missing`);
    for (const f of a) {
      if (!b.has(f)) continue;
      const x = join(COPY, f), y = join(fresh, f);
      if (statSync(x).size !== statSync(y).size || !readFileSync(x).equals(readFileSync(y))) problems.push(`${relative(root, COPY)}/${f} differs from upstream plus the patches`);
    }
    return problems;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    prepareXrayCore();
    const problems = checkXrayCore();
    if (problems.length) {
      console.error(`xray-core: ${problems.length} problem(s):\n- ${problems.slice(0, 20).join("\n- ")}`);
      process.exit(1);
    }
    console.log(`xray-core: ${relative(root, COPY)} is ${XRAY.path} ${XRAY.release} plus ${patches().join(", ")}`);
  } else prepareXrayCore();
}
