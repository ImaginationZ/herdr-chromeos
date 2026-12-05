// `hc machine add` as herdr-app's machine-add mod runs it, with the app's SSH
// (docs/herdr-parity.md, deviations 4 and 5). Before the in-app core's
// `machine.add`, whose dial and hello must answer within 20 s:
// - a typed `user@host[:port]` (or `ssh://…`) gets a `Host` in the app's
//   ~/.ssh/config (app/ssh-config.ts addHost), and the machine is added by
//   that alias under the same name, as a Host picked from the list is;
// - the machine is connected to once, with no time limit on the owner: a
//   first-use host key is asked in the page and written to known_hosts, and
//   a refused device key shows its authorized_keys line with Try again.
// Then the core adds the machine over the connection just made. What the
// mod sees is hc's `--json` result or error; the errors it would answer with
// "run hc machine add in a terminal" (the kinds `auth_failed`, `host_key` …
// or a message naming a password, a host key or a login) never come from
// here, as the question was asked in the page: so the mod takes its quiet
// path unchanged.

import { CoreError, type Core } from "../src/herdr/core.ts";
import { wantsLogin } from "../src/core/machines.ts";
import type { AppHome } from "./home.ts";
import { addressOf, HostKeyChangedError, HostKeyNotTrustedError, type MachineConfig } from "./machine.ts";
import type { Questions } from "./questions.ts";
import type { AppCore } from "./session.ts";
import { addHost, configHosts, parseTarget, resolveTarget } from "./ssh-config.ts";

const fail = (message: string, kind = "unreachable") => new CoreError(`machine.add: ${message}`, kind);

/** The alias a target is added by: a Host written for a typed user, port or URI, or the target itself (a Host, or a host). */
async function aliasFor(app: AppCore, home: AppHome, target: string, name: string | undefined): Promise<{ alias: string; name?: string }> {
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
  const core = app.core.core;
  const taken = (n: string) => n === core.info.name || n === core.info.id || core.machines.some((m) => m.name === n && m.target !== n);
  const alias = await addHost(home, { host: r.host, port: r.port, user: r.user }, taken);
  return { alias, name: name ?? alias };
}

/** Connects once, asking what ssh would ask; resolves when the machine took the device key. */
async function reach(app: AppCore, questions: Questions, alias: string, label: string): Promise<void> {
  let config: MachineConfig;
  try {
    config = await app.lines.resolve(alias);
  } catch (e) {
    throw fail((e as Error).message);
  }
  let error: string | undefined;
  for (;;) {
    try {
      await app.lines.check(config);
      return;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof HostKeyNotTrustedError) throw fail(`not added: the key ${addressOf(config)} presented (${e.presented.fingerprint}) was not trusted`);
      if (e instanceof HostKeyChangedError) {
        throw fail(
          `not added: ${addressOf(config)} presents ${e.presented.type} ${e.presented.fingerprint}, not the key ~/.ssh/known_hosts has for it. If the machine's key did change, remove its line from known_hosts and add it again.`,
        );
      }
      if (!wantsLogin(message)) throw fail(`cannot reach ${alias}: ${message}`);
      if (!(await questions.refused(label, config, error))) {
        throw fail(`not added: ${label} does not take this app's key yet. Add ~/.ssh/id_ed25519.pub to ~/.ssh/authorized_keys for ${config.user} there, then Add again.`);
      }
      error = `${label} still did not accept the key.`;
    }
  }
}

/**
 * The herdr module's Core with `machine.add` done as above; every other call
 * goes to `core` as it is.
 */
export function withMachineAdd(core: Core, app: AppCore, home: AppHome, questions: Questions): Core {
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
      const { alias, name } = await aliasFor(app, home, p.target, typeof p.name === "string" ? p.name : undefined);
      await reach(app, questions, alias, name ?? alias);
      // Added already by that alias: hc's name check would come before its already_added.
      const known = app.core.core.machines.find((m) => m.target === alias);
      if (known) return { name: known.name, target: known.target, state: app.core.core.lines.get(known.id)?.state ?? "connecting" };
      return core.call(method, { ...p, target: alias, ...(name ? { name } : {}) }, timeoutMs);
    },
  };
}
