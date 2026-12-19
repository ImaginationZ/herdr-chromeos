// Bundles a page that runs herdr-app's mods (run with bun): the page's
// entry, and each mod's and frame's main.js from the patched copy of
// herdr-app's defaults (scripts/herdr-app-defaults.mjs) as an entry of its
// own, where the bare imports "gpui-kit", "gpui-base" and "herdr" map to
// src/kit and src/herdr/herdr.ts, and the palette's "fs/promises" to
// src/herdr/fs.ts. The page, the mods and the frames share one copy of
// src/kit and src/herdr. Each mod and frame file gets the storage line the
// app puts in front of it (src/herdr/storage.js). Doriterm's packages (@wterm, @doriface: the
// terminal engine, renderer and client) resolve as its web app resolves
// them. Then the defaults' other files (SVGs, icons, mod.json, layouts,
// keys.json), @wterm/dom's terminal.css, ghostty-vt.wasm where the engine
// asks for it, and herdr-app's fonts are copied next to the bundle.
// Used by scripts/build-iwa.mjs (the app) and tests/herdr/build.ts.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { patchedDefaults, patches } from "./herdr-app-defaults.mjs";

export const root = join(import.meta.dir, "..");
/** Where the patched copy of herdr-app's defaults is written; a bundle serves it at /dist/herdr-app/defaults/. */
export const PATCHED = join(root, "dist/herdr-app");
const web = join(root, "upstream/doriterm/apps/web");

const ALIASES: Record<string, string> = {
  "gpui-kit": join(root, "src/kit/gpui-kit.js"),
  "gpui-base": join(root, "src/kit/gpui-base.js"),
  herdr: join(root, "src/herdr/herdr.ts"),
  "fs/promises": join(root, "src/herdr/fs.ts"),
};

export interface BundleOptions {
  /** The page's entry points (paths). */
  entries: string[];
  /** The mods to bundle, by folder name. */
  mods: string[];
  /** The frames to bundle (defaults/frame/<name>), each loaded as `frame-<name>`. */
  frames?: string[];
  out: string;
  minify?: boolean;
  define?: Record<string, string>;
}

/** Bundles into `out`; files keep their paths relative to the repository (app/boot.ts → <out>/app/boot.js). */
export async function bundle(o: BundleOptions): Promise<string[]> {
  const defaults = patchedDefaults(PATCHED);
  const mods = o.mods.filter((m) => existsSync(join(defaults, "mods", m, "main.js")));
  const frames = (o.frames ?? []).filter((f) => existsSync(join(defaults, "frame", f, "main.js")));
  const result = await Bun.build({
    entrypoints: [...o.entries, ...mods.map((m) => join(defaults, "mods", m, "main.js")), ...frames.map((f) => join(defaults, "frame", f, "main.js"))],
    root,
    outdir: o.out,
    target: "browser",
    format: "esm",
    splitting: true,
    minify: o.minify ?? false,
    define: o.define ?? {},
    naming: { entry: "[dir]/[name].[ext]", chunk: "chunks/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    plugins: [{
      name: "herdr-mods",
      setup(build) {
        build.onResolve({ filter: /^(gpui-kit|gpui-base|herdr|fs\/promises)$/ }, (a) => ({ path: ALIASES[a.path]! }));
        // Doriterm's packages, as its web app resolves them.
        build.onResolve({ filter: /^@(wterm|doriface)\// }, (a) => ({ path: Bun.resolveSync(a.path, a.importer.includes("/node_modules/") ? dirname(a.importer) : web) }));
        build.onLoad({ filter: /dist\/herdr-app\/defaults\/(mods|frame)\/[^/]+\/[^/]+\.js$/ }, async (a) => {
          const [kind, folder] = relative(defaults, a.path).split("/");
          const name = kind === "frame" ? `frame-${folder}` : folder;
          const storage = JSON.stringify(join(root, "src/herdr/storage.js"));
          const line = `import { modStorage as __herdrModStorage } from ${storage}; const localStorage = __herdrModStorage(${JSON.stringify(name)}); `;
          return { contents: line + (await Bun.file(a.path).text()), loader: "js" };
        });
      },
    }],
  });
  if (!result.success) throw new AggregateError(result.logs, "bundle failed");
  // The defaults' other files at their paths.
  const copy = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const from = join(dir, name);
      if (statSync(from).isDirectory()) copy(from);
      else if (!name.endsWith(".js")) {
        const to = join(o.out, relative(root, from));
        mkdirSync(dirname(to), { recursive: true });
        cpSync(from, to);
      }
    }
  };
  copy(defaults);
  cpSync(join(dirname(Bun.resolveSync("@wterm/dom/package.json", web)), "src/terminal.css"), join(o.out, "terminal.css"));
  // ghostty-vt.wasm where the engine pool asks for it: `../wasm/` from the file its code landed in.
  for (const file of result.outputs.map((x) => x.path).filter((p) => p.endsWith(".js"))) {
    if (!(await Bun.file(file).text()).includes("../wasm/ghostty-vt.wasm")) continue;
    const to = join(dirname(file), "../wasm/ghostty-vt.wasm");
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(root, "upstream/doriterm/packages/ghostty-wasm/wasm/ghostty-vt.wasm"), to);
  }
  mkdirSync(join(o.out, "fonts"), { recursive: true });
  for (const font of ["Geist.ttf", "GeistMono-Variable.ttf", "GeistMono-Italic-Variable.ttf", "JetBrainsMono-Variable.ttf", "JetBrainsMono-Italic-Variable.ttf"]) {
    const f = join(root, "upstream/herdr-app/assets/fonts", font);
    if (existsSync(f)) cpSync(f, join(o.out, "fonts", font));
  }
  // The alert sounds, where src/herdr/sound.ts plays them.
  mkdirSync(join(o.out, "sounds"), { recursive: true });
  for (const sound of ["done.mp3", "request.mp3"]) cpSync(join(root, "upstream/herdr-app/assets/sounds", sound), join(o.out, "sounds", sound));
  // syntect's module (rust/syntax, `bun run build:syntax`), where src/kit/syntax.js loads it.
  const syntax = join(root, "dist/herdr-syntax.wasm");
  if (!existsSync(syntax)) throw new Error("dist/herdr-syntax.wasm is missing: bun run build:syntax");
  cpSync(syntax, join(o.out, "herdr-syntax.wasm"));
  licenses(o.out);
  return result.outputs.map((x) => x.path);
}

/**
 * licenses/ in the bundle: this project's and Doriterm's AGPL-3.0, herdr-app's
 * Apache-2.0 with a NOTICE that says which of its files the bundle carries and
 * how they were changed (Apache-2.0 §4; herdr-app has no NOTICE file of its
 * own), the fonts' SIL Open Font License texts, and the licenses of the Rust
 * crates and Go modules in the two WebAssembly builds.
 */
export function licenses(out: string): void {
  const dir = join(out, "licenses");
  mkdirSync(dir, { recursive: true });
  const app = join(root, "upstream/herdr-app");
  const files: [string, string][] = [
    [join(root, "LICENSE"), "LICENSE"],
    [join(root, "upstream/doriterm/LICENSE"), "LICENSE-doriterm"],
    [join(app, "LICENSE"), "LICENSE-herdr-app"],
    [join(app, "assets/fonts/OFL.txt"), "OFL-Geist.txt"],
    [join(app, "assets/fonts/OFL-JetBrainsMono.txt"), "OFL-JetBrainsMono.txt"],
    [join(root, "dist/herdr-syntax-notices.txt"), "THIRD-PARTY-rust-syntax.txt"],
    [join(root, "dist/herdr-ssh-notices.txt"), "THIRD-PARTY-go.txt"],
  ];
  for (const [from, to] of files) cpSync(from, join(dir, to));
  // Tailscale and WireGuard are in the wasm only in builds with them (scripts/variants.mjs); its notices say which.
  const goNotices = readFileSync(join(root, "dist/herdr-ssh-notices.txt"), "utf8");
  const tailscale = goNotices.includes("\ntailscale.com ");
  const wireguard = goNotices.includes("\ngolang.zx2c4.com/wireguard ");
  writeFileSync(join(dir, "NOTICE"), [
    "Herdr for ChromeOS",
    "",
    "This app is free software under the GNU Affero General Public License,",
    "version 3 (LICENSE). It runs with Doriterm's terminal and client,",
    "under the same license (LICENSE-doriterm).",
    "",
    "It carries files of herdr-app, by its authors, under the Apache License,",
    "version 2.0 (LICENSE-herdr-app): its defaults (mods, frames, layouts,",
    "keys, icons), its icon, its fonts, and its two alert sounds. The defaults are changed by the",
    "patches below, each of which says what it changes and why; the source of",
    "each is in patches/herdr-app in this project's repository:",
    "",
    ...patches().map((p) => `  ${p}`),
    "",
    "Parts of herdr-app's Rust source are ported to TypeScript in src/herdr,",
    "src/kit and src/workspace, each file saying which.",
    "",
    "herdr-syntax.wasm is herdr-app's syntax highlighter (syntect, MIT, with",
    "its bundled grammars), built from rust/syntax; its crates and their",
    "licenses are in THIRD-PARTY-rust-syntax.txt.",
    "",
    ...(wireguard
      ? [
          `herdr-ssh.wasm is this app's SSH, its shell${tailscale ? ", its tailnet device" : ""} and its WireGuard`,
          "tunnels, built from go with Go's standard library, golang.org/x/crypto,",
          `mvdan.cc/sh${tailscale ? ", Tailscale (tailscale.com, BSD-3-Clause)" : ""} and wireguard-go`,
          "(golang.zx2c4.com/wireguard, MIT, with gVisor); the modules and their",
          "licenses are in THIRD-PARTY-go.txt.",
        ]
      : tailscale
      ? [
          "herdr-ssh.wasm is this app's SSH, its shell and its tailnet device,",
          "built from go with Go's standard library, golang.org/x/crypto,",
          "mvdan.cc/sh and Tailscale (tailscale.com, BSD-3-Clause, with gVisor and",
          "wireguard-go); the modules and their licenses are in THIRD-PARTY-go.txt.",
        ]
      : [
          "herdr-ssh.wasm is this app's SSH and its shell, built from go with Go's",
          "standard library, golang.org/x/crypto and mvdan.cc/sh; the modules and",
          "their licenses are in THIRD-PARTY-go.txt.",
        ]),
    "",
    "The fonts Geist and Geist Mono (OFL-Geist.txt) and JetBrains Mono",
    "(OFL-JetBrainsMono.txt) are under the SIL Open Font License, version 1.1.",
    "",
  ].join("\n"));
}

// bun scripts/app-bundle.ts <out> <carriers> [--minify]: the app (scripts/build-iwa.mjs).
if (import.meta.main) {
  const [out, carriers] = process.argv.slice(2);
  if (!out || !carriers) throw new Error("usage: bun scripts/app-bundle.ts <out> <carriers> [--minify]");
  const { FRAMES, MODS } = await import("../app/mods.ts");
  await bundle({
    entries: [join(root, "app/boot.ts"), join(root, "app/linux/worker.ts")],
    mods: MODS,
    frames: FRAMES,
    out,
    minify: process.argv.includes("--minify"),
    define: { HERDR_CARRIERS: JSON.stringify(carriers) },
  });
  console.log(`bundled ${relative(root, out)}`);
}
