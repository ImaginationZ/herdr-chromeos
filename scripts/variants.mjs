// The app's components and the variants released with them (the owner,
// 2026-12-07; docs/glossary.md, *variant*).
//
// A component is a network tool built into herdr-ssh.wasm under its own Go
// build tag: its code, its shell command and its dial path. A build without
// it has none of that, and is that much smaller. A variant is a released app
// with a set of components: its own signing key, so its own Web Bundle ID,
// data and update manifest. Variants install side by side and share nothing.
//
// The public variants are the base (no network tool) and one per tool, but
// for Xray, which has none (the owner, 2026-12-07). The release's
// update.json is the base variant's too. The owner's variant has every tool
// as it lands, its own key, and is published only in a secret gist, named
// in ~/.config/herdr-chromeos/owner.json and never in this repository
// (scripts/publish-owner.mjs). Anyone may build another set (README, *Build
// your own*): node scripts/build-iwa.mjs --with=<ids> --sign.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { preparePatchedModules } from "./patched-modules.mjs";

/** Each component: its Go build tag, and what it adds. */
export const components = {
  tailscale: { tag: "herdr_tailscale", what: "Tailscale: the app's own tailnet device, `tailscale` in This computer" },
  wireguard: { tag: "herdr_wireguard", what: "WireGuard: wg-quick's tunnels over Direct Sockets UDP, `wg-quick` and `wg` in This computer" },
  xray: { tag: "herdr_xray", what: "Xray: upstream Xray-core from a config.json, `xray` in This computer; no public variant" },
};

const releases = "https://github.com/ImaginationZ/herdr-chromeos/releases";

/**
 * Each released variant. `key` is relative to ~/.config/herdr-chromeos (never
 * in this repository); `file` names its bundle, `<file>-<version>.swbn`, and
 * `update` its update manifest, both assets of the release `v<version>`; a
 * `private` one's go to dist/owner/ and its gist instead.
 */
export const variants = {
  base: { name: "Herdr", components: [], key: "keys/base.pem", file: "herdr-chromeos-base", update: "update-base.json" },
  tailscale: { name: "Herdr (Tailscale)", components: ["tailscale"], key: "keys/tailscale.pem", file: "herdr-chromeos-tailscale", update: "update-tailscale.json" },
  wireguard: { name: "Herdr (WireGuard)", components: ["wireguard"], key: "keys/wireguard.pem", file: "herdr-chromeos-wireguard", update: "update-wireguard.json" },
  owner: { name: "Herdr", components: ["tailscale", "wireguard", "xray"], key: "keys/owner.pem", file: "herdr-chromeos-owner", update: "update.json", private: true },
};

/** The public update.json: the base variant's manifest, under the name 0.5.x and 0.6.x were installed from. */
export const DEFAULT_UPDATE = "update.json";

/** Where the owner's variant is published: ~/.config/herdr-chromeos/owner.json, `{ "user", "gist" }`. */
export function ownerGist() {
  const p = join(homedir(), ".config/herdr-chromeos/owner.json");
  if (!existsSync(p)) throw new Error(`the owner's variant needs ${p} ({ "user", "gist" }): node scripts/publish-owner.mjs --create makes it`);
  const { user, gist } = JSON.parse(readFileSync(p, "utf8"));
  if (!/^[A-Za-z0-9-]+$/.test(user ?? "") || !/^[0-9a-f]{20,}$/.test(gist ?? "")) throw new Error(`${p}: user and gist are not a GitHub login and a gist id`);
  return { user, gist, raw: `https://gist.githubusercontent.com/${user}/${gist}/raw` };
}

/** The update manifest's URL, which Chrome checks in the background. */
export const updateUrl = (v) => (v.private ? `${ownerGist().raw}/${v.update}` : `${releases}/latest/download/${v.update}`);

/** A bundle's download URL, which the update manifest names. */
export const bundleUrl = (v, version) => (v.private ? `${ownerGist().raw}/${v.file}-${version}.swbn` : `${releases}/download/v${version}/${v.file}-${version}.swbn`);

/**
 * The Go build tags for a set of components: Tailscale's own (go/cmd/tstags) and theirs. Every go
 * command in go/ needs the patched modules go/go.mod replaces (scripts/patched-modules.mjs): this makes them first.
 */
export function goTags(ids) {
  preparePatchedModules();
  const go = new URL("../go", import.meta.url).pathname;
  const ts = execFileSync("go", ["run", "./cmd/tstags"], { cwd: go, encoding: "utf-8" }).trim();
  return [ts, ...ids.map((id) => components[id].tag)].join(",");
}

/** Checks a list of component ids; returns them in the table's order. */
export function checkComponents(ids) {
  for (const id of ids) if (!components[id]) throw new Error(`unknown component ${id} (components: ${Object.keys(components).join(", ")})`);
  return Object.keys(components).filter((id) => ids.includes(id));
}

/** Parses `--with=a,b` (none: every component; `--with=` alone: none). */
export function componentsArg(argv) {
  const a = argv.find((x) => x.startsWith("--with="));
  if (a === undefined) return Object.keys(components);
  return checkComponents(a.slice("--with=".length).split(",").filter(Boolean));
}
