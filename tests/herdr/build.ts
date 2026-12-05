// Builds the herdr module's end-to-end page into dist/herdr-e2e/: the whole
// main layout (src/workspace) over the real module, with herdr-app's own
// mods and frames from the patched copy of its defaults, bundled as the app bundles
// them (scripts/app-bundle.ts). The panes' terminals are Doriterm's.
//
//   bun tests/herdr/build.ts

import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bundle, root } from "../../scripts/app-bundle.ts";
import { FRAMES, MODS as APP_MODS } from "../../app/mods.ts";

export const out = join(root, "dist/herdr-e2e");
/** The mods the page runs: the app window's (app/mods.ts). */
export const MODS = APP_MODS;

export async function buildE2e(): Promise<string> {
  rmSync(out, { recursive: true, force: true });
  await bundle({ entries: [join(import.meta.dir, "page/main.js")], mods: MODS, frames: FRAMES, out });
  cpSync(join(import.meta.dir, "page/index.html"), join(out, "index.html"));
  cpSync(join(root, "app/style.css"), join(out, "style.css"));
  cpSync(join(root, "app/trusted-types.js"), join(out, "trusted-types.js"));
  return out;
}

if (import.meta.main) console.log(await buildE2e());
