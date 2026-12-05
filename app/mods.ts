// The herdr-app mods the app's window runs, and where the build puts them
// (scripts/app-bundle.ts, scripts/build-iwa.mjs): the main layout's, and the
// overlays they open (PLAN.md, M5, steps 4 and 5). No imports, so the build
// script reads it too.

/** Where the build puts herdr-app's patched defaults. */
export const DEFAULTS = "/dist/herdr-app/defaults/";

export const MODS = ["sheet-tabs", "sheet-side", "sheet-pane", "confirm", "agents", "menu", "new-menu", "toast", "peek", "picker", "prompt", "help", "machine-add"];
