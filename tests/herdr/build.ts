// Builds the herdr module's end-to-end page into dist/herdr-e2e/, as the kit
// spike's build does (tests/kit/build.ts), but with the real module: the bare
// import "herdr" maps to src/herdr/herdr.ts, and the mods are herdr-app's own
// (upstream/herdr-app/defaults/mods), unchanged but for the storage line the
// app puts in front of each mod file. The page and the mods share one copy of
// src/kit and src/herdr.
//
//   bun tests/herdr/build.ts

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "../..");
const defaults = join(root, "upstream/herdr-app/defaults");
export const out = join(root, "dist/herdr-e2e");
/** The mods the page runs. */
export const MODS = ["sheet-tabs", "confirm", "sheet-side"];

const ALIASES: Record<string, string> = {
  "gpui-kit": join(root, "src/kit/gpui-kit.js"),
  "gpui-base": join(root, "src/kit/gpui-base.js"),
  herdr: join(root, "src/herdr/herdr.ts"),
};

export async function buildE2e(): Promise<string> {
  rmSync(out, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "page/main.js"), ...MODS.map((m) => join(defaults, "mods", m, "main.js"))],
    root,
    outdir: out,
    target: "browser",
    format: "esm",
    splitting: true,
    naming: { entry: "[dir]/[name].[ext]", chunk: "chunks/[name]-[hash].[ext]" },
    plugins: [{
      name: "herdr-mods",
      setup(build) {
        build.onResolve({ filter: /^(gpui-kit|gpui-base|herdr)$/ }, (a) => ({ path: ALIASES[a.path] }));
        build.onLoad({ filter: /upstream\/herdr-app\/defaults\/mods\/[^/]+\/[^/]+\.js$/ }, async (a) => {
          const name = relative(join(defaults, "mods"), a.path).split("/")[0];
          const storage = JSON.stringify(join(root, "src/herdr/storage.js"));
          const line = `import { modStorage as __herdrModStorage } from ${storage}; const localStorage = __herdrModStorage(${JSON.stringify(name)}); `;
          return { contents: line + (await Bun.file(a.path).text()), loader: "js" };
        });
      },
    }],
  });
  if (!result.success) throw new AggregateError(result.logs, "herdr e2e build failed");
  // The defaults' other files (SVGs, icons, mod.json, layouts) at their paths.
  const copy = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const from = join(dir, name);
      if (statSync(from).isDirectory()) copy(from);
      else if (!name.endsWith(".js")) {
        const to = join(out, relative(root, from));
        mkdirSync(join(to, ".."), { recursive: true });
        cpSync(from, to);
      }
    }
  };
  copy(defaults);
  cpSync(join(import.meta.dir, "page/index.html"), join(out, "index.html"));
  cpSync(join(root, "tests/kit/page/style.css"), join(out, "style.css"));
  const font = join(root, "upstream/herdr-app/assets/fonts/Geist.ttf");
  if (existsSync(font)) {
    mkdirSync(join(out, "fonts"), { recursive: true });
    cpSync(font, join(out, "fonts/Geist.ttf"));
  }
  return out;
}

if (import.meta.main) console.log(await buildE2e());
