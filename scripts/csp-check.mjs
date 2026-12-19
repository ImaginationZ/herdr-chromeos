// Loads a built web app under an Isolated Web App's content security policy
// and reports every violation, Trusted Types failure and page error.
//
//   node scripts/csp-check.mjs <dist> [--wait <ms>] [--json]
//
// Chrome gives every IWA the policy below (developer.chrome.com/docs/iwa,
// "Content Security Policy") and cross-origin isolation. A plain HTTP server
// cannot reproduce the isolated-app:// scheme, so this check covers the
// policy only; the install and Direct Sockets are checked in native Chrome.
// Exit status 1 when anything was reported.

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { chromium } from "playwright";

export const IWA_CSP = [
  "base-uri 'none'",
  "default-src 'self'",
  "object-src 'none'",
  "frame-src 'self' https: blob: data:",
  "connect-src 'self' https: wss: blob: data:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "img-src 'self' https: blob: data:",
  "media-src 'self' https: blob: data:",
  "font-src 'self' blob: data:",
  "style-src 'self' 'unsafe-inline'",
  "require-trusted-types-for 'script'",
  "frame-ancestors 'self'",
].join("; ");

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".txt": "text/plain",
  ".map": "application/json", ".pdf": "application/pdf", ".mp3": "audio/mpeg",
};

// In an unprivileged container with no GPU, Chromium's SwiftShader GPU process
// starts but never produces a frame: no requestAnimationFrame, no
// screenshot. Without the GPU, frames run (60 per second). Read 2026-11-30.
export const LAUNCH_ARGS = ["--disable-gpu", "--disable-software-rasterizer"];

export function serve(dir) {
  const root = resolve(dir);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let path = normalize(join(root, decodeURIComponent(url.pathname)));
    if (!path.startsWith(root)) { res.writeHead(403).end(); return; }
    try {
      if ((await stat(path)).isDirectory()) path = join(path, "index.html");
    } catch {
      path = join(root, "index.html"); // the app's own routes
    }
    try {
      const body = await readFile(path);
      res.writeHead(200, {
        "Content-Type": TYPES[extname(path)] ?? "application/octet-stream",
        "Content-Security-Policy": IWA_CSP,
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

export async function check(dir, { waitMs = 4000, page: drive } = {}) {
  const server = await serve(dir);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ args: LAUNCH_ARGS });
  const findings = [];
  try {
    const page = await browser.newPage();
    page.on("console", (m) => { if (m.type() === "error") findings.push({ kind: "console", text: m.text() }); });
    page.on("pageerror", (e) => findings.push({ kind: "pageerror", text: String(e?.stack ?? e).split("\n").slice(0, 3).join(" | ") }));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => {
        console.error(`CSP ${e.effectiveDirective} blocked ${e.blockedURI || "(inline)"} at ${e.sourceFile}:${e.lineNumber} sample=${e.sample}`);
      });
    });
    await page.goto(origin + "/", { waitUntil: "load" });
    if (drive) await drive(page);
    await page.waitForTimeout(waitMs);
    const isolated = await page.evaluate(() => self.crossOriginIsolated);
    if (!isolated) findings.push({ kind: "setup", text: "page is not cross-origin isolated" });
    return { findings, title: await page.title() };
  } finally {
    await browser.close();
    server.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dir = args[0];
  if (!dir) { console.error("usage: node scripts/csp-check.mjs <dist> [--wait <ms>] [--json]"); process.exit(2); }
  const i = args.indexOf("--wait");
  const { findings, title } = await check(dir, { waitMs: i >= 0 ? Number(args[i + 1]) : 4000 });
  if (args.includes("--json")) console.log(JSON.stringify(findings, null, 2));
  else {
    console.log(`title: ${title}`);
    for (const f of findings) console.log(`${f.kind}: ${f.text}`);
    console.log(findings.length ? `${findings.length} findings` : "no findings");
  }
  process.exit(findings.length ? 1 : 0);
}
