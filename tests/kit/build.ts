// Builds the mods spike page into dist/kit-spike/, the way an IWA build would:
// bun's bundler maps the bare imports "gpui-kit", "gpui-base" and "herdr" to
// src/kit and src/herdr (an inline import map is not allowed under the IWA's
// script-src 'self'), and hands each mod module its own `localStorage`
// (src/herdr/storage.js). The mod files themselves are not changed: the
// storage line is put in front of the first line, so line numbers stay.
//
//   bun tests/kit/build.ts

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "../..");
const kit = join(root, "tests/kit");
const home = join(kit, "fixtures/home");
export const out = join(root, "dist/kit-spike");
/** The read-only herdr-app checkout, for its UI font and the fixtures' check. */
export const herdrApp = process.env.HERDR_APP ?? join(import.meta.dir, "../../upstream/herdr-app");

const ALIASES: Record<string, string> = {
  "gpui-kit": join(root, "src/kit/gpui-kit.js"),
  "gpui-base": join(root, "src/kit/gpui-base.js"),
  herdr: join(root, "tests/kit/page/fake-herdr.js"),
};

const mods = readdirSync(join(home, "mods")).filter((m) => existsSync(join(home, "mods", m, "main.js")));

export async function buildSpike(): Promise<string> {
  rmSync(out, { recursive: true, force: true });
  const result = await Bun.build({
    entrypoints: [join(kit, "page/main.js"), ...mods.map((m) => join(home, "mods", m, "main.js"))],
    root: kit,
    outdir: out,
    target: "browser",
    format: "esm",
    splitting: true, // one copy of src/kit and src/herdr, shared by the page and every mod
    naming: { entry: "[dir]/[name].[ext]", chunk: "chunks/[name]-[hash].[ext]" },
    plugins: [{
      name: "herdr-mods",
      setup(build) {
        build.onResolve({ filter: /^(gpui-kit|gpui-base|herdr)$/ }, (a) => ({ path: ALIASES[a.path] }));
        build.onLoad({ filter: /fixtures\/home\/mods\/[^/]+\/[^/]+\.js$/ }, async (a) => {
          const name = relative(join(home, "mods"), a.path).split("/")[0];
          const storage = JSON.stringify(join(root, "src/herdr/storage.js"));
          const line = `import { modStorage as __herdrModStorage } from ${storage}; const localStorage = __herdrModStorage(${JSON.stringify(name)}); `;
          return { contents: line + (await Bun.file(a.path).text()), loader: "js" };
        });
      },
    }],
  });
  if (!result.success) throw new AggregateError(result.logs, "kit spike build failed");
  // The app home's other files (SVGs, icons, theme, layout) at their paths, and the page.
  const copy = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const from = join(dir, name);
      if (statSync(from).isDirectory()) copy(from);
      else if (!name.endsWith(".js")) {
        const to = join(out, relative(kit, from));
        mkdirSync(join(to, ".."), { recursive: true });
        cpSync(from, to);
      }
    }
  };
  copy(home);
  for (const f of ["index.html", "style.css", "importmap.html", "importmap-probe.js"]) cpSync(join(kit, "page", f), join(out, f));
  // syntect's module, where src/kit/syntax.js loads it (bun run build:syntax).
  cpSync(join(root, "dist/herdr-syntax.wasm"), join(out, "herdr-syntax.wasm"));
  // GPUI draws herdr-app's mods in Geist (settings.rs:576). Not kept in this repository: taken from the checkout.
  const font = join(herdrApp, "assets/fonts/Geist.ttf");
  if (existsSync(font)) {
    mkdirSync(join(out, "fonts"), { recursive: true });
    cpSync(font, join(out, "fonts/Geist.ttf"));
  }
  return out;
}

if (import.meta.main) console.log(await buildSpike());
