// Builds the in-app Linux's files (docs/in-app-linux.md) into <out>, which
// scripts/build-iwa.mjs puts at /linux/ in the app:
//
//   node scripts/build-linux.mjs <out>
//
// 1. Downloads what linux/packages.txt pins into linux/out/vendor (kept
//    there; a file already there is checked again), each checked by its
//    SHA-256 or npm's sha512. The helper (linux/helper/) is built here
//    instead, in rootless Podman (linux/helper/build.sh), and checked the
//    same way.
// 2. @wasmer/sdk: unpacks the npm tarball and applies patches/wasmer-sdk/
//    *.patch, in order; one that no longer applies fails the build. Only the
//    files the browser entry reaches are kept.
// 3. The packages: bash, coreutils, grep, sed, nano and less as Wasmer's
//    webc files, whole. From OpenSSH's and git's packages only what the
//    programs need goes in (scripts/webc.mjs reads them): their packages
//    mount their own /bin and carry servers and transports the in-app Linux
//    has no use for (docs/in-app-linux-step1.md). Those files go into the
//    app's own package, which app/linux/worker.ts creates from linux.json,
//    with the helper, under the names the page gives at start (the Go
//    side's herdrSsh.helpers: this build's components, hc and nc).
// 4. Every WebAssembly file and webc is gzipped, as the Go side's is: a Web
//    Bundle holds files as they are, and these shrink about 3 times. The
//    worker unpacks them with DecompressionStream.
// 5. licenses/THIRD-PARTY-linux.txt: each package, its license and source.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { constants, gzipSync } from "node:zlib";
import { decodeCbor, readWebc } from "./webc.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PATCHES = join(root, "patches/wasmer-sdk");
const VENDOR = join(root, "linux/out/vendor");

/** linux/packages.txt as entries: { kind, name, version, pin }. */
export function pins() {
  return readFileSync(join(root, "linux/packages.txt"), "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"))
    .map((l) => {
      const [kind, name, version, pin] = l.trim().split(/\s+/);
      return { kind, name, version, pin };
    });
}

function urlOf(p) {
  if (p.kind === "npm") return `https://registry.npmjs.org/${p.name}/-/${p.name.split("/").pop()}-${p.version}.tgz`;
  if (p.kind === "webc") return `https://cdn.wasmer.io/webcimages/${p.pin}.webc`;
  if (p.kind === "file") {
    const [owner, repo, ...path] = p.name.split("/");
    return `https://raw.githubusercontent.com/${owner}/${repo}/${p.version}/${path.join("/")}`;
  }
  throw new Error(`linux/packages.txt: unknown kind ${p.kind}`);
}

function check(p, bytes) {
  if (p.kind === "npm") {
    const [alg, want] = p.pin.split("-");
    const got = createHash(alg).update(bytes).digest("base64");
    if (got !== want) throw new Error(`${p.name} ${p.version}: integrity ${alg}-${got}, pinned ${p.pin}`);
  } else {
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== p.pin) throw new Error(`${p.name} ${p.version}: SHA-256 ${got}, pinned ${p.pin}`);
  }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A program of the app's own, built from source here (linux/<name>/build.sh), checked against its pin. */
function buildPinned(p) {
  const out = join(root, "linux/out", p.name.split("/").pop());
  const file = join(out, "herdr-helper.wasm");
  if (!existsSync(file) || sha256(readFileSync(file)) !== p.pin) {
    execFileSync(join(root, p.name, "build.sh"), [out], { stdio: "inherit" });
    console.log(`built ${p.name}`);
  }
  const bytes = readFileSync(file);
  if (sha256(bytes) !== p.pin) throw new Error(`${p.name}: SHA-256 ${sha256(bytes)}, pinned ${p.pin}: a change to its source needs its new SHA-256 in linux/packages.txt`);
  return bytes;
}

/** One pinned download, from linux/out/vendor or fetched there. */
async function fetchPinned(p) {
  if (p.kind === "build") return buildPinned(p);
  const file = join(VENDOR, `${p.name.replace(/^@/, "").replaceAll("/", "_")}-${p.version}${p.kind === "npm" ? ".tgz" : p.kind === "webc" ? ".webc" : ""}`);
  if (existsSync(file)) {
    const bytes = readFileSync(file);
    check(p, bytes);
    return bytes;
  }
  const res = await fetch(urlOf(p));
  if (!res.ok) throw new Error(`${urlOf(p)}: ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  check(p, bytes);
  mkdirSync(VENDOR, { recursive: true });
  writeFileSync(file, bytes);
  console.log(`fetched ${p.name} ${p.version} (${bytes.length} bytes)`);
  return bytes;
}

const gz = (bytes) => gzipSync(bytes, { level: constants.Z_BEST_COMPRESSION });

/** The SDK's browser files: from its entry and its worker, every relative import. */
function sdkFiles(pkg) {
  const seen = new Set();
  const visit = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const text = readFileSync(join(pkg, rel), "utf8");
    for (const m of text.matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
      visit(join(dirname(rel), m[1]));
    }
  };
  for (const entry of ["dist/index.js", "dist/browser-worker.js", "dist/wisp-network.js"]) visit(entry);
  return [...seen].sort();
}

function patchSdk(tgz, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const tmp = `${dir}.tgz`;
  writeFileSync(tmp, tgz);
  execFileSync("tar", ["-xzf", tmp, "-C", dir, "--strip-components=1"]);
  rmSync(tmp);
  for (const name of readdirSync(PATCHES).filter((n) => n.endsWith(".patch")).sort()) {
    const args = ["-p1", "--forward", "--batch", "--no-backup-if-mismatch", "--reject-file=-", "-d", dir, "-i", join(PATCHES, name)];
    try {
      execFileSync("patch", ["--dry-run", ...args], { stdio: "pipe" });
    } catch (e) {
      throw new Error(`patches/wasmer-sdk/${name} does not apply to @wasmer/sdk:\n${e.stdout ?? ""}${e.stderr ?? ""}`);
    }
    execFileSync("patch", ["--silent", ...args], { stdio: "pipe" });
  }
}

/** A volume's files under its mount point ("/fs/etc/ssl" mounts at /etc/ssl). */
function mounted(webc, volume) {
  const files = webc.volumes.get(volume);
  if (!files) throw new Error(`webc: no volume ${volume}`);
  const at = volume.replace(/^\/fs/, "");
  return [...files].filter(([, e]) => !e.dir).map(([path, e]) => [`${at}/${path}`, e]);
}

const GIT = "/fs/nix/store/w8ll3n4736i1ihb9y10vdpan76zjcsjg-git-minimal-static-wasm32-unknown-wasi-2.52.0";
const GIT_SH = "/fs/nix/store/3p7ya57gz6lw2gr452vvwyfkj4vslnxr-wasix-sh-shim-static-wasm32-unknown-wasi-0.1.0";
/**
 * git's WebAssembly programs left out: servers (daemon, shell, http-backend),
 * transports the app does not offer (ftp, WebDAV push, IMAP, dumb HTTP
 * fetch) and scalar. Kept: git itself, git-remote-http(s) for https remotes,
 * and git-sh-i18n--envsubst, which git's shell scripts call.
 */
const GIT_LEFT_OUT = new Set([
  "bin/git-http-backend", "bin/git-shell", "bin/scalar",
  "libexec/git-core/git-daemon", "libexec/git-core/git-http-backend", "libexec/git-core/git-http-fetch",
  "libexec/git-core/git-http-push", "libexec/git-core/git-imap-send", "libexec/git-core/git-remote-ftp",
  "libexec/git-core/git-remote-ftps", "libexec/git-core/git-shell", "libexec/git-core/scalar",
]);

const isWasm = (b) => b.length >= 4 && b[0] === 0 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;

export async function buildLinux(out) {
  out = resolve(out);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "pkgs"), { recursive: true });
  const all = pins();
  const got = new Map();
  for (const p of all) got.set(p.name, await fetchPinned(p));

  // 2. The SDK
  const sdkPin = all.find((p) => p.name === "@wasmer/sdk");
  const sdkDir = join(root, "linux/out/sdk");
  patchSdk(got.get("@wasmer/sdk"), sdkDir);
  for (const rel of sdkFiles(sdkDir)) {
    mkdirSync(dirname(join(out, "sdk", rel)), { recursive: true });
    cpSync(join(sdkDir, rel), join(out, "sdk", rel));
  }
  writeFileSync(join(out, "sdk/pkg/wasmer_sdk_js_bg.wasm.gz"), gz(readFileSync(join(sdkDir, "pkg/wasmer_sdk_js_bg.wasm"))));

  // 3. The packages
  const desc = { sdk: sdkPin.version, webc: [], registry: {}, modules: {}, commands: {}, files: {}, fileBytes: {}, env: {} };
  const written = new Map(); // sha256 → file name, so the same bytes go in once
  const put = (name, bytes) => {
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (written.has(sha)) return written.get(sha);
    writeFileSync(join(out, "pkgs", `${name}.gz`), gz(bytes));
    written.set(sha, `${name}.gz`);
    return `${name}.gz`;
  };
  for (const name of ["wasmer/bash", "wasmer/coreutils", "wasmer/grep", "wasmer/sed", "wasmer/nano", "wasmer/less"]) {
    desc.webc.push(put(`${name.split("/")[1]}.webc`, got.get(name)));
  }
  // bash's package names wasmer/coreutils as a dependency, which the SDK
  // looks up in Wasmer's registry even with the package loaded. The worker
  // answers that lookup with the pinned package (app/linux/worker.ts), so
  // nothing is asked of the registry: its answer, as the registry gives it.
  for (const name of ["wasmer/coreutils"]) {
    const pin = all.find((p) => p.name === name);
    const bytes = got.get(name);
    desc.registry[name] = {
      version: pin.version,
      sha256: pin.pin,
      file: put(`${name.split("/")[1]}.webc`, bytes),
      size: bytes.length,
      manifest: JSON.stringify(decodeCbor(readWebc(bytes).manifest)),
    };
  }

  // OpenSSH: ssh, scp and ssh-keygen; scp starts /usr/bin/ssh.
  const ssh = readWebc(got.get("icedcoffee/openssh"));
  for (const m of ["ssh", "scp", "ssh-keygen"]) {
    const bytes = ssh.atoms.get(m);
    if (!bytes) throw new Error(`icedcoffee/openssh has no ${m}`);
    desc.modules[m] = put(`${m}.wasm`, bytes);
    desc.commands[m] = m;
  }
  desc.fileBytes["/usr/bin/ssh"] = desc.modules.ssh;
  // The helper: its commands are the page's to name (app/linux/worker.ts).
  desc.modules.helper = put("herdr-helper.wasm", got.get("linux/helper"));
  desc.files["/usr/bin/ssh-copy-id"] = got.get("openssh/openssh-portable/contrib/ssh-copy-id").toString("utf8");
  // bash's login files: the prompt and OSC 7 for This computer's terminals (linux/etc/).
  for (const name of readdirSync(join(root, "linux/etc"))) desc.files[`/etc/${name}`] = readFileSync(join(root, "linux/etc", name), "utf8");

  // git: its command, and its files where its build put them (/nix/store/…), but what GIT_LEFT_OUT names.
  const git = readWebc(got.get("kilyanni/git"));
  desc.modules.git = put("git.wasm", git.atoms.get("git"));
  desc.commands.git = "git";
  const at = GIT.replace(/^\/fs/, "");
  for (const [path, e] of [...mounted(git, GIT), ...mounted(git, GIT_SH), ...mounted(git, "/fs/etc/ssl")]) {
    if (path.startsWith(`${at}/`) && GIT_LEFT_OUT.has(path.slice(at.length + 1))) continue;
    if (path === "/etc/ssl/certs/ca-no-trust-rules-bundle.crt") continue;
    if (e.link) throw new Error(`kilyanni/git: a symbolic link (${path}) the build does not handle`);
    if (isWasm(e.file)) desc.fileBytes[path] = put(path.split("/").pop().replace(/\.wasm$/, "") + ".wasm", e.file);
    else desc.files[path] = e.file.toString("utf8");
  }
  for (const left of GIT_LEFT_OUT) if (!git.volumes.get(GIT).has(left)) throw new Error(`kilyanni/git has no ${left}: check GIT_LEFT_OUT`);
  // git's command sets these (its manifest's annotations); a created package cannot, so the sandbox does.
  desc.env = { GIT_SSL_CAINFO: "/etc/ssl/certs/ca-bundle.crt", SSL_CERT_FILE: "/etc/ssl/certs/ca-bundle.crt" };

  writeFileSync(join(out, "pkgs/files.json.gz"), gz(Buffer.from(JSON.stringify(desc.files))));
  desc.files = "files.json.gz";
  writeFileSync(join(out, "linux.json"), JSON.stringify(desc, null, 2) + "\n");

  // 5. Licenses
  mkdirSync(join(out, "licenses"), { recursive: true });
  cpSync(join(sdkDir, "LICENSE"), join(out, "licenses/LICENSE-wasmer-sdk"));
  writeFileSync(join(out, "licenses/THIRD-PARTY-linux.txt"), notices(all));
  let bytes = 0;
  const count = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) n.isDirectory() ? count(join(d, n.name)) : (bytes += readFileSync(join(d, n.name)).length); };
  count(out);
  console.log(`built ${out}: the in-app Linux, ${(bytes / 1e6).toFixed(1)} MB`);
  return out;
}

function notices(all) {
  const v = (name) => all.find((p) => p.name === name).version;
  return [
    "The in-app Linux",
    "",
    "These programs run in the app's in-app Linux, as Wasmer's registry",
    "publishes them (registry.wasmer.io), unchanged; the app takes only some",
    "files of OpenSSH's and git's packages. Each is under its own license;",
    "its source is where its line says. linux/packages.txt in this project's",
    "repository pins each by its SHA-256.",
    "",
    `- @wasmer/sdk ${v("@wasmer/sdk")} (Wasmer, Inc.): Wasmer's runtime for the browser, under`,
    "  the modified MIT license in LICENSE-wasmer-sdk; changed by the patches in",
    "  patches/wasmer-sdk. Source: https://github.com/wasmerio/wasmer-js",
    `- bash (wasmer/bash ${v("wasmer/bash")}): GNU bash 5.1 as wasix-org ported it, GPL-3.0-or-later.`,
    "  Source: https://github.com/wasix-org/bash",
    `- coreutils (wasmer/coreutils ${v("wasmer/coreutils")}): uutils coreutils, MIT.`,
    "  Source: https://github.com/wasix-org/coreutils",
    `- grep (wasmer/grep ${v("wasmer/grep")}): GNU grep, GPL-3.0-or-later. Source: https://ftp.gnu.org/gnu/grep/`,
    `- sed (wasmer/sed ${v("wasmer/sed")}): GNU sed, GPL-3.0-or-later. Source: https://ftp.gnu.org/gnu/sed/`,
    `- nano (wasmer/nano ${v("wasmer/nano")}): GNU nano, GPL-3.0-or-later. Source: https://ftp.gnu.org/gnu/nano/`,
    `- less (wasmer/less ${v("wasmer/less")}): less, GPL-3.0-or-later or the Less License.`,
    "  Source: https://www.greenwoodsoftware.com/less/",
    `- git (kilyanni/git ${v("kilyanni/git")}): git, GPL-2.0-only, with curl (curl license), OpenSSL`,
    "  (Apache-2.0) and zlib (zlib license), built with Nix; its CA bundle",
    "  (MPL-2.0, from Mozilla's NSS). Source: https://git-scm.com/downloads,",
    "  https://curl.se, https://www.openssl.org, https://zlib.net",
    `- OpenSSH (icedcoffee/openssh ${v("icedcoffee/openssh")}): OpenSSH 9.9p2's ssh, scp and ssh-keygen,`,
    "  under OpenSSH's licence (BSD-style), with OpenSSL (Apache-2.0) and zlib.",
    "  Source: https://github.com/openssh/openssh-portable",
    "- ssh-copy-id: openssh-portable's contrib/ssh-copy-id at V_9_9_P2,",
    "  under the BSD-style license in the file itself (/usr/bin/ssh-copy-id).",
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2];
  if (!out) throw new Error("usage: node scripts/build-linux.mjs <out>");
  await buildLinux(out);
}
