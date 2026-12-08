// Packs a directory into a signed web bundle (.swbn) for an Isolated Web App.
//
//   node scripts/bundle.mjs <dir> [--key <pem>] [--out <file>]
//
// The bundle has no primary URL: Chrome refuses an IWA bundle that has one
// ("Primary URL must not be present"). Every file is served at its path under
// isolated-app://<id>/, and / serves index.html. The key defaults to
// ~/.config/herdr-chromeos/signing-key.pem (mode 600); a key that is not
// there yet is made on first use. A key decides the app's identity (each
// variant has its own: scripts/variants.mjs), so keep it, and never in this
// repository (PLAN.md, Setup). It is separate from every SSH key.

import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, relative, sep } from "node:path";
import * as wbn from "wbn";
import * as wbnSign from "wbn-sign";

const args = process.argv.slice(2);
const dir = args[0];
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
if (!dir) {
  console.error("usage: node scripts/bundle.mjs <dir> [--key <pem>] [--out <file>]");
  process.exit(2);
}
const keyDir = join(homedir(), ".config", "herdr-chromeos");
const keyPath = opt("--key", join(keyDir, "signing-key.pem"));
const out = opt("--out", "dist/herdr-chromeos.swbn");

if (!existsSync(keyPath)) {
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  console.log(`made a signing key: ${keyPath} (back it up: it is the app's identity)`);
}

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm", ".gz": "application/gzip",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".map": "application/json",
  ".pfb": "application/x-font-type1", // pdf.js standard fonts
  // herdr-app's defaults (the mods' sounds, AGENTS.md, herdr.d.ts and its
  // icons' licenses) and the license files, read as data: never run.
  ".mp3": "audio/mpeg",
  ".md": "text/markdown; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  "": "text/plain; charset=utf-8",
};
// Files a web host reads, not the app: left out of the bundle.
const SKIP = new Set(["/_headers", "/robots.txt", "/manifest.webmanifest"]);

function* files(root) {
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else yield p;
  }
}

const builder = new wbn.BundleBuilder();
let count = 0;
for (const p of files(dir)) {
  const path = "/" + relative(dir, p).split(sep).join("/");
  if (SKIP.has(path)) continue;
  const type = types[extname(p)];
  if (!type) throw new Error(`no content type for ${path}`);
  const headers = { "Content-Type": type };
  const body = readFileSync(p);
  builder.addExchange(path, 200, headers, body);
  if (path === "/index.html") builder.addExchange("/", 200, headers, body);
  count++;
}
const unsigned = builder.createBundle();

const key = wbnSign.parsePemKey(readFileSync(keyPath, "utf-8"));
const signed = await wbnSign.SignedWebBundle.fromWebBundle(unsigned, [new wbnSign.NodeCryptoSigningStrategy(key)]);
writeFileSync(out, signed.getSignedWebBundleBytes());
console.log(`${count} files → ${out}`);
console.log(`Web Bundle ID: ${signed.getWebBundleId()}`);
