// Publishes the owner's variant (scripts/variants.mjs, `owner`) to its secret
// gist: the bundle and update manifest that `build-iwa.mjs --sign
// --variant=owner` wrote to dist/owner/. The gist keeps only the newest
// version: each publish is one commit with no history, force-pushed, so old
// bundles do not pile up. Chrome reads the files without a login, at
// gist.githubusercontent.com/<user>/<gist>/raw/<file> (tested 2026-12-07).
//
//   node scripts/publish-owner.mjs --create   (once: makes the secret gist and ~/.config/herdr-chromeos/owner.json)
//   node scripts/publish-owner.mjs            (after each signing)
//
// The gist's id is the secret that keeps the variant unlisted: it lives in
// owner.json (mode 600) only, never in this repository, a commit or a log.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ownerGist, variants } from "./variants.mjs";

const root = join(import.meta.dirname, "..");
const config = join(homedir(), ".config/herdr-chromeos/owner.json");
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], ...opts });

if (process.argv.includes("--create")) {
  if (existsSync(config)) throw new Error(`${config} exists: the owner's gist is made already`);
  const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "owner-gist-"));
  try {
    writeFileSync(join(work, "README.md"), "Herdr on ChromeOS: a build for one person.\n");
    // gh makes a gist secret unless --public; it prints the gist's URL.
    const url = run("gh", ["gist", "create", "--desc", "herdr-chromeos build", join(work, "README.md")]).trim().split("\n").at(-1);
    const gist = url.split("/").at(-1);
    const user = run("gh", ["api", "user", "-q", ".login"]).trim();
    mkdirSync(join(homedir(), ".config/herdr-chromeos"), { recursive: true, mode: 0o700 });
    writeFileSync(config, JSON.stringify({ user, gist }, null, 2) + "\n", { mode: 0o600 });
    console.log(`made the owner's secret gist; its id is in ${config}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  process.exit(0);
}

const v = variants.owner;
const { gist } = ownerGist();
const out = join(root, "dist/owner");
const manifest = join(out, v.update);
if (!existsSync(manifest)) throw new Error(`no ${manifest}: node scripts/build-iwa.mjs --sign --variant=owner first`);
const { version } = JSON.parse(readFileSync(manifest, "utf8")).versions[0];
const bundle = `${v.file}-${version}.swbn`;
if (!existsSync(join(out, bundle))) throw new Error(`no dist/owner/${bundle}`);

const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "owner-gist-"));
try {
  const tree = join(work, "gist");
  // gh's credential helper lets git push to the gist; the URL is never printed.
  run("git", ["clone", "-q", `https://gist.github.com/${gist}.git`, tree]);
  for (const f of readdirSync(tree)) if (f !== ".git") rmSync(join(tree, f), { recursive: true, force: true });
  cpSync(join(out, bundle), join(tree, bundle));
  cpSync(manifest, join(tree, v.update));
  writeFileSync(join(tree, "README.md"), "Herdr on ChromeOS: a build for one person.\n");
  const git = (...a) => run("git", ["-C", tree, ...a]);
  const branch = git("rev-parse", "--abbrev-ref", "HEAD").trim(); // a gist's one branch
  git("checkout", "-q", "--orphan", "publish");
  git("add", "-A");
  git("-c", "user.name=herdr-chromeos", "-c", "user.email=herdr-chromeos@users.noreply.github.com", "commit", "-q", "-m", version);
  git("push", "-q", "-f", "origin", `publish:${branch}`);
  console.log(`published the owner's variant ${version} (${bundle}) to its gist`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
