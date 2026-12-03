// Builds the Isolated Web App's files into dist/iwa/ (and, with --sign, the
// signed bundle dist/herdr-chromeos-<version>.swbn, copied to
// dist/herdr-chromeos.swbn):
//
//   node scripts/build-iwa.mjs [--test] [--sign] [--skip-doriterm]
//
// 1. Applies patches/*.patch to upstream/doriterm (idempotent), then builds
//    Doriterm's apps/web from its lockfile, unchanged otherwise.
// 2. Builds go/wasm (the SSH client) and app/boot.ts (this project's entry).
// 3. Copies Doriterm's build, adds app/ and the IWA manifest, and points
//    index.html at app/boot.ts, which starts Doriterm's main module itself.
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
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = new Set(process.argv.slice(2));
const test = args.has("--test");
const carriersArg = process.argv.slice(2).find((a) => a.startsWith("--carriers="));
const carriers = carriersArg ? carriersArg.slice("--carriers=".length) : test ? "direct-sockets,websocket-relay" : "direct-sockets";
for (const id of carriers.split(",")) if (!["direct-sockets", "websocket-relay"].includes(id)) throw new Error(`unknown carrier ${id}`);
const root = new URL("..", import.meta.url).pathname;
const doriterm = join(root, "upstream/doriterm");
const web = join(doriterm, "apps/web");
const out = join(root, "dist/iwa");
const bun = process.env.BUN ?? join(homedir(), ".bun/bin/bun");
const run = (cmd, argv, cwd = root, env = {}) =>
  execFileSync(cmd, argv, { cwd, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...env } });

// 1. Doriterm, with this project's patches
for (const name of readdirSync(join(root, "patches")).filter((n) => n.endsWith(".patch")).sort()) {
  const patch = join(root, "patches", name);
  try {
    execFileSync("git", ["apply", "--reverse", "--check", patch], { cwd: doriterm, stdio: "ignore" });
    console.log(`patch ${name}: already applied`);
  } catch {
    run("git", ["apply", "--check", patch], doriterm);
    run("git", ["apply", patch], doriterm);
    console.log(`patch ${name}: applied`);
  }
}
if (!args.has("--skip-doriterm")) {
  run(bun, ["install", "--frozen-lockfile", "--ignore-scripts"], doriterm);
  run(bun, ["run", "build"], web);
}

// 2. The SSH client and this project's entry
run("bun", ["run", "build:ssh"], root, { PATH: `${join(homedir(), ".bun/bin")}:${process.env.PATH}` });
rmSync(out, { recursive: true, force: true });
cpSync(join(web, "dist"), out, { recursive: true });
mkdirSync(join(out, "herdr"), { recursive: true });
run(bun, [
  "build", join(root, "app/boot.ts"),
  "--target=browser", "--format=esm", "--minify",
  `--define=HERDR_CARRIERS=${JSON.stringify(carriers)}`,
  "--outfile", join(out, "herdr/boot.js"),
]);
cpSync(join(root, "app/trusted-types.js"), join(out, "herdr/trusted-types.js"));
cpSync(join(root, "dist/herdr-ssh.wasm"), join(out, "herdr/herdr-ssh.wasm"));
cpSync(join(root, "dist/wasm_exec.js"), join(out, "herdr/wasm_exec.js"));

// 3. index.html: our scripts first, Doriterm's main started by boot.js
const indexPath = join(out, "index.html");
let html = readFileSync(indexPath, "utf8");
const main = /<script type="module" crossorigin src="(\/assets\/index-[^"]+\.js)"><\/script>/.exec(html);
if (!main) throw new Error("Doriterm's index.html has no main module script: its build changed; update build-iwa.mjs");
html = html.replace(
  main[0],
  [
    `<meta name="doriterm-main" content="${main[1]}" />`,
    `<meta name="herdr-ssh-wasm" content="/herdr/herdr-ssh.wasm" />`,
    `<script type="module" src="/herdr/boot.js"></script>`,
  ].join("\n    "),
);
html = html.replace(/<meta charset="UTF-8" \/>/, (m) => `${m}\n    <script src="/herdr/trusted-types.js"></script>\n    <script src="/herdr/wasm_exec.js"></script>`);
html = html.replace(/\s*<link rel="manifest" href="\/manifest.webmanifest">/, "");
writeFileSync(indexPath, html);

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const doritermRev = execFileSync("git", ["rev-parse", "HEAD"], { cwd: doriterm }).toString().trim();
mkdirSync(join(out, ".well-known"), { recursive: true });
writeFileSync(
  join(out, ".well-known/manifest.webmanifest"),
  JSON.stringify(
    {
      name: test ? "Herdr (test build)" : "Herdr",
      short_name: "Herdr",
      description: "Herdr's terminals and agents on several machines, over SSH. Doriterm's client.",
      version: pkg.version ?? "0.1.0",
      id: "/",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#0f1115",
      theme_color: "#0f1115",
      icons: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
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
writeFileSync(join(out, "herdr/build.json"), JSON.stringify({ version: pkg.version, doriterm: doritermRev, carriers, test }, null, 2));
console.log(`built ${out} (Doriterm ${doritermRev.slice(0, 8)}, carriers ${carriers}${test ? ", test build" : ""})`);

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
  console.log(`signed ${pkg.version}: ${bundle}`);
}

/** Orders dotted versions as Chrome does for IWA updates: numerically, part by part. */
function compareVersions(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
if (!existsSync(join(out, "herdr/boot.js"))) throw new Error("boot.js missing");
