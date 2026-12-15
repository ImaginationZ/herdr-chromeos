// Builds the Isolated Web App's files into dist/iwa/ and, with --sign, signs
// them into a bundle with its update manifest:
//
//   node scripts/build-iwa.mjs [--test] [--carriers=<ids>] [--with=<ids>]
//   node scripts/build-iwa.mjs --sign --variant=<id>[,<id>…]|all
//   node scripts/build-iwa.mjs --sign --with=<ids> [--key=<pem>] [--name=<name>] [--update-url=<url>]
//
// 1. Installs Doriterm's dependencies from its lockfile: the window uses its
//    hc client, its ghostty terminal and its renderer, not its web app.
// 2. Builds go/wasm (the SSH client, This computer's shell and the
//    components: scripts/build-ssh.mjs) and rust/syntax.
// 3. Copies herdr-app's defaults with patches/herdr-app applied to
//    dist/herdr-app (scripts/herdr-app-defaults.mjs), and bundles
//    app/boot.ts with the mods the window runs (app/mods.ts) into dist/iwa
//    (scripts/app-bundle.ts), with app/index.html, the SSH module, the
//    fonts, herdr-app's icon and the IWA manifest.
// 4. Builds the in-app Linux (scripts/build-linux.mjs) once and copies it to
//    /linux/ in every variant (the owner, 2026-12-15: every variant has it).
// --carriers=<ids> picks the carriers, in order of preference (src/carrier):
// direct-sockets (the default: an IWA), websocket-relay (an ordinary web page
// through a relay). --test is a test build: Direct Sockets, then the relay
// (the tests' same-origin bridge), signed never.
//
// --variant signs released variants (scripts/variants.mjs), each with its own
// key, into dist/<file>-<version>.swbn and dist/<update> (the owner's into
// dist/owner/, for scripts/publish-owner.mjs); `all` signs every one. The
// base variant's manifest is also dist/update.json. --with picks the
// components instead (default: all, as the tests want), and --sign then
// signs that set with --key (default
// ~/.config/herdr-chromeos/signing-key.pem) into
// dist/herdr-chromeos-custom-<version>.swbn, with an update manifest only if
// --update-url names where it will be.
//
// Chrome installs a newer build over the installed one as an update, keeping
// the app's data (its device key among it), only when its version is higher
// (WICG isolated-web-apps, Updates.md). So --sign refuses a version not above
// every one signed before with that key, as recorded beside it
// (signing-key.pem's in ~/.config/herdr-chromeos/signed-versions, another
// key's in <key>.signed-versions): bump package.json's version first.

import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { constants, gzipSync } from "node:zlib";
import { isAbsolute, join } from "node:path";
import { buildLinux } from "./build-linux.mjs";
import { bundleUrl, componentsArg, DEFAULT_UPDATE, updateUrl, variants } from "./variants.mjs";

const argv = process.argv.slice(2);
const args = new Set(argv);
const opt = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const test = args.has("--test");
const sign = args.has("--sign");
const carriers = opt("carriers") ?? (test ? "direct-sockets,websocket-relay" : "direct-sockets");
for (const id of carriers.split(",")) if (!["direct-sockets", "websocket-relay"].includes(id)) throw new Error(`unknown carrier ${id}`);
const root = new URL("..", import.meta.url).pathname;
const doriterm = join(root, "upstream/doriterm");
const out = join(root, "dist/iwa");
const keyDir = join(homedir(), ".config/herdr-chromeos");
const bun = process.env.BUN ?? join(homedir(), ".bun/bin/bun");
const run = (cmd, argv, cwd = root, env = {}) =>
  execFileSync(cmd, argv, { cwd, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...env } });
const pathEnv = { PATH: `${join(homedir(), ".bun/bin")}:${process.env.PATH}` };
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

// What to build: released variants, or one set of components.
let builds;
if (opt("variant") !== undefined) {
  if (test) throw new Error("a test build is no variant: drop --variant");
  if (opt("with") !== undefined) throw new Error("--variant and --with: pick one");
  const ids = opt("variant") === "all" ? Object.keys(variants) : opt("variant").split(",");
  builds = ids.map((id) => {
    const v = variants[id];
    if (!v) throw new Error(`unknown variant ${id} (variants: ${Object.keys(variants).join(", ")}, all)`);
    return { id, name: v.name, components: v.components, key: join(keyDir, v.key), file: v.file, update: v.update, updateUrl: updateUrl(v), src: bundleUrl(v, pkg.version), dir: v.private ? "dist/owner" : "dist" };
  });
} else {
  if (sign && opt("with") === undefined) throw new Error(`--sign needs --variant=<id>|all (${Object.keys(variants).join(", ")}) or --with=<components>`);
  const key = opt("key") ?? join(keyDir, "signing-key.pem");
  const url = opt("update-url");
  builds = [{
    id: "custom", name: opt("name") ?? "Herdr", components: componentsArg(argv),
    key: isAbsolute(key) ? key : join(process.cwd(), key), file: "herdr-chromeos-custom", dir: "dist",
    update: url ? "update-custom.json" : undefined, updateUrl: url,
    src: url ? new URL(`herdr-chromeos-custom-${pkg.version}.swbn`, url).href : undefined,
  }];
}
if (sign && test) throw new Error("refusing to sign a test build");
// Each key's versions signed before, checked before anything is built.
if (sign) for (const b of builds) {
  b.record = b.key === join(keyDir, "signing-key.pem") ? join(keyDir, "signed-versions") : `${b.key}.signed-versions`;
  const signed = existsSync(b.record) ? readFileSync(b.record, "utf8").split("\n").filter(Boolean) : [];
  const above = signed.filter((v) => compareVersions(v, pkg.version) >= 0);
  if (above.length) throw new Error(`${b.id}: version ${pkg.version} is not above ${above.join(", ")}, signed before with ${b.key}: bump package.json's version, or Chrome cannot install it as an update`);
}

// 1. Doriterm's packages, from its lockfile; the syntax highlighter (rust/syntax)
run(bun, ["install", "--frozen-lockfile", "--ignore-scripts"], doriterm);
run("bun", ["run", "build:syntax"], root, pathEnv);
const doritermRev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: doriterm }).toString().trim();
const herdrAppRev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: join(root, "upstream/herdr-app") }).toString().trim();
const linux = await buildLinux(join(root, "dist/linux"));

for (const b of builds) {
  // 2. The SSH client with this build's components
  run("node", [join(root, "scripts/build-ssh.mjs"), `--with=${b.components.join(",")}`], root, pathEnv);

  // 3. The window and its mods
  rmSync(out, { recursive: true, force: true });
  run(bun, [join(root, "scripts/app-bundle.ts"), out, carriers, "--minify"]);
  cpSync(join(root, "app/index.html"), join(out, "index.html"));
  for (const f of ["trusted-types.js", "style.css"]) cpSync(join(root, "app", f), join(out, "app", f));
  // Gzipped: a web bundle holds its files as they are, and Go's wasm shrinks
  // about 5 times (the owner's 88 MB to 18 MB; a gist file's limit is 100 MiB).
  // The page unpacks it with DecompressionStream (src/ssh/ssh.ts).
  writeFileSync(join(out, "app/herdr-ssh.wasm.gz"), gzipSync(readFileSync(join(root, "dist/herdr-ssh.wasm")), { level: constants.Z_BEST_COMPRESSION }));
  cpSync(join(root, "dist/wasm_exec.js"), join(out, "app/wasm_exec.js"));
  // 4. The in-app Linux, its notices with the app's.
  cpSync(linux, join(out, "linux"), { recursive: true });
  cpSync(join(out, "linux/licenses"), join(out, "licenses"), { recursive: true });
  rmSync(join(out, "linux/licenses"), { recursive: true });
  appendFileSync(join(out, "licenses/NOTICE"), [
    "The in-app Linux's programs (bash, coreutils, grep, sed, less, nano, git",
    "and OpenSSH) and Wasmer's runtime for the browser are Wasmer's registry",
    "packages, each under its own license; THIRD-PARTY-linux.txt lists them",
    "with their sources.",
    "",
  ].join("\n") + "\n");
  mkdirSync(join(out, "icons"), { recursive: true });
  cpSync(join(root, "upstream/herdr-app/assets/icons/herdr-ui-icon-clean.png"), join(out, "icons/herdr.png"));

  mkdirSync(join(out, ".well-known"), { recursive: true });
  writeFileSync(
    join(out, ".well-known/manifest.webmanifest"),
    JSON.stringify(
      {
        name: test ? "Herdr (test build)" : b.name,
        short_name: "Herdr",
        description: "Herdr's terminals and agents on several machines, over SSH: the Herdr app's interface, with Doriterm's client and terminal.",
        version: pkg.version ?? "0.1.0",
        id: "/",
        start_url: "/",
        scope: "/",
        display: "standalone",
        background_color: "#16181b",
        theme_color: "#16181b",
        icons: [{ src: "/icons/herdr.png", sizes: "1024x1024", type: "image/png" }],
        // Chrome checks a user-installed IWA for updates in the background only when its manifest names the update manifest.
        ...(!test && b.updateUrl ? { update_manifest_url: b.updateUrl } : {}),
        permissions_policy: {
          "cross-origin-isolated": ["self"],
          "direct-sockets": ["self"],
          "direct-sockets-private": ["self"],
          "local-network": ["self"],
          "loopback-network": ["self"],
          "clipboard-read": ["self"],
          "clipboard-write": ["self"],
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(out, "app/build.json"), JSON.stringify({ version: pkg.version, variant: test ? "test" : b.id, components: b.components, doriterm: doritermRev, herdrApp: herdrAppRev, carriers, test }, null, 2));
  if (!existsSync(join(out, "app/boot.js"))) throw new Error("boot.js missing");
  console.log(`built ${out} (${test ? "test build" : `variant ${b.id}`}, components ${b.components.join(", ") || "none"}, herdr-app ${herdrAppRev.slice(0, 12)}, Doriterm ${doritermRev.slice(0, 8)}, carriers ${carriers})`);

  if (sign) {
    mkdirSync(join(root, b.dir), { recursive: true });
    const bundle = join(root, b.dir, `${b.file}-${pkg.version}.swbn`);
    run("node", [join(root, "scripts/bundle.mjs"), out, "--key", b.key, "--out", bundle]);
    appendFileSync(b.record, pkg.version + "\n");
    // The IWA update manifest the release publishes beside the bundle (README, Install).
    const manifest = JSON.stringify({ versions: [{ version: pkg.version, src: b.src }] }, null, 2) + "\n";
    if (b.update) writeFileSync(join(root, b.dir, b.update), manifest);
    // The release's update.json, which 0.5.x and 0.6.x were installed from, is the base variant's.
    if (b.id === "base") writeFileSync(join(root, "dist", DEFAULT_UPDATE), manifest);
    console.log(`signed ${b.id} ${pkg.version}: ${bundle}${b.update ? ` and ${b.dir}/${b.update}` : ""}`);
  }
}

/** Orders dotted versions as Chrome does for IWA updates: numerically, part by part. */
function compareVersions(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
