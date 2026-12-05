// `hc machine add` as herdr-app's machine-add mod runs it, with the app's SSH
// (docs/herdr-parity.md, deviations 4 and 5). Before the in-app core's
// `machine.add`:
// - a typed `user@host[:port]` (or `ssh://…`) gets a `Host` in the app's
//   ~/.ssh/config (app/ssh-config.ts addHost), and the machine is added by
//   that alias under the same name, as a Host picked from the list is;
// - the machine is connected to once, asking nothing, as hc's mod runs
//   `hc machine add` with no terminal: a host key known_hosts does not have,
//   or a machine that wants more than the device key, fails as ssh fails
//   with BatchMode, and the mod's message says to run `hc machine add` in a
//   terminal (This computer's, where go/shell asks what ssh asks).
// Then the core adds the machine over the connection just made. What the
// mod sees is hc's `--json` result or error.

import { CoreError, type Core } from "../src/herdr/core.ts";
import type { InAppCore } from "../src/core/index.ts";
import { wantsLogin } from "../src/core/machines.ts";
import type { AppHome } from "./home.ts";
import { HostKeyChangedError, HostKeyNotTrustedError, type MachineConfig } from "./machine.ts";
import type { AppCore } from "./session.ts";
import { addHost, configHosts, parseTarget, resolveTarget } from "./ssh-config.ts";

const fail = (message: string, kind = "unreachable") => new CoreError(`machine.add: ${message}`, kind);

/** The alias a target is added by: a Host written for a typed user, port or URI, or the target itself (a Host, or a host). */
export async function aliasFor(inApp: InAppCore, home: AppHome, target: string, name: string | undefined): Promise<{ alias: string; name?: string }> {
  let t;
  try {
    t = parseTarget(target);
  } catch (e) {
    throw fail((e as Error).message);
  }
  const typed = t.user !== undefined || t.port !== undefined || target.startsWith("ssh://");
  if (!typed) return { alias: target, ...(name ? { name } : {}) };
  // A target that names a Host as it is (`user@alias` where the Host says the same) adds that Host.
  const hosts = await configHosts(home);
  let r;
  try {
    r = await resolveTarget(home, target);
  } catch (e) {
    throw fail((e as Error).message);
  }
  if (hosts.some((h) => h.alias === t.host || h.aliases.includes(t.host))) {
    const asHost = await resolveTarget(home, t.host).catch(() => undefined);
    if (asHost && asHost.host === r.host && asHost.port === r.port && asHost.user === r.user) return { alias: t.host, ...(name ? { name } : {}) };
  }
  const core = inApp.core;
  const taken = (n: string) => n === core.info.name || n === core.info.id || core.machines.some((m) => m.name === n && m.target !== n);
  const alias = await addHost(home, { host: r.host, port: r.port, user: r.user }, taken);
  return { alias, name: name ?? alias };
}

/**
 * Connects once, asking nothing; resolves when the machine took the device
 * key. The errors are hc's when ssh runs with no terminal (machines.rs
 * `dial`): a login a person must type is `needs_login`; an unknown or
 * changed host key is ssh's "Host key verification failed.".
 */
async function reach(app: AppCore, alias: string): Promise<void> {
  let config: MachineConfig;
  try {
    config = await app.lines.resolve(alias);
  } catch (e) {
    throw fail((e as Error).message);
  }
  try {
    await app.lines.check(config);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof HostKeyNotTrustedError || e instanceof HostKeyChangedError) {
      throw fail(`cannot reach ${alias}: ${e instanceof HostKeyChangedError ? `${e.message} ` : ""}Host key verification failed.`);
    }
    if (wantsLogin(message)) {
      throw new CoreError(`machine.add: ${alias} wants a login typed by a person (a password or a code) (run \`hc machine add ${alias}\` in a terminal)`, "needs_login");
    }
    throw fail(`cannot reach ${alias}: ${message}`);
  }
}

/**
 * The herdr module's Core with `machine.add` done as above; every other call
 * goes to `core` as it is.
 */
export function withMachineAdd(core: Core, app: AppCore, home: AppHome): Core {
  return {
    get hello() {
      return core.hello;
    },
    subscribe: () => core.subscribe(),
    close: () => core.close(),
    async call(method, params = {}, timeoutMs) {
      if (method !== "machine.add") return core.call(method, params, timeoutMs);
      const p = { ...(params as Record<string, unknown>) };
      if (typeof p.target !== "string" || p.via !== undefined) return core.call(method, params, timeoutMs);
      const { alias, name } = await aliasFor(app.core, home, p.target, typeof p.name === "string" ? p.name : undefined);
      await reach(app, alias);
      // Added already by that alias: hc's name check would come before its already_added.
      const known = app.core.core.machines.find((m) => m.target === alias);
      if (known) return { name: known.name, target: known.target, state: app.core.core.lines.get(known.id)?.state ?? "connecting" };
      return core.call(method, { ...p, target: alias, ...(name ? { name } : {}) }, timeoutMs);
    },
  };
}
