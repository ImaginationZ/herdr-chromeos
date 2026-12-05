// Builds the herdr module's end-to-end page into dist/herdr-e2e/: the whole
// main layout (src/workspace) over the real module, where the bare import
// "herdr" maps to src/herdr/herdr.ts and the mods are herdr-app's own, from
// the patched copy of its defaults (scripts/herdr-app-defaults.mjs: the
// patches in patches/herdr-app, each for an agreed deviation), unchanged but
// for the storage line the app puts in front of each mod file. The page and
// the mods share one copy of src/kit and src/herdr. The panes' terminals are
// Doriterm's (@wterm/dom, @doriface/ghostty-wasm), resolved from its web
// app's dependencies.
//
//   bun tests/herdr/build.ts

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { patchedDefaults } from "../../scripts/herdr-app-defaults.mjs";

const root = join(import.meta.dir, "../..");
/** Where the patched copy of herdr-app's defaults is written; the page serves it at /herdr-app/defaults/. */
const patched = join(root, "dist/herdr-app");
export const out = join(root, "dist/herdr-e2e");
/** The mods the page runs: the main layout's, and the overlays they open (PLAN.md M5 step 4). */
export const MODS = ["sheet-tabs", "sheet-side", "sheet-pane", "confirm", "agents", "menu", "new-menu", "toast", "peek", "picker", "prompt", "help"];
const web = join(root, "upstream/doriterm/apps/web");

const ALIASES: Record<string, string> = {
  "gpui-kit": join(root, "src/kit/gpui-kit.js"),
  "gpui-base": join(root, "src/kit/gpui-base.js"),
  herdr: join(root, "src/herdr/herdr.ts"),
};

export async function buildE2e(): Promise<string> {
  rmSync(out, { recursive: true, force: true });
  const defaults = patchedDefaults(patched);
  const mods = MODS.filter((m) => existsSync(join(defaults, "mods", m, "main.js")));
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "page/main.js"), ...mods.map((m) => join(defaults, "mods", m, "main.js"))],
    root,
    outdir: out,
    target: "browser",
    format: "esm",
    splitting: true,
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
  if (!result.success) throw new AggregateError(result.logs, "herdr e2e build failed");
  // The defaults' other files (SVGs, icons, mod.json, layouts, keys.json) at their paths.
  const copy = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const from = join(dir, name);
      if (statSync(from).isDirectory()) copy(from);
      else if (!name.endsWith(".js")) {
        const to = join(out, relative(root, from));
        mkdirSync(dirname(to), { recursive: true });
        cpSync(from, to);
      }
    }
  };
  copy(defaults);
  cpSync(join(import.meta.dir, "page/index.html"), join(out, "index.html"));
  cpSync(join(root, "tests/kit/page/style.css"), join(out, "style.css"));
  cpSync(join(root, "app/trusted-types.js"), join(out, "trusted-types.js"));
  cpSync(join(dirname(Bun.resolveSync("@wterm/dom/package.json", web)), "src/terminal.css"), join(out, "terminal.css"));
  // ghostty-vt.wasm where the engine pool asks for it: `../wasm/` from the file its code landed in.
  for (const file of result.outputs.map((o) => o.path).filter((p) => p.endsWith(".js"))) {
    if (!(await Bun.file(file).text()).includes("../wasm/ghostty-vt.wasm")) continue;
    const to = join(dirname(file), "../wasm/ghostty-vt.wasm");
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(root, "upstream/doriterm/packages/ghostty-wasm/wasm/ghostty-vt.wasm"), to);
  }
  mkdirSync(join(out, "fonts"), { recursive: true });
  for (const font of ["Geist.ttf", "JetBrainsMono-Variable.ttf", "JetBrainsMono-Italic-Variable.ttf"]) {
    const f = join(root, "upstream/herdr-app/assets/fonts", font);
    if (existsSync(f)) cpSync(f, join(out, "fonts", font));
  }
  return out;
}

if (import.meta.main) console.log(await buildE2e());
