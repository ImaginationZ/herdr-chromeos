// "fs/promises" as herdr-app's mods may import it (defaults/AGENTS.md: "read
// in home, write under ~/.config/herdr-app"), over the app's appHome(). The
// palette frame is the shipped code that uses it: `modPalettes(appHome())`
// lists `mods/` and reads each `mods/<name>/mod.json`. Here the mods are
// the ones the build bundles (app/mods.ts), not files on a disk, so
// `mods/<name>/mod.json` is that mod's mod.json and `mods/<name>/main.js`
// exists for each; anything else under appHome() reads from the app's own
// storage. Only the read functions the shipped code calls are here.

import { appHome, appHomeFile, bundledMods } from "./herdr.ts";

const notFound = (path: string) => Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: "ENOENT" });

/** A path under appHome(), relative to it; null outside. */
function rel(path: string): string | null {
  const root = appHome();
  if (path === root) return "";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1).replace(/\/+$/, "") : null;
}

function modFile(r: string): string | null | undefined {
  const m = /^mods\/([^/]+)\/(mod\.json|main\.js)$/.exec(r);
  if (!m) return undefined;
  const json = bundledMods().json(m[1]!);
  if (json === null) return null;
  return m[2] === "mod.json" ? JSON.stringify(json) : "";
}

export async function readFile(path: string, _encoding?: unknown): Promise<string> {
  const r = rel(String(path));
  if (r === null) throw notFound(path);
  const mod = modFile(r);
  if (mod !== undefined) {
    if (mod === null) throw notFound(path);
    return mod;
  }
  const text = appHomeFile(r);
  if (text === null) throw notFound(path);
  return text;
}

export async function readdir(path: string): Promise<string[]> {
  const r = rel(String(path));
  if (r === "mods") return [...bundledMods().names].sort();
  throw notFound(path);
}

export async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return rel(String(path)) === "mods";
  }
}
