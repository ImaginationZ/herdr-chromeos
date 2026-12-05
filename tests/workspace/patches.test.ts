// The mod patches (patches/herdr-app, scripts/herdr-app-defaults.mjs): each
// applies to herdr-app's defaults, on a copy, and makes only its change.

import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchedDefaults, patches } from "../../scripts/herdr-app-defaults.mjs";

const UPSTREAM = new URL("../../upstream/herdr-app/defaults/", import.meta.url).pathname;

test("the patches apply to a copy and leave the submodule as it is", () => {
  expect(patches()).toEqual(["0001-sheet-side-no-this-computer.patch", "0002-search-key-name.patch"]);
  const out = mkdtempSync(join(tmpdir(), "herdr-app-"));
  try {
    const dir = patchedDefaults(out);
    const read = (base: string, p: string) => readFileSync(join(base, p), "utf8");
    // Deviation 2: no "This computer" group, row or footer label.
    expect(read(UPSTREAM, "mods/sheet-side/spaces.js")).toContain("[null, ...remote]");
    expect(read(dir, "mods/sheet-side/spaces.js")).not.toContain("[null, ...remote]");
    expect(read(dir, "mods/sheet-side/menus.js")).not.toContain("new Map([[null, null]])");
    expect(read(dir, "mods/sheet-side/main.js")).toContain('machine ?? "Machines"');
    // Deviation 13: the platform key is Search.
    for (const m of ["help/main.js", "new-menu/main.js", "menu/main.js", "sheet-side/menus.js"]) {
      expect(read(UPSTREAM, `mods/${m}`)).toContain('platform: "Super"');
      expect(read(dir, `mods/${m}`)).toContain('platform: "Search"');
      expect(read(dir, `mods/${m}`)).not.toContain('platform: "Super"');
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
