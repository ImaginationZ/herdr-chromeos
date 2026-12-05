// Bundles a page that runs herdr-app's mods (run with bun): the page's
// entry, and each mod's main.js from the patched copy of herdr-app's
// defaults (scripts/herdr-app-defaults.mjs) as an entry of its own, where
// the bare imports "gpui-kit", "gpui-base" and "herdr" map to src/kit and
// src/herdr/herdr.ts. The page and the mods share one copy of src/kit and
// src/herdr. Each mod file gets the storage line the app puts in front of
// it (src/herdr/storage.js). Doriterm's packages (@wterm, @doriface: the
// terminal engine, renderer and client) resolve as its web app resolves
// them. Then the defaults' other files (SVGs, icons, mod.json, layouts,
// keys.json), @wterm/dom's terminal.css, ghostty-vt.wasm where the engine
// asks for it, and herdr-app's fonts are copied next to the bundle.
// Used by scripts/build-iwa.mjs (the app) and tests/herdr/build.ts.

import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { patchedDefaults } from "./herdr-app-defaults.mjs";

export const root = join(import.meta.dir, "..");
/** Where the patched copy of herdr-app's defaults is written; a bundle serves it at /dist/herdr-app/defaults/. */
export const PATCHED = join(root, "dist/herdr-app");
const web = join(root, "upstream/doriterm/apps/web");

const ALIASES: Record<string, string> = {
  "gpui-kit": join(root, "src/kit/gpui-kit.js"),
  "gpui-base": join(root, "src/kit/gpui-base.js"),
  herdr: join(root, "src/herdr/herdr.ts"),
};

export interface BundleOptions {
  /** The page's entry points (paths). */
  entries: string[];
  /** The mods to bundle, by folder name. */
  mods: string[];
  out: string;
  minify?: boolean;
  define?: Record<string, string>;
}

/** Bundles into `out`; files keep their paths relative to the repository (app/boot.ts → <out>/app/boot.js). */
export async function bundle(o: BundleOptions): Promise<string[]> {
  const defaults = patchedDefaults(PATCHED);
  const mods = o.mods.filter((m) => existsSync(join(defaults, "mods", m, "main.js")));
  const result = await Bun.build({
    entrypoints: [...o.entries, ...mods.map((m) => join(defaults, "mods", m, "main.js"))],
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
        build.onResolve({ filter: /^(gpui-kit|gpui-base|herdr)$/ }, (a) => ({ path: ALIASES[a.path]! }));
        // Doriterm's packages, as its web app resolves them.
        build.onResolve({ filter: /^@(wterm|doriface)\// }, (a) => ({ path: Bun.resolveSync(a.path, a.importer.includes("/node_modules/") ? dirname(a.importer) : web) }));
        build.onLoad({ filter: /dist\/herdr-app\/defaults\/mods\/[^/]+\/[^/]+\.js$/ }, async (a) => {
          const name = relative(join(defaults, "mods"), a.path).split("/")[0];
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
  for (const font of ["Geist.ttf", "JetBrainsMono-Variable.ttf", "JetBrainsMono-Italic-Variable.ttf"]) {
    const f = join(root, "upstream/herdr-app/assets/fonts", font);
    if (existsSync(f)) cpSync(f, join(o.out, "fonts", font));
  }
  return result.outputs.map((x) => x.path);
}

// bun scripts/app-bundle.ts <out> <carriers> [--minify]: the app (scripts/build-iwa.mjs).
if (import.meta.main) {
  const [out, carriers] = process.argv.slice(2);
  if (!out || !carriers) throw new Error("usage: bun scripts/app-bundle.ts <out> <carriers> [--minify]");
  const { MODS } = await import("../app/mods.ts");
  await bundle({
    entries: [join(root, "app/boot.ts")],
    mods: MODS,
    out,
    minify: process.argv.includes("--minify"),
    define: { HERDR_CARRIERS: JSON.stringify(carriers) },
  });
  console.log(`bundled ${relative(root, out)}`);
}
