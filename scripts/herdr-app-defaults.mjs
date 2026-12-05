// herdr-app's defaults (mods, frames, layouts, icons, keys) with this
// project's patches: copies upstream/herdr-app/defaults to <out>/defaults and
// applies patches/herdr-app/*.patch there, in order. The submodule's working
// tree is never changed. Each patch serves an agreed deviation
// (docs/herdr-parity.md, *Mod patches*); one that no longer applies fails the
// build, so a herdr-app update shows it at once.
//
//   node scripts/herdr-app-defaults.mjs <out>

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PATCHES = join(root, "patches/herdr-app");
const SOURCE = join(root, "upstream/herdr-app/defaults");

/** The patch files, in the order they apply. */
export const patches = () =>
  existsSync(PATCHES) ? readdirSync(PATCHES).filter((n) => n.endsWith(".patch")).sort() : [];

/** Writes the patched copy under `out` and returns its `defaults` folder. */
export function patchedDefaults(out) {
  const dir = resolve(out);
  rmSync(dir, { recursive: true, force: true });
  if (!existsSync(join(SOURCE, "mods"))) throw new Error("upstream/herdr-app is not checked out: git submodule update --init");
  cpSync(SOURCE, join(dir, "defaults"), { recursive: true });
  for (const name of patches()) {
    const args = ["-p1", "--forward", "--batch", "--no-backup-if-mismatch", "--reject-file=-", "-d", dir, "-i", join(PATCHES, name)];
    try {
      execFileSync("patch", ["--dry-run", ...args], { stdio: "pipe" });
    } catch (e) {
      throw new Error(`patches/herdr-app/${name} does not apply to herdr-app's defaults:\n${e.stdout ?? ""}${e.stderr ?? ""}`);
    }
    execFileSync("patch", ["--silent", ...args], { stdio: "pipe" });
  }
  return join(dir, "defaults");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) throw new Error("usage: node scripts/herdr-app-defaults.mjs <out>");
  console.log(patchedDefaults(out));
}
