// Export and import (the owner, 2026-12-07): the app's home and the in-app
// core's machines and layouts as plain files in a folder the person picks in
// ChromeOS's files, and back, so another install or variant takes them whole,
// the device key among them, and no machine needs a new line. The files are
// not encrypted: who exports looks after the folder, as with a copy of
// ~/.ssh on a laptop.
//
//   herdr-backup-YYYY-MM-DD/
//     README.txt
//     home/…                 every file of the app's home (~/.ssh/config,
//                            known_hosts, id_ed25519 and its .pub, …)
//     core/machines.json     the in-app core's machines, as it keeps them
//     core/docs.json         its documents (the layouts)
//
// Left out: the older WebCrypto key (no page can read it), the core's
// identity (each install is a viewer of its own), This computer's live
// terminals, and the tailnet device (two installs as one device would fight:
// `tailscale up` again after an import). The WireGuard tunnels' files are in
// the home, so they come along; which tunnels were up does not (`wg-quick
// up` again after an import).

import { entryData, HOME, type AppHome } from "./home.ts";
import type { Kv } from "./store.ts";

export const BACKUP_PREFIX = "herdr-backup-";

const README = `A backup of Herdr on ChromeOS: the app's home (home/) and its machines
and layouts (core/). home/.ssh/id_ed25519 is the device key's private half,
unencrypted: whoever has this folder can log in where that key is
authorized. Keep it where you keep SSH keys, or delete it once imported.

To bring it back: Settings > Machines > Import a backup, and pick this
folder. The import replaces that app's home, machines and layouts.
`;

/** What an export or an import touched. */
export interface BackupResult {
  folder: string;
  files: number;
}

const day = (d: Date) => d.toISOString().slice(0, 10);

async function freeFolder(dir: FileSystemDirectoryHandle, name: string): Promise<FileSystemDirectoryHandle & { name: string }> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`;
    try {
      await dir.getDirectoryHandle(candidate);
    } catch {
      return dir.getDirectoryHandle(candidate, { create: true });
    }
  }
}

async function writeFile(dir: FileSystemDirectoryHandle, path: string, text: string | Uint8Array): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  const file = await dir.getFileHandle(parts.at(-1)!, { create: true });
  const w = await file.createWritable();
  await w.write(text as FileSystemWriteChunkType);
  await w.close();
}

/** Writes the home and the core's machines and documents into a new folder in `dir`. */
export async function exportTo(dir: FileSystemDirectoryHandle, home: AppHome, core: Kv, now = new Date()): Promise<BackupResult> {
  const folder = await freeFolder(dir, `${BACKUP_PREFIX}${day(now)}`);
  let files = 0;
  for (const path of (await home.store.paths()).sort()) {
    const rel = path.slice(HOME.length + 1);
    if (!path.startsWith(`${HOME}/`) || !rel) continue;
    if (path.endsWith("/")) {
      let d: FileSystemDirectoryHandle = await folder.getDirectoryHandle("home", { create: true });
      for (const p of rel.split("/").filter(Boolean)) d = await d.getDirectoryHandle(p, { create: true });
      continue;
    }
    // Bytes as they are: the in-app Linux writes files that are not text.
    const entry = await home.store.entry(path);
    if (entry === undefined) continue;
    await writeFile(folder, `home/${rel}`, entry.data);
    files++;
  }
  await writeFile(folder, "core/machines.json", `${JSON.stringify((await core.get("machines")) ?? [], null, 2)}\n`);
  await writeFile(folder, "core/docs.json", `${JSON.stringify((await core.get("docs")) ?? {}, null, 2)}\n`);
  await writeFile(folder, "README.txt", README);
  return { folder: folder.name, files: files + 2 };
}

/** Every file under `dir`, by its path relative to it; an empty folder as its path ending in `/`. */
async function readTree(dir: FileSystemDirectoryHandle, prefix = ""): Promise<Map<string, string | Uint8Array>> {
  const out = new Map<string, string | Uint8Array>();
  let empty = true;
  for await (const [name, handle] of dir as unknown as AsyncIterable<[string, FileSystemHandle]>) {
    empty = false;
    if (handle.kind === "directory") for (const [p, t] of await readTree(handle as FileSystemDirectoryHandle, `${prefix}${name}/`)) out.set(p, t);
    else out.set(`${prefix}${name}`, entryData(new Uint8Array(await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer())));
  }
  if (empty && prefix) out.set(prefix, "");
  return out;
}

/** The folder of an export: one with home/ and core/machines.json. */
async function isBackup(dir: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await dir.getDirectoryHandle("home");
    await (await dir.getDirectoryHandle("core")).getFileHandle("machines.json");
    return true;
  } catch {
    return false;
  }
}

/**
 * Replaces the home and the core's machines and documents with an export's.
 * The caller reloads the window after: the core reads them at start.
 */
export async function importFrom(dir: FileSystemDirectoryHandle, home: AppHome, core: Kv): Promise<BackupResult> {
  if (!(await isBackup(dir))) throw new Error(`${dir.name} is not a Herdr backup: pick the folder an export made (${BACKUP_PREFIX}…, with home/ and core/ in it)`);
  const files = await readTree(await dir.getDirectoryHandle("home"));
  const core_ = await dir.getDirectoryHandle("core");
  const json = async (name: string, fallback: unknown) => {
    try {
      return JSON.parse(await (await (await core_.getFileHandle(name)).getFile()).text());
    } catch (e) {
      if (name === "machines.json") throw new Error(`core/${name} cannot be read: ${String(e)}`);
      return fallback;
    }
  };
  const machines = await json("machines.json", []);
  const docs = await json("docs.json", {});
  if (!Array.isArray(machines)) throw new Error("core/machines.json is not a list of machines");
  // The home: what the backup has replaces what is here; what it lacks goes.
  const wanted = new Map([...files].map(([rel, text]) => [`${HOME}/${rel}`, text]));
  for (const path of await home.store.paths()) {
    if (!wanted.has(path)) await home.store.swap(path, await home.store.get(path), undefined);
  }
  for (const [path, data] of wanted) {
    if (typeof data !== "string") {
      await home.store.apply([[path, { data, mtime: Date.now() }]]);
      continue;
    }
    for (;;) {
      const now = await home.store.get(path);
      if (now === data || (await home.store.swap(path, now, data))) break;
    }
  }
  await core.put("machines", machines);
  await core.put("docs", docs && typeof docs === "object" ? docs : {});
  return { folder: dir.name, files: files.size + 2 };
}
