// Builds the Isolated Web App's files into dist/iwa/ (and, with --sign, the
// signed bundle dist/herdr-chromeos-<version>.swbn, copied to
// dist/herdr-chromeos.swbn):
//
//   node scripts/build-iwa.mjs [--test] [--sign] [--carriers=<ids>]
//
// 1. Installs Doriterm's dependencies from its lockfile: the window uses its
//    hc client, its ghostty terminal and its renderer, not its web app.
// 2. Builds go/wasm (the SSH client).
// 3. Copies herdr-app's defaults with patches/herdr-app applied to
//    dist/herdr-app (scripts/herdr-app-defaults.mjs), and bundles
//    app/boot.ts with the mods the window runs (app/mods.ts) into dist/iwa
//    (scripts/app-bundle.ts), with app/index.html, the SSH module, the
//    fonts, herdr-app's icon and the IWA manifest.
// --carriers=<ids> picks the carriers, in order of preference (src/carrier):
// direct-sockets (the default: an IWA), websocket-relay (an ordinary web page
// through a relay). --test is a test build: Direct Sockets, then the relay
// (the tests' same-origin bridge), signed never.
//
// Chrome installs a newer build over the installed one as an update, keeping
// the app's data (its device key among it), only when its version is higher
// (WICG isolated-web-apps, Updates.md). So --sign refuses a version not above
// every one signed before, as recorded in ~/.config/herdr-chromeos/signed-versions
// beside the signing key: bump package.json's version first.

import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = new Set(process.argv.slice(2));
const test = args.has("--test");
const carriersArg = process.argv.slice(2).find((a) => a.startsWith("--carriers="));
const carriers = carriersArg ? carriersArg.slice("--carriers=".length) : test ? "direct-sockets,websocket-relay" : "direct-sockets";
for (const id of carriers.split(",")) if (!["direct-sockets", "websocket-relay"].includes(id)) throw new Error(`unknown carrier ${id}`);
const root = new URL("..", import.meta.url).pathname;
const doriterm = join(root, "upstream/doriterm");
const out = join(root, "dist/iwa");
const bun = process.env.BUN ?? join(homedir(), ".bun/bin/bun");
const run = (cmd, argv, cwd = root, env = {}) =>
  execFileSync(cmd, argv, { cwd, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...env } });

// 1. Doriterm's packages, from its lockfile
run(bun, ["install", "--frozen-lockfile", "--ignore-scripts"], doriterm);

// 2. The SSH client and the syntax highlighter (rust/syntax)
run("bun", ["run", "build:ssh"], root, { PATH: `${join(homedir(), ".bun/bin")}:${process.env.PATH}` });
run("bun", ["run", "build:syntax"], root, { PATH: `${join(homedir(), ".bun/bin")}:${process.env.PATH}` });

// 3. The window and its mods
rmSync(out, { recursive: true, force: true });
run(bun, [join(root, "scripts/app-bundle.ts"), out, carriers, "--minify"]);
cpSync(join(root, "app/index.html"), join(out, "index.html"));
for (const f of ["trusted-types.js", "style.css"]) cpSync(join(root, "app", f), join(out, "app", f));
cpSync(join(root, "dist/herdr-ssh.wasm"), join(out, "app/herdr-ssh.wasm"));
cpSync(join(root, "dist/wasm_exec.js"), join(out, "app/wasm_exec.js"));
mkdirSync(join(out, "icons"), { recursive: true });
cpSync(join(root, "upstream/herdr-app/assets/icons/herdr-ui-icon-clean.png"), join(out, "icons/herdr.png"));

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const doritermRev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: doriterm }).toString().trim();
const herdrAppRev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: join(root, "upstream/herdr-app") }).toString().trim();
mkdirSync(join(out, ".well-known"), { recursive: true });
writeFileSync(
  join(out, ".well-known/manifest.webmanifest"),
  JSON.stringify(
    {
      name: test ? "Herdr (test build)" : "Herdr",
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
      ...(test ? {} : { update_manifest_url: "https://github.com/ImaginationZ/herdr-chromeos/releases/latest/download/update.json" }),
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
writeFileSync(join(out, "app/build.json"), JSON.stringify({ version: pkg.version, doriterm: doritermRev, herdrApp: herdrAppRev, carriers, test }, null, 2));
console.log(`built ${out} (herdr-app ${herdrAppRev.slice(0, 12)}, Doriterm ${doritermRev.slice(0, 8)}, carriers ${carriers}${test ? ", test build" : ""})`);

if (args.has("--sign")) {
  if (test) throw new Error("refusing to sign a test build");
  const record = join(homedir(), ".config/herdr-chromeos/signed-versions");
  const signed = existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : [];
  const above = signed.filter((v) => compareVersions(v, pkg.version) >= 0);
  if (above.length) throw new Error(`version ${pkg.version} is not above ${above.join(", ")}, signed before: bump package.json's version, or Chrome cannot install it as an update`);
  const bundle = join(root, `dist/herdr-chromeos-${pkg.version}.swbn`);
  run("node", [join(root, "scripts/bundle.mjs"), out, "--out", bundle]);
  cpSync(bundle, join(root, "dist/herdr-chromeos.swbn"));
  appendFileSync(record, pkg.version + "\n");
  // The IWA update manifest the release publishes beside the bundle (README, Install).
  const src = `https://github.com/ImaginationZ/herdr-chromeos/releases/download/v${pkg.version}/herdr-chromeos-${pkg.version}.swbn`;
  writeFileSync(join(root, "dist/update.json"), JSON.stringify({ versions: [{ version: pkg.version, src }] }, null, 2) + "\n");
  console.log(`signed ${pkg.version}: ${bundle}`);
}

/** Orders dotted versions as Chrome does for IWA updates: numerically, part by part. */
function compareVersions(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
if (!existsSync(join(out, "app/boot.js"))) throw new Error("boot.js missing");
