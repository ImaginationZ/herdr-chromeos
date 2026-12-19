/// <reference path="./text.d.ts" />
// The `herdr` module mods import: herdr-app's defaults/herdr.d.ts at
// a5b0c75000d0, over src/herdr/window.ts (the port of window.rs) and an
// HcConnection to the in-app core. Readers follow herdr-app src/mods.rs:
// they return a copy of the published value and record a live read on the
// copy that made it (`LiveReads`), so that copy renders again when the value
// changes. run() checks its arguments at once (a mod's run throws on a bad
// one) and queues the command, which lands after the caller returns.
//
// What the app has no counterpart for is cut as docs/herdr-parity.md says:
// This computer runs terminals only (exec without `on` runs in the app's
// shell, with its own programs only, where the app gives `thisComputer`, and
// fails otherwise; knownAgents without `on` lists every agent, none
// installed; its files are the app's home, deviation 9), the system's
// pickers, fonts beyond the app's (deviation 8), telemetry and feedback (11),
// and the updater (10: this project's versions and notes).
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

// deno-lint-ignore-file no-explicit-any
import { play as playBundled } from "./sound.ts";
import { setBadge as showBadge } from "./badge.ts";
import * as SN from "./system-notify.ts";
import { asCopy, currentCopy, invalidate } from "../kit/host.js";
import { APP_HOME, AppHome, HOME, LIMIT, browserKeyValue, memoryKeyValue, type KeyValue } from "./apphome.ts";
import { listing } from "./commands.ts";
import { coreOver, type Core } from "./core.ts";
import { hc as hcCli, type ExecResult } from "./hc-cli.ts";
import * as P from "./programs.ts";
import * as S from "./settings.ts";
import * as N from "./notes.ts";
import { AppWindow, CUT, type WindowHooks } from "./window.ts";
import { VERSION as CORE_VERSION } from "../core/version.ts";
import type { HcConnection } from "../../upstream/doriterm/packages/client/src/connection.ts";
import PACKAGE from "../../package.json" with { type: "json" };
import CHANGELOG from "../../CHANGELOG.md" with { type: "text" };

export type { ExecResult };

let app: AppWindow | null = null;
let files: AppHome | null = null;
let homeFiles: HomeReader | null = null;
let homeWriter: HerdrOptions["homeWriter"] | null = null;
let modNames: string[] = [];
let modJsonOf: (name: string) => unknown = () => null;

/** The app's own home as mods read it (app/home.ts homeReader): `home()` and readTextFile there, nothing that writes. */
export interface HomeReader {
  readonly home: string;
  readTextFile(path: string): Promise<string | null>;
}

export interface HerdrOptions {
  /** The connection to the in-app core (Doriterm's HcConnection), or a Core over one. */
  connection?: HcConnection;
  core?: Core;
  /** Where appHome() keeps its files: localStorage in the app, memory by default. */
  storage?: KeyValue | Storage;
  hooks?: WindowHooks;
  tickMs?: number;
  window?: Record<string, unknown>;
  systemDark?: boolean;
  /** The app's home (docs/herdr-parity.md, deviations 4 and 9); without it, an empty one at HOME. */
  home?: HomeReader;
  /** Rows of an attached terminal view (the page's terminals), for terminalRows(). */
  terminalRows?: (terminal: string, from: number, count: number) => TerminalRows | null;
  /**
   * The write side of the app's home (app/home.ts AppHome.writeTextFile, a
   * compare-and-swap): only the Settings frame writes there, to edit
   * ~/.ssh/config (deviation 4). Without it, nothing under home() is written.
   */
  homeWriter?: { writeTextFile(path: string, text: string, expected: string | null): Promise<void> };
  /** The mods the build bundles, as `mods/` lists them (src/herdr/fs.ts). */
  mods?: string[];
  /** This computer's exec; without it, exec without `on` fails. */
  thisComputer?: ThisComputer;
  /** This app's export and import of its home, machines and layouts (deviation 16, app/backup.ts). */
  backup?: Backup;
  /** Settings > Network: the network components this build has (deviation 17, app/network.ts). */
  network?: Network;
  /** This app's version (package.json) and its CHANGELOG.md text (deviation 10); by default, the repository's. */
  version?: string;
  changelog?: string;
}

export interface TerminalRows {
  total: number;
  rows: { cells: { text: string; wide: boolean }[]; wrapped: boolean }[];
}

let rowsOf: HerdrOptions["terminalRows"] = undefined;
let computer: ThisComputer | null = null;
let backup: Backup | null = null;
let network: Network | null = null;

/**
 * Export and import (deviation 16): each opens ChromeOS's folder picker and
 * resolves what it did, in words, or null when the picker was dismissed. An
 * import reloads the window after it.
 */
export interface Backup {
  exportTo(): Promise<string | null>;
  importFrom(): Promise<string | null>;
}

/**
 * Settings > Network (deviation 17): the network components this build has
 * (`tailscale`, `wireguard`, `xray`; none: no page), each one's state now,
 * and its actions, over the same device, tunnels and service as This
 * computer's shell (app/network.ts).
 */
export interface Network {
  readonly components: string[];
  status(): Promise<Record<string, unknown>>;
  run(component: string, action: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** What exec resolves on this computer, as on a machine. */
export interface ThisComputerExec {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** This computer beyond its terminals (docs/herdr-parity.md, deviation 2): exec in the app's shell. */
export interface ThisComputer {
  exec(argv: string[], cwd: string | null, timeoutMs: number): Promise<ThisComputerExec>;
}

/** Starts the module's window over the core. The mods' readers serve it from then on. */
export function startHerdr(o: HerdrOptions): AppWindow {
  const core = o.core ?? coreOver(o.connection!);
  const kv: KeyValue = !o.storage ? memoryKeyValue() : "getItem" in o.storage ? browserKeyValue(o.storage as Storage) : (o.storage as KeyValue);
  files = new AppHome(kv);
  homeFiles = o.home ?? null;
  rowsOf = o.terminalRows;
  computer = o.thisComputer ?? null;
  backup = o.backup ?? null;
  network = o.network ?? null;
  homeWriter = o.homeWriter ?? null;
  modNames = o.mods ?? [];
  const hooks = o.hooks ?? {};
  modJsonOf = (name) => hooks.modJson?.(name) ?? null;
  app = new AppWindow({
    core,
    home: files,
    tickMs: o.tickMs,
    window: o.window,
    systemDark: o.systemDark,
    version: o.version ?? PACKAGE.version,
    notes: N.parse(o.changelog ?? (CHANGELOG as unknown as string)),
    hooks: {
      ...hooks,
      changed(key) {
        if (key === "shared") invalidate();
        else invalidate((copy: any) => copy.reads.has(key));
        hooks.changed?.(key);
      },
    },
  });
  app.start();
  return app;
}

export function stopHerdr(): void {
  app?.stop();
  app = null;
}

const w = (): AppWindow => {
  if (!app) throw new Error("herdr: the app has not started (startHerdr)");
  return app;
};

function read<T>(key: string, value: T): T {
  currentCopy()?.reads.add(key);
  return value === undefined || value === null ? (value as T) : structuredClone(value);
}

const live = (key: string) => read(key, w().value(key));

// ---- the machine and files --------------------------------------------------

/** This computer runs terminals only, each the app's shell: no program runs there for a mod (deviation 2). */
const noComputer = (what: string) => Promise.reject(new Error(`${what} without \`on\` runs on this computer, which runs terminals only in Herdr for ChromeOS: pass a machine (see docs/herdr-parity.md)`));

function execLimit(options: any): number {
  const t = options?.timeout;
  if (t === undefined || t === null) return 30_000;
  if (typeof t === "number" && Number.isFinite(t) && t > 0) return Math.min(t, 600_000);
  throw new Error("timeout must be a positive number of milliseconds");
}

const b64 = (s: unknown) => {
  if (typeof s !== "string" || s === "") return "";
  const bin = atob(s);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

async function remote(machine: string, command: string, args: string[], cwd: string | null, limitMs: number): Promise<ExecResult> {
  let v: any;
  try {
    v = await w().core.call("machine.exec", { argv: [command, ...args], cwd, on: machine, timeout: Math.max(1, Math.ceil(limitMs / 1000)) }, limitMs + 5_000);
  } catch (e) {
    throw new Error((e as Error).message.replace(/^machine\.exec: /, ""));
  }
  if (v?.timed_out === true) throw new Error(`${command} took longer than ${limitMs / 1000} s on ${machine} and was stopped`);
  return { code: typeof v?.code === "number" ? v.code : -1, stdout: b64(v?.stdout), stderr: b64(v?.stderr) };
}

function execNow(command: string, args: string[] = [], options: { cwd?: string; on?: string | null; timeout?: number } = {}): Promise<ExecResult> {
  let limit: number;
  try {
    limit = execLimit(options);
  } catch (e) {
    return Promise.reject(e);
  }
  if (!options?.on) return computer ? local(command, args, options?.cwd ?? null, limit) : noComputer("exec");
  return remote(options.on, command, args, options.cwd ?? null, limit);
}

/** exec on this computer: in the app's shell, with its own programs only (deviation 2). */
async function local(command: string, args: string[], cwd: string | null, limitMs: number): Promise<ExecResult> {
  const r = await computer!.exec([command, ...args], cwd, limitMs);
  if (r.timedOut) throw new Error(`${command} took longer than ${limitMs / 1000} s on this computer and was stopped`);
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

// What a mod awaits settles as its copy (src/kit/host.js asCopy), so props() and live reads work after the await.
export const exec = (command: string, args: string[] = [], options: { cwd?: string; on?: string | null; timeout?: number } = {}): Promise<ExecResult> =>
  asCopy(execNow(command, args, options));
export const hc = (args: string[]): Promise<ExecResult> => asCopy(hcCli(w().core, args));
export const home = (): string => homeFiles?.home ?? HOME;
export const appHome = (): string => APP_HOME;
export const checking = (): boolean => false;

export const readTextFile = (path: string, options: { on?: string | null } = {}): Promise<string | null> => asCopy(readNow(path, options));

async function readNow(path: string, options: { on?: string | null } = {}): Promise<string | null> {
  if (options?.on) {
    const script = 'test -f "$1" || { [ "${OS-}" = Windows_NT ] && exit 127; exit 1; }\n        exec head -c "$2" -- "$1"';
    const r = await remote(options.on, "sh", ["-c", script, "sh", path, String(LIMIT + 1)], null, 30_000);
    if (r.code !== 0) return null;
    if (new TextEncoder().encode(r.stdout).length > LIMIT) throw new Error("Text file exceeds 1 MiB");
    return r.stdout;
  }
  const h = homes();
  const rel = AppHome.relative(path);
  if (rel !== null) return h.read(rel);
  if (homeFiles) return homeFiles.readTextFile(path);
  if (path === HOME || path.startsWith(`${HOME}/`)) return h.readHome(path.slice(HOME.length + 1));
  return null;
}

export const writeTextFile = (path: string, text: string, expected: string | null): Promise<null> => asCopy(writeNow(path, text, expected));

async function writeNow(path: string, text: string, expected: string | null): Promise<null> {
  const rel = AppHome.relative(path);
  if (rel === null && homeWriter && sshConfig(path)) {
    // Settings edits ~/.ssh/config in the app's home (deviation 4): the one
    // file of that home a mod may write (deviation 9). Not gated by the copy's
    // name: the write runs after an await, where no copy is current.
    await homeWriter.writeTextFile(path, text, expected);
    return null;
  }
  if (rel === null || rel === "") throw new Error(`Only files under appHome() (${APP_HOME}) can be written in Herdr for ChromeOS`);
  homes().write(rel, text, expected);
  return null;
}

const sshConfig = (path: string) => path === `${home()}/.ssh/config` || path === "~/.ssh/config";

/** A file under appHome() by its relative path, or null (src/herdr/fs.ts). */
export const appHomeFile = (rel: string): string | null => homes().read(rel);

/** The mods the build bundles, and each one's mod.json (src/herdr/fs.ts). */
export const bundledMods = () => ({ names: modNames, json: (name: string) => (modNames.includes(name) ? modJsonOf(name) : null) });

const homes = (): AppHome => {
  if (!files) throw new Error("herdr: the app has not started (startHerdr)");
  return files;
};

const agentChecks = new Map<string, { at: number; commands: string; found: string[] }>();

export const knownAgents = (options: { on?: string | null } = {}) => asCopy(knownNow(options));

async function knownNow(options: { on?: string | null } = {}) {
  const on = options?.on;
  const list = P.startable();
  // No agent runs on this computer: each is listed, none installed (deviation 2).
  if (!on) return list.map((a) => ({ ...a, installed: false }));
  const commands = list.map((a) => a.run[0]!).filter(Boolean);
  const key = commands.join("\0");
  const cached = agentChecks.get(on);
  let found: string[];
  if (cached && Date.now() - cached.at < 60_000 && cached.commands === key) found = cached.found;
  else {
    const argv = P.check(commands);
    const r = await remote(on, argv[0]!, argv.slice(1), null, 30_000);
    if (r.code !== 0 || !r.stdout.split("\n").includes("herdr-check-complete")) throw new Error(`could not check installed agents (exit ${r.code}): ${r.stderr.trim()}`);
    const has = new Set(r.stdout.split("herdr-has:").slice(1).map((s) => s.trim().split(/\s+/)[0]));
    found = commands.filter((c) => has.has(c));
    agentChecks.set(on, { at: Date.now(), commands: key, found });
  }
  return list.map((a) => ({ ...a, installed: found.includes(a.run[0]!) }));
}

// Settings' Backup group (deviation 16).
export const exportBackup = (): Promise<string | null> => asCopy(backup ? backup.exportTo() : Promise.reject(new Error("This app has no export here.")));
export const importBackup = (): Promise<string | null> => asCopy(backup ? backup.importFrom() : Promise.reject(new Error("This app has no import here.")));
// Settings' Network page (deviation 17): none in a build without network components.
export const networkComponents = (): string[] => [...(network?.components ?? [])];
export const networkStatus = (): Promise<Record<string, unknown>> => asCopy(network ? network.status() : Promise.resolve({}));
export const networkRun = (component: string, action: string, args: Record<string, unknown> = {}): Promise<unknown> =>
  asCopy(network ? network.run(component, action, args) : Promise.reject(new Error("This app has no network components here.")));
export const pickFolder = (_o?: unknown): Promise<string | null> => asCopy(Promise.resolve(null));
export const pickFiles = (_o?: unknown): Promise<string[] | null> => asCopy(Promise.resolve(null));
export const playSound = (sound: string): null => {
  playBundled(String(sound));
  return null;
};

// ---- commands -----------------------------------------------------------------

export function run(name: string, args: Record<string, unknown> = {}): null {
  if (typeof name !== "string") throw new TypeError("run(name, args): name is a string");
  const error = AppWindow.check(name, args ?? null);
  if (error) throw new Error(error);
  void w().run(name, args ?? null);
  return null;
}

// ---- the model -------------------------------------------------------------------

export const machines = () => live("machines") ?? [];
export const spaces = () => live("spaces") ?? [];
export const agents = () => live("agents") ?? [];
export const panes = () => live("panes") ?? [];
export const terminals = () => live("terminals") ?? [];
export const focused = () => live("focused");
export function terminalRows(terminal: string, from: number, count: number): TerminalRows | null {
  const whole = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0;
  if (typeof terminal !== "string") throw new TypeError("terminalRows(terminal, from, count): terminal is a string");
  if (!whole(from) || !whole(count)) throw new TypeError("terminalRows: from and count are nonnegative whole numbers");
  return rowsOf?.(terminal, from, Math.min(count, 128)) ?? null;
}

export function setAgentOrder(addresses: string[]): null {
  w().agentOrder = Array.isArray(addresses) ? addresses.filter((a) => typeof a === "string") : null;
  return null;
}

export const layout = () => live("layout");
export const layoutOptions = () => live("layout_options") ?? {};
export const layouts = (): string[] => ["main"];
/**
 * main.json's options need no mod the app lacks, so none is unavailable
 * (herdr-app gives this to the Settings frame only, mods.rs:1627).
 */
export const unavailableLayoutOptions = () => ({});
/** Every command the app runs: the ones it does not (window.ts CUT, each a deviation) are left out. */
export const commands = () => listing().filter((c) => !CUT.has(c.name));
// Null before the window starts: Settings reads window()?.platform when its
// module loads, which herdr-app does with its window up and the app before.
export const window = () => (app ? live("window") : null);
export const setWindowTitle = (title: string | null): null => {
  if (typeof document !== "undefined") document.title = title ?? "Herdr";
  return null;
};
export const setBadge = (text: string | null): null => {
  showBadge(text);
  return null;
};
// System notifications a mod posts (herdr-app b0e6d7d, mods.rs systemNotify): tagged with the mod's name, so two
// mods never replace each other's, and a click goes back to the mod that posted it.
const modName = (): string => String((currentCopy() as any)?.name ?? "");

export const systemNotify = (notification: { tag: string; title: string; body?: string }): null => {
  const n = (notification ?? {}) as Record<string, unknown>;
  const field = (k: string) => (typeof n[k] === "string" ? (n[k] as string) : "");
  const [tag, title] = [field("tag"), field("title")];
  if (!tag || !title) throw new Error("systemNotify needs { tag, title }");
  const system = SN.systemTag(modName(), tag);
  SN.show({ tag: system, title, body: field("body") }, () => SN.clicked(system));
  return null;
};

export const withdrawSystemNotification = (tag: string): null => {
  SN.dismiss(SN.systemTag(modName(), String(tag)));
  return null;
};

/** The next click on a notification this mod posted; clicks while none waits are kept, in order. */
const clickQueues = new Map<object, { tags: string[]; waiting: ((tag: string) => void) | null; stop: () => void }>();
export function nextSystemNotificationClick(): Promise<{ tag: string }> {
  const copy = currentCopy();
  if (!copy) return new Promise(() => {});
  let q = clickQueues.get(copy);
  if (!q) {
    const queue = { tags: [] as string[], waiting: null as ((tag: string) => void) | null, stop: () => {} };
    clickQueues.set(copy, (q = queue));
    queue.stop = SN.listen(String((copy as any).name ?? ""), (tag) => {
      if (queue.waiting) {
        const ok = queue.waiting;
        queue.waiting = null;
        ok(tag);
      } else queue.tags.push(tag);
    });
  }
  const queue = q;
  const next = queue.tags.shift();
  return asCopy(next !== undefined ? Promise.resolve({ tag: next }) : new Promise<{ tag: string }>((ok) => (queue.waiting = (tag) => ok({ tag }))), copy);
}
export const placement = () => null;
export const theme = () => live("theme") ?? {};

export function themes() {
  const h = homes();
  const readFile = (p: string) => h.read(p);
  const names = [...S.PRESETS, ...h.list("themes/").filter((p) => p.endsWith(".json")).map((p) => p.slice(7, -5))];
  return names.flatMap((name) => {
    try {
      const [p, colors] = S.palette(name, readFile);
      return [{ name, light: S.isLight(p.background), colors: S.resolve(p, colors) }];
    } catch {
      return [];
    }
  });
}

/** Deviation 8: the fonts the app bundles (app/index.html, app/style.css), and the system's default monospace. */
export const fonts = (): string[] => ["Geist", "Geist Mono", S.DEFAULT_FONT, "monospace"];

/**
 * Deviation 10: this app's version and notes (CHANGELOG.md); no updater, so
 * nothing is ready, checked or checking. `core.version` is the hc version the
 * in-app core follows (src/core/runtime.ts): Settings > Machines offers Update
 * for a machine whose hc is older, as herdr-app does against its own core.
 */
export const updates = () => ({
  app: { version: w().version, ready: null, updates: false },
  notes: structuredClone(w().notes),
  core: { version: CORE_VERSION, managed: null, ready: null, updating: false, error: null },
  checked: null,
  checks: false,
  checking: false,
});
export const presentUpdateNotes = (v: string[]): null => {
  if (Array.isArray(v)) w().presentNotes(v.filter((x) => typeof x === "string"));
  return null;
};
export const telemetry = () => null;
const noFeedback = () => {
  throw new Error("Feedback is not sent from Herdr for ChromeOS (docs/herdr-parity.md, deviation 11)");
};
export const feedbackPreview = (_m: string, _e: string, _i?: number) => ({ body: null, available: false });
export const feedbackPasteImage = () => null;
export const feedbackPickImages = async () => noFeedback();
export const feedbackAttachImages = (_p: string[]) => noFeedback();
export const feedbackClearImages = (): null => null;
export const sendFeedback = async (_b: unknown, _i?: string[]) => noFeedback();

export const settings = () => live("settings") ?? {};
export const keys = () => {
  currentCopy()?.reads.add("keys");
  return w().keys();
};

// ---- overlays and shared values ----------------------------------------------------

export function openOverlay(spec: object): string {
  const a = w();
  const id = a.newOverlayId();
  a.openOverlay(id, (spec ?? {}) as Record<string, unknown>);
  return id;
}

export function closeOverlay(id: string): null {
  w().closeOverlay(id);
  return null;
}

export function notify(n: { title: string; body?: string; level?: string; timeout?: number; icon?: string; action?: unknown }): string {
  const a = w();
  const id = a.newOverlayId();
  a.openOverlay(id, { kind: "toast", notification: n });
  return id;
}

export const props = () => (currentCopy() as any)?.props;
export const shared = (key: string) => read("shared", w().shared(key));

export function setShared(key: string, value: unknown): null {
  w().setShared(key, value);
  return null;
}

// `<mod>.<command>` (keys.json, run) for one copy: mods.rs COMMANDS, a queue
// per copy. A copy's loop awaits nextCommand() in cx.spawn; after the first
// await it runs outside the copy, so a call with no current copy belongs to
// the copy whose command just resolved (its loop's continuation runs next).
interface Commands {
  queue: string[];
  waiting: ((c: string) => void) | null;
}
const commandQueues = new Map<object, Commands>();
let resumed: object | null = null;

export function nextCommand(): Promise<string> {
  const copy = currentCopy() ?? resumed;
  if (!copy) return new Promise(() => {});
  let q = commandQueues.get(copy);
  if (!q) commandQueues.set(copy, (q = { queue: [], waiting: null }));
  const next = q.queue.shift();
  if (next !== undefined) return Promise.resolve(next);
  return new Promise((ok) => (q.waiting = ok));
}

/** Delivers `command` to `copy`'s nextCommand(): true when the copy listens (mods.rs send_command_to). */
export function deliverCommand(copy: object, command: string): boolean {
  const q = commandQueues.get(copy);
  if (!q) return false;
  if (q.waiting) {
    const ok = q.waiting;
    q.waiting = null;
    resumed = copy;
    ok(command);
    setTimeout(() => resumed === copy && (resumed = null));
  } else q.queue.push(command);
  return true;
}

/** A copy that closed takes no more commands. */
export const forgetCopy = (copy: object): boolean => {
  clickQueues.get(copy)?.stop();
  clickQueues.delete(copy);
  return commandQueues.delete(copy);
};

/** No folder watch here: it resolves with [] when cancelled (mods poll on a timer too). */
export function watchFolder(_path: string) {
  let done: (v: string[]) => void = () => {};
  const p = new Promise<string[]>((ok) => (done = ok)) as Promise<string[]> & { cancel(): void };
  p.cancel = () => done([]);
  return asCopy(p) as typeof p;
}
