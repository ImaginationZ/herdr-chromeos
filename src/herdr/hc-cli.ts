// hc(args) for mods (herdr.d.ts: "Runs `hc` (herdr-core) with the given
// arguments"). The app has no hc binary, so the verbs the shipped mods run
// are answered by the in-app core's own methods, with hc's `--json` output:
//   hc machine ls --json                                   machine.list
//   hc machine add <target> [--via] [--name N] [--session S] [--temp] --json   machine.add
//   hc machine rm <name> --json                            machine.rm
//   hc machine login <name> --json                         machine.connect
//   hc machine rename <name> <new name> --json             machine.rename
//   hc machine update <name> --json                        machine.exec there (deviation 6)
//   hc label <terminal> key=value...                       terminal.label
// An error is `{"error":{kind,message,hint}}` with code 1, as `--json` prints
// it; anything else answers code 2 and says it isn't available here.

import type { Core } from "./core.ts";
import { CoreError } from "./core.ts";
import { VERSION } from "../core/version.ts";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

const ok = (value: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(value) + "\n", stderr: "" });
const usage = (args: string[]): ExecResult => ({ code: 2, stdout: "", stderr: `hc ${args.join(" ")}: not available in Herdr for ChromeOS (only machine ls, add, rm, login, rename and update, and label)\n` });

function flags(rest: string[]): { positional: string[]; named: Map<string, string | true>; json: boolean } {
  const positional: string[] = [];
  const named = new Map<string, string | true>();
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--json") json = true;
    else if (a === "--via" || a === "--temp") named.set(a, true);
    else if (a === "--name" || a === "--session") named.set(a, rest[++i] ?? "");
    else positional.push(a);
  }
  return { positional, named, json };
}

export async function hc(core: Core, args: string[]): Promise<ExecResult> {
  const [verb, sub, ...rest] = args;
  try {
    if (verb === "machine" && sub === "ls") return ok(await core.call("machine.list", {}));
    if (verb === "machine" && sub === "add") {
      const { positional, named } = flags(rest);
      const target = positional[0];
      if (!target) return { code: 2, stdout: "", stderr: "hc machine add: a target is needed\n" };
      const params: Record<string, unknown> = named.has("--via") ? { via: target } : { target };
      if (named.get("--name")) params.name = named.get("--name");
      if (named.get("--session")) params.session = named.get("--session");
      if (named.has("--temp")) params.temporary = true;
      return ok(await core.call("machine.add", params, 60_000));
    }
    if (verb === "machine" && sub === "rm") {
      const { positional } = flags(rest);
      if (!positional[0]) return { code: 2, stdout: "", stderr: "hc machine rm: a machine name is needed\n" };
      return ok(await core.call("machine.rm", { machine: positional[0] }));
    }
    if (verb === "machine" && sub === "rename") {
      const { positional } = flags(rest);
      if (!positional[0] || !positional[1]) return { code: 2, stdout: "", stderr: "hc machine rename: the machine's name and its new name are needed\n" };
      return ok(await core.call("machine.rename", { machine: positional[0], new_name: positional[1] }));
    }
    if (verb === "machine" && sub === "update") {
      const { positional } = flags(rest);
      if (!positional[0]) return { code: 2, stdout: "", stderr: "hc machine update: a machine name is needed\n" };
      return ok(await updateMachine(core, positional[0]));
    }
    if (verb === "machine" && sub === "login") {
      // hc's login reconnects once the machine takes the key; the app's SSH has
      // only the device key, so a login here is a reconnect (deviation 3).
      const { positional } = flags(rest);
      if (!positional[0]) return { code: 2, stdout: "", stderr: "hc machine login: a machine name is needed\n" };
      return ok(await core.call("machine.connect", { machine: positional[0] }, 60_000));
    }
    if (verb === "label" && sub) {
      const labels: Record<string, string> = {};
      for (const kv of flags(rest).positional) {
        const i = kv.indexOf("=");
        if (i <= 0) return { code: 2, stdout: "", stderr: `hc label: ${kv} is not key=value\n` };
        labels[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return ok(await core.call("terminal.label", { terminal: sub, labels }));
    }
  } catch (e) {
    const err = e as CoreError & { hint?: string };
    // hc's own message, without the method our client puts in front.
    const message = (err.message ?? String(e)).replace(/^[a-z]+\.[a-z_]+: /, "");
    return { code: 1, stdout: JSON.stringify({ error: { kind: err.kind ?? "internal", message } }) + "\n", stderr: "" };
  }
  return usage(args);
}

/** hc's own installer, as herdr-app runs it on Linux (src/setup.rs LINUX_CORE_INSTALL). */
export const INSTALLER = "curl -fsSL https://releases.herdr.dev/core/install.sh | sh";

/**
 * What `hc machine update` runs on the machine (deviation 6): its own
 * `hc update`, to at least the in-app core's version (src/core/runtime.ts),
 * or hc's installer when its hc has no `update` yet. hc is found as the
 * machine's shell finds it, else in ~/.local/bin, where the installer puts it.
 */
export const UPDATE_SCRIPT = [
  'hc=$(command -v hc 2>/dev/null || echo "$HOME/.local/bin/hc")',
  'if "$hc" update --help >/dev/null 2>&1; then exec "$hc" update --version "$1" --json; fi',
  INSTALLER,
].join("\n");

const decode = (s: unknown) => {
  if (typeof s !== "string" || s === "") return "";
  return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
};

/**
 * `hc machine update <name>`: herdr-app copies its own hc there; the in-app
 * core has none to copy, so the machine updates itself. Its hc restarts, so
 * the line drops and comes back: the result is the version the machine's hc
 * gives once it is connected again, as hc's `--json` result gives `version`.
 */
async function updateMachine(core: Core, name: string): Promise<{ name: string; version: string }> {
  const listed = (await core.call("machine.list", {}))?.machines ?? [];
  if (!listed.some((m: { name?: string }) => m.name === name)) throw new CoreError(`machine.update: no machine ${JSON.stringify(name)} (hc machine ls)`, "not_found");
  let failure: string | null = null;
  try {
    const r = await core.call("machine.exec", { argv: ["sh", "-c", UPDATE_SCRIPT, "sh", VERSION], cwd: null, on: name, timeout: 600 }, 605_000);
    if (typeof r?.code === "number" && r.code !== 0) {
      const out = `${decode(r.stderr)}\n${decode(r.stdout)}`.trim();
      let message = out;
      try {
        message = JSON.parse(decode(r.stdout) || decode(r.stderr))?.error?.message ?? out;
      } catch {}
      failure = `the update on ${name} failed (exit ${r.code})${message ? `: ${message.split("\n").slice(-3).join(" ")}` : ""}`;
    }
  } catch {
    // hc there restarted under its own exec, and the line dropped: the version it comes back with tells.
  }
  if (failure) throw new CoreError(`machine.update: ${failure}`, "update_failed");
  await core.call("machine.connect", { machine: name }, 60_000).catch(() => null);
  const after = ((await core.call("machine.list", {}))?.machines ?? []).find((m: { name?: string }) => m.name === name);
  return { name, version: typeof after?.version === "string" ? after.version : "" };
}
