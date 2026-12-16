// Checks that a release's herdr-ssh.wasm (the SSH layer, its shell and the
// tailnet device: every network secret the app handles) is exactly what its
// tagged source builds, with the upstream modules its go.sum names.
//
//   node scripts/repro-check.mjs v0.6.0                (downloads the release's bundles)
//   node scripts/repro-check.mjs v0.6.0 <file.swbn>…   (bundles already here)
//
// A release has a bundle per variant (scripts/variants.mjs). From each, it
// takes herdr-ssh.wasm and app/build.json (its components) and checks:
//   1. the Go build info the binary carries: built from the tag's commit,
//      from a clean tree, and every module's hash the one in the tag's
//      go/go.sum (the hashes sum.golang.org vouched for);
//   2. a fresh build of the tag, in a fresh clone, with the same Go
//      release (GOTOOLCHAIN fetches it, checked against sum.golang.org) and
//      the tag's own build (scripts/build-ssh.mjs with the bundle's
//      components; before 0.6.0, package.json's build:ssh): the same bytes,
//      by SHA-256.
// Go builds are reproducible: -trimpath leaves out where the source was.

import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
import * as wbn from "wbn";

const root = join(import.meta.dirname, "..");
const [tag, ...given] = process.argv.slice(2);
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error("usage: node scripts/repro-check.mjs v<version> [file.swbn…]");
  process.exit(2);
}
// 0.8.3 and before were built from commits the history no longer holds: it
// was rewritten on 2026-12-16 to take machine names out of the public
// repository, and each wasm names the commit it was built from. Those
// releases cannot be checked; 0.8.4 and later can.
const [major, minor, patch] = tag.slice(1).split(".").map(Number);
if (major === 0 && (minor < 8 || (minor === 8 && patch <= 3))) {
  console.error(`repro-check: ${tag} was built before the history was rewritten (2026-12-16) and cannot be checked; 0.8.4 and later can`);
  process.exit(2);
}
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf-8" }).trim();
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "repro-check-"));
const problems = [];
const tree = join(work, "tree");
try {
  // The bundles: one per variant.
  let bundles = given;
  if (!bundles.length) {
    execFileSync("gh", ["release", "download", tag, "--pattern", "*.swbn", "--dir", work], { cwd: root, stdio: "inherit" });
    bundles = readdirSync(work).filter((f) => f.endsWith(".swbn")).map((f) => join(work, f));
  }
  if (!bundles.length) throw new Error(`${tag}: no bundle`);
  for (const swbn of bundles) {
    const signed = readFileSync(swbn);
    // A signed web bundle is its integrity block, then the web bundle: a CBOR
    // array whose first item is the magic bytes 🌐📦.
    const magic = Buffer.from([0x48, 0xf0, 0x9f, 0x8c, 0x90, 0xf0, 0x9f, 0x93, 0xa6]);
    const at = signed.indexOf(magic);
    if (at < 1) throw new Error(`${swbn}: no web bundle in it`);
    const bundle = new wbn.Bundle(signed.subarray(at - 1));
    const has = (path) => bundle.urls.some((u) => u.endsWith(path));
    const file = (path) => {
      const url = bundle.urls.find((u) => u.endsWith(path));
      if (!url) throw new Error(`${swbn}: no ${path.slice(1)}`);
      return Buffer.from(bundle.getResponse(url).body);
    };
    // 0.8.1 and later gzip it (scripts/build-iwa.mjs).
    const released = has("/app/herdr-ssh.wasm.gz") ? gunzipSync(file("/app/herdr-ssh.wasm.gz")) : file("/app/herdr-ssh.wasm");
    const build = JSON.parse(file("/app/build.json").toString("utf-8"));
    const name = basename(swbn);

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
      p = nl + 1;
      // A replace to a folder (=> path (devel), with no hash: the patched modules') is followed by an empty line.
      if (line === "" && lines.at(-1)?.startsWith("=>\t")) continue;
      if (!/^(path|mod|dep|=>|build)\t/.test(line)) break;
      lines.push(line);
    }
    const info = lines.map((l) => `\t${l}`).join("\n") + "\n";
    const versions = [...new Set(text.match(/go1\.\d+\.\d+/g) ?? [])];
    if (versions.length !== 1) throw new Error(`the released wasm names ${versions.length} Go releases: ${versions.join(" ")}`);
    const goVersion = versions[0];
    const setting = (k) => new RegExp(`\\tbuild\\t${k}=(.*)`).exec(info)?.[1];
    const commit = git("rev-list", "-n1", tag);
    if (setting("vcs.revision") !== commit) problems.push(`${name}: `+`built from ${setting("vcs.revision")}, not ${tag} (${commit})`);
    if (setting("vcs.modified") !== "false") problems.push(`${name}: `+`built from a tree with uncommitted changes (vcs.modified=${setting("vcs.modified")})`);
    const sums = new Set(git("show", `${tag}:go/go.sum`).split("\n").filter((l) => !l.includes("/go.mod ")));
    const mods = [...info.matchAll(/^\tdep\t(\S+)\t(\S+)\t(h1:\S+)$/gm)];
    // The project's replaces: the patched modules, upstream's plus patches/<id> (scripts/patched-modules.mjs;
    // scripts/xray-core.mjs before 0.8.1), which the rebuild below makes again from the tag's patches and the hashes it pins.
    const replaced = [...info.matchAll(/^\tdep\t(\S+)\t(\S+)\n\t=>\t(.*)$/gm)];
    for (const [, path, version, to] of replaced) {
      const id = { "github.com/xtls/xray-core": "xray-core", "tailscale.com": "tailscale" }[path];
      if (id && new RegExp(`^\\.\\./third_party/${id}\\t\\(devel\\)\\t?$`).test(to)) {
        console.log(`repro-check: ${name}: ${path} ${version}, patched (patches/${id}), as the tag builds it`);
        continue;
      }
      problems.push(`${name}: the binary's build info shows ${path} replaced with ${to}`);
    }
    if ((info.match(/^\t=>/gm) ?? []).length !== replaced.length) problems.push(`${name}: `+"the binary's build info shows a replaced module");
    for (const [, path, version, sum] of mods) if (!sums.has(`${path} ${version} ${sum}`)) problems.push(`${name}: ${path} ${version}: hash ${sum} is not the one in ${tag}'s go.sum`);
    const ts = mods.find((m) => m[1] === "tailscale.com");
    console.log(`repro-check: ${name} (${build.variant ?? "one variant"}, components ${build.components ? build.components.join(", ") || "none" : "as built then"}): herdr-ssh.wasm ${released.length} bytes, ${goVersion}, ${mods.length} modules${ts ? `, tailscale.com ${ts[2]}` : ""}, built from ${(setting("vcs.revision") ?? "an unknown commit").slice(0, 12)}`);

    // 2. A fresh build of the tag.
    // A clone, not a worktree: Go stamps the commit only under a .git folder.
    if (!existsSync(tree)) {
      execFileSync("git", ["clone", "-q", "--no-checkout", root, tree]);
      execFileSync("git", ["-C", tree, "checkout", "-q", "--detach", commit]);
    }
    const rebuiltPath = join(work, `${name}.rebuilt.wasm`);
    const env = { ...process.env, GOTOOLCHAIN: goVersion, GOFLAGS: "" };
    if (build.components) {
      execFileSync("node", [join(tree, "scripts/build-ssh.mjs"), "--wasm-only", `--with=${build.components.join(",")}`, `--out=${rebuiltPath}`], { cwd: tree, stdio: "inherit", env });
    } else {
      const buildSsh = JSON.parse(readFileSync(join(tree, "package.json"), "utf-8")).scripts["build:ssh"];
      const goBuild = buildSsh.split(" && install")[0];
      if (!goBuild.includes("-o ../dist/herdr-ssh.wasm")) throw new Error(`${tag}'s build:ssh has no -o ../dist/herdr-ssh.wasm: ${goBuild}`);
      execSync(goBuild.replace("-o ../dist/herdr-ssh.wasm", `-o ${JSON.stringify(rebuiltPath)}`), { cwd: tree, stdio: "inherit", env });
    }
    const a = sha256(released);
    const b = sha256(readFileSync(rebuiltPath));
    if (a !== b) problems.push(`${name}: the rebuild differs: released ${a}, rebuilt ${b}`);
    else console.log(`repro-check: ${name} rebuilt from ${tag} with ${goVersion}: the same bytes (sha256 ${a})`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (problems.length) {
  console.error(`repro-check: ${tag}: ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`repro-check: ${tag}: ok`);
