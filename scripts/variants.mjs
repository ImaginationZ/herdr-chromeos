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
// for Xray, which has none (the owner, 2026-12-07). The owner's variant has
// every tool as it lands, and keeps the signing key,
// the Web Bundle ID and the update manifest that 0.5.x was released with; it
// is published, not advertised. Anyone may build another set (README, *Build
// your own*): node scripts/build-iwa.mjs --with=<ids> --sign.

import { execFileSync } from "node:child_process";

/** Each component: its Go build tag, and what it adds. */
export const components = {
  tailscale: { tag: "herdr_tailscale", what: "Tailscale: the app's own tailnet device, `tailscale` in This computer" },
};

const releases = "https://github.com/ImaginationZ/herdr-chromeos/releases";

/**
 * Each released variant. `key` is relative to ~/.config/herdr-chromeos (never
 * in this repository); `file` names its bundle, `<file>-<version>.swbn`, and
 * `update` its update manifest, both assets of the release `v<version>`.
 */
export const variants = {
  base: { name: "Herdr", components: [], key: "keys/base.pem", file: "herdr-chromeos-base", update: "update-base.json" },
  tailscale: { name: "Herdr (Tailscale)", components: ["tailscale"], key: "keys/tailscale.pem", file: "herdr-chromeos-tailscale", update: "update-tailscale.json" },
  owner: { name: "Herdr", components: ["tailscale"], key: "signing-key.pem", file: "herdr-chromeos", update: "update.json" },
};

/** The update manifest's URL, which Chrome checks in the background. */
export const updateUrl = (v) => `${releases}/latest/download/${v.update}`;

/** A bundle's download URL, which the update manifest names. */
export const bundleUrl = (v, version) => `${releases}/download/v${version}/${v.file}-${version}.swbn`;

/** The Go build tags for a set of components: Tailscale's own (go/cmd/tstags) and theirs. */
export function goTags(ids) {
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
