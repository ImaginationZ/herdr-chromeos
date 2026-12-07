// Checks that a release's herdr-ssh.wasm (the SSH layer, its shell and the
// tailnet device: every network secret the app handles) is exactly what its
// tagged source builds, with the upstream modules its go.sum names.
//
//   node scripts/repro-check.mjs v0.6.0              (downloads the release's .swbn)
//   node scripts/repro-check.mjs v0.6.0 <file.swbn>  (a bundle already here)
//
// It takes herdr-ssh.wasm out of the signed bundle and checks:
//   1. the Go build info the binary carries: built from the tag's commit,
//      from a clean tree, and every module's hash the one in the tag's
//      go/go.sum (the hashes sum.golang.org vouched for);
//   2. a fresh build of the tag, in a fresh clone, with the same Go
//      release (GOTOOLCHAIN fetches it, checked against sum.golang.org) and
//      build:ssh's own command: the same bytes, by SHA-256.
// Go builds are reproducible: -trimpath leaves out where the source was.

import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as wbn from "wbn";

const root = join(import.meta.dirname, "..");
const [tag, given] = process.argv.slice(2);
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error("usage: node scripts/repro-check.mjs v<version> [file.swbn]");
  process.exit(2);
}
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf-8" }).trim();
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "repro-check-"));
const problems = [];
const tree = join(work, "tree");
try {
  // The bundle and the wasm in it.
  let swbn = given;
  if (!swbn) {
    execFileSync("gh", ["release", "download", tag, "--pattern", "*.swbn", "--dir", work], { cwd: root, stdio: "inherit" });
    swbn = join(work, readdirSync(work).find((f) => f.endsWith(".swbn")));
  }
  const signed = readFileSync(swbn);
  // A signed web bundle is its integrity block, then the web bundle: a CBOR
  // array whose first item is the magic bytes 🌐📦.
  const magic = Buffer.from([0x48, 0xf0, 0x9f, 0x8c, 0x90, 0xf0, 0x9f, 0x93, 0xa6]);
  const at = signed.indexOf(magic);
  if (at < 1) throw new Error(`${swbn}: no web bundle in it`);
  const bundle = new wbn.Bundle(signed.subarray(at - 1));
  const url = bundle.urls.find((u) => u.endsWith("/app/herdr-ssh.wasm"));
  if (!url) throw new Error(`${swbn}: no app/herdr-ssh.wasm`);
  const released = Buffer.from(bundle.getResponse(url).body);
  const releasedPath = join(work, "released.wasm");
  writeFileSync(releasedPath, released);

  // 1. Its build info. `go version -m` cannot read a wasm, so it is read
  // here: the module info is one string, "path\t…\nmod\t…\ndep\t…\nbuild\t…".
  const text = released.toString("latin1");
  const modAt = text.indexOf("\nmod\tgithub.com/ImaginationZ/herdr-chromeos/go\t");
  const start = text.lastIndexOf("path\t", modAt);
  if (modAt < 0 || start < 0) throw new Error("no Go build info in the released wasm");
  const lines = [];
  for (let p = start; ; ) {
    const nl = text.indexOf("\n", p);
    const line = text.slice(p, nl);
    if (!/^(path|mod|dep|=>|build)\t/.test(line)) break;
    lines.push(line);
    p = nl + 1;
  }
  const info = lines.map((l) => `\t${l}`).join("\n") + "\n";
  const versions = [...new Set(text.match(/go1\.\d+\.\d+/g) ?? [])];
  if (versions.length !== 1) throw new Error(`the released wasm names ${versions.length} Go releases: ${versions.join(" ")}`);
  const goVersion = versions[0];
  const setting = (k) => new RegExp(`\\tbuild\\t${k}=(.*)`).exec(info)?.[1];
  const commit = git("rev-list", "-n1", tag);
  if (setting("vcs.revision") !== commit) problems.push(`built from ${setting("vcs.revision")}, not ${tag} (${commit})`);
  if (setting("vcs.modified") !== "false") problems.push(`built from a tree with uncommitted changes (vcs.modified=${setting("vcs.modified")})`);
  const sums = new Set(git("show", `${tag}:go/go.sum`).split("\n").filter((l) => !l.includes("/go.mod ")));
  const mods = [...info.matchAll(/^\tdep\t(\S+)\t(\S+)\t(h1:\S+)$/gm)];
  if (/^\t=>/m.test(info)) problems.push("the binary's build info shows a replaced module");
  for (const [, path, version, sum] of mods) if (!sums.has(`${path} ${version} ${sum}`)) problems.push(`${path} ${version}: hash ${sum} is not the one in ${tag}'s go.sum`);
  const ts = mods.find((m) => m[1] === "tailscale.com");
  console.log(`repro-check: ${tag}'s herdr-ssh.wasm: ${released.length} bytes, ${goVersion}, ${mods.length} modules${ts ? `, tailscale.com ${ts[2]}` : ""}, built from ${(setting("vcs.revision") ?? "an unknown commit").slice(0, 12)}`);

  // 2. A fresh build of the tag.
  // A clone, not a worktree: Go stamps the commit only under a .git folder.
  execFileSync("git", ["clone", "-q", "--no-checkout", root, tree]);
  execFileSync("git", ["-C", tree, "checkout", "-q", "--detach", commit]);
  const buildSsh = JSON.parse(readFileSync(join(tree, "package.json"), "utf-8")).scripts["build:ssh"];
  const goBuild = buildSsh.split(" && install")[0];
  const rebuiltPath = join(work, "rebuilt.wasm");
  if (!goBuild.includes("-o ../dist/herdr-ssh.wasm")) throw new Error(`${tag}'s build:ssh has no -o ../dist/herdr-ssh.wasm: ${goBuild}`);
  execSync(goBuild.replace("-o ../dist/herdr-ssh.wasm", `-o ${JSON.stringify(rebuiltPath)}`), {
    cwd: tree,
    stdio: "inherit",
    env: { ...process.env, GOTOOLCHAIN: goVersion, GOFLAGS: "" },
  });
  const a = sha256(released);
  const b = sha256(readFileSync(rebuiltPath));
  if (a !== b) problems.push(`the rebuild differs: released ${a}, rebuilt ${b}`);
  else console.log(`repro-check: rebuilt from ${tag} with ${goVersion}: the same bytes (sha256 ${a})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (problems.length) {
  console.error(`repro-check: ${tag}: ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`repro-check: ${tag}: ok`);
