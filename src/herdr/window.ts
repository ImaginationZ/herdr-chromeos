// Port of herdr-app src/window.rs at a5b0c75000d0, the parts that are not
// drawing: the 500 ms loop over the core's events and machines
// (window.rs:785-871), each machine's layout document (documents_updated,
// flush_documents), the terminals (terminals_listed, tend_terminals,
// alert, reconcile, adoptions, check_closed), the commands (run_as,
// ask_name, dispatch, spawn, new_space, new_tab, split, keep/park, kill),
// what mods read (publish_model, write_where, share_seen) and this screen's
// files (view.json, shared.json, layouts/.state). The app draws the frame
// and the terminals; it gives this window the overlay calls and says when
// the window is active.
//
// Rust's window runs on one UI thread and blocks on the core for a spawn;
// here the model changes in one queue (`serial`), so a command, a tick and
// a document round never interleave, and the core's calls are awaited.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

// deno-lint-ignore-file no-explicit-any
import * as C from "./commands.ts";
import { errorKind, type Core } from "./core.ts";
import { AppHome } from "./apphome.ts";
import { EventLines, agentSince, statusWord, AGENT_SINCE } from "./events.ts";
import * as K from "./keys.ts";
import * as L from "./layout.ts";
import type { Node } from "./layout.ts";
import * as LS from "./layout-sync.ts";
import { View, capture, local, machineOf, qualify, replace, same } from "./mirror.ts";
import { Slot, round, type Outcome } from "./mirror-sync.ts";
import { Model, Tab, addresses, pane, spaceJson, type FolderInfo } from "./model.ts";
import * as P from "./programs.ts";
import * as S from "./settings.ts";
import { play as playSound } from "./sound.ts";
import * as SN from "./system-notify.ts";
import { Launch, readRecord, type Note } from "./notes.ts";

export type Json = any;

export interface WindowHooks {
  /** Draw an overlay (a dialog, popup, toast or window) with this id. */
  openOverlay?(id: string, spec: Json): void;
  closeOverlay?(id: string): void;
  /** A value mods read changed (`spaces`, `panes`, `layout`, …). */
  changed?(key: string): void;
  /** The mods in mods/: their mod.json, for mod.open and tab.new/pane.split with a mod. */
  modJson?(name: string): Json | null;
  /**
   * A command that needs the drawn window (DRAWN: pane.go, pane.resize, the
   * terminal views' selection, copy, paste, scroll and keys): the page that
   * draws the window runs it. Its reply as dispatch's (null for ok, or an
   * `error`). Without this hook those commands fail.
   */
  drawn?(name: string, args: Json): Json | Promise<Json>;
  /** `<mod>.<command>`: delivers `command` to the shown copies of `mod` (mods.rs send_command); false when none took it. */
  modCommand?(mod: string, command: string): boolean;
  /**
   * The core lists `address` as running (a pid) on this tick: the page's
   * views of it that lost their stream or ended attach again
   * (window.rs:2576-2579, terminal.rs `reattach_if_needed`).
   */
  terminalRunning?(address: string): void;
}

export interface WindowOptions {
  core: Core;
  home: AppHome;
  hooks?: WindowHooks;
  tickMs?: number;
  /** The window's state, as window() gives it. */
  window?: Json;
  systemDark?: boolean;
  now?: () => number;
  /** This app's version and its release notes (deviation 10: src/herdr/notes.ts). */
  version?: string;
  notes?: Note[];
}

interface Overlay {
  id: string;
  spec: Json;
}

const SHIPPED_LAYOUTS = ["main"];
const STRUCTURAL = new Set(["space.new", "space.close", "space.rename", "space.move", "tab.new", "tab.close", "tab.rename", "tab.move", "pane.split", "pane.close", "pane.swap", "pane.rename", "pane.resize", "terminal.keep", "terminal.park"]);
/** Commands that need a drawn terminal view or the OS, which this window doesn't have (the app's). */
const DRAWN = new Set(["pane.go", "pane.resize", "terminal.select_all", "terminal.select", "terminal.adjust_selection", "terminal.clear_selection", "terminal.copy", "terminal.scroll", "terminal.send_key", "terminal.paste", "terminal.paste_image", "terminal.search"]);
/**
 * Commands the app does not run, each for its deviation (docs/herdr-parity.md):
 * personal layouts and mods (14), the updater (10), feedback (11), the
 * window's own buttons and macOS (12). They answer with an error and are left
 * out of `commands()`, so the palette offers none of them.
 */
export const CUT = new Set(["layout.clone", "mod.clone", "app.feedback", "app.check_updates", "app.update_core", "app.update", "app.restart", "app.quit", "app.hide", "app.hide_others", "app.show_all", "window.close", "window.minimize", "window.maximize"]);

const str = (v: unknown) => (typeof v === "string" ? v : null);

/** What a terminal's folder last said about its repo, and what ran there then. */
interface FolderCheck {
  at: number;
  cwd: string;
  busy: boolean;
  /** A repo, or git couldn't say (a machine unreachable): worth a look again. */
  repo: boolean;
}

/** Changes made outside Herdr (a commit in another app): looked for this often, in repos, while the window is in front. */
export const FOLDER_FALLBACK_MS = 60_000;

/** An agent working, or a program other than the shell in front (an agent between turns isn't). */
export function folderBusy(rec: Json): boolean {
  const program = (k: string) => rec?.program?.[k] === true;
  return rec?.status === "working" || !(program("shell") || program("agent"));
}

/** Whether to ask a terminal's folder for its repo and branch again (window.rs `recheck`). */
export function folderRecheck(last: FolderCheck | undefined, cwd: string, busy: boolean, active: boolean, now: number): boolean {
  if (!last) return true;
  return last.cwd !== cwd || (last.busy && !busy) || (active && last.repo && now - last.at > FOLDER_FALLBACK_MS);
}
const arg = (a: Json, k: string): string | null => str(a?.[k]);
const u64 = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const i64 = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : null);
const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `new_space_machine` (window.rs:5883): the named machine, else the shown space's for a person. */
export function newSpaceMachine(args: Json, person: boolean, model: Model): string | null {
  const m = str(args?.machine) ?? (person ? (model.activeSpace()?.machine ?? null) : null);
  return m === null || m === "" ? null : m;
}

/** `run_following_folder` (window.rs:5869): a failed implicit folder gets one retry in the machine's home. */
export async function runFollowingFolder(folder: string, follow: boolean, on: string | null, home: string, run: (cwd: string | null) => Promise<string>): Promise<[string, string]> {
  try {
    return [await run(folder === "" ? null : folder), folder];
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!(follow && folder !== "" && errorKind(e) === "spawn_failed" && !message.includes("the holder did not answer"))) throw e;
    const next = on !== null ? "" : home;
    return [await run(next === "" ? null : next), next];
  }
}

/** `kill_targets` (window.rs:6008): sub-agents without a pane or a herdr.space label go with their parent. */
export function killTargets(doomed: string[], model: Model, live: Map<string, Json>, walk: (a: string) => boolean): string[] {
  const out = [...doomed];
  for (let i = 0; i < out.length; i++) {
    const parent = out[i]!;
    if (!walk(parent)) continue;
    for (const [addr, rec] of live) {
      if (rec?.parent === parent && walk(addr) && !out.includes(addr) && model.paneOf(addr) === null && !(str(rec?.labels?.["herdr.space"]) ?? "")) out.push(addr);
    }
  }
  return out;
}

function runningArgv(rec: Json): string[] {
  const fg = rec?.foreground?.argv;
  const argv = Array.isArray(fg) && fg.length ? fg : rec?.argv;
  return Array.isArray(argv) ? argv.filter((a: unknown) => typeof a === "string") : [];
}

/** `program_of` (window.rs:6090). */
const programOf = (report: Json, argv: string[]) => P.of(str(report?.app) || null, argv);

/** `adoptable` (window.rs:6082). */
export function adoptable(record: Json, space: string, tab: string | null, machine: string | null): boolean {
  const label = str(record?.labels?.["herdr.space"]);
  const labeledTab = str(record?.labels?.["herdr.tab"]) || null;
  return record?.state === "live" && label === local(space, machine) && labeledTab === (tab === null ? null : local(tab, machine));
}

/** `adoption_id` (window.rs:6044): the same on every screen. */
export function adoptionId(model: Model, prefix: string, address: string): string {
  const machine = machineOf(address);
  const base = qualify(`adopt:${prefix}:${local(address, machine)}`, machine);
  const occupied = (id: string) => model.space(id) !== undefined || model.tab(id) !== undefined || [...model.tabs()].some((t) => L.find(t.root, id));
  let id = base;
  for (let n = 1; occupied(id); n++) id = `${base}:${n}`;
  return id;
}

/** `adopt_layouts` / `adopt_layout` (window.rs:6034-6080). */
export function adoptLayouts(model: Model, verified: [string, string, string | null][], folder: (addr: string) => string): void {
  const sorted = [...verified].sort((a, b) => (a.join("\0") < b.join("\0") ? -1 : 1));
  for (const [addr, space, ctx] of sorted) {
    if (model.paneOf(addr) !== null) continue;
    const p = adoptionId(model, "p", addr);
    const ctxId = ctx ?? adoptionId(model, "tb", addr);
    if (!model.space(space)) {
      const active = model.active;
      model.addSpace(space, "", folder(addr), Tab.new(ctxId, "", p, addr));
      model.space(space)!.machine = machineOf(addr);
      model.active = active ?? space;
    } else {
      const t = model.tab(ctxId);
      const target = t ? L.panes(t.root).at(-1)?.id : undefined;
      if (t && target) L.split(t.root, target, "row", pane(p, addr), adoptionId(model, "s", addr));
      else model.addTabUnselected(space, Tab.new(ctxId, "", p, addr));
    }
  }
}

/** `remote_shell::launch` for an agent and its first message (agent_argv, remote machines only here). */
function agentArgv(argv: string[] | null, task: string | null): string[] | null {
  if (!argv || argv.length === 0) return null;
  const t = task?.trim();
  return P.launch(t ? [...argv, t] : [...argv]);
}

export class AppWindow {
  readonly core: Core;
  readonly home: AppHome;
  readonly hooks: WindowHooks;
  readonly model = new Model();
  readonly documents = new Map<string, Slot>();
  live = new Map<string, Json>();
  cwds = new Map<string, string>();
  born = new Map<string, number>();
  overlays: Overlay[] = [];
  /** This screen's choices from view.json, until each machine's first document arrives. */
  initialView: View | null;
  /** The shown layout as written, and with this screen's clicks. */
  fileChrome: Node;
  chrome: Node;
  layoutName = "main";
  person: S.Person = S.defaultPerson();
  /** window.rs (b0e6d7d): this run's system notifications' tag prefix, and the actions of those still up, oldest first. */
  private readonly notificationPrefix = `herdr-app/${Date.now().toString(16)}/`;
  private readonly notificationActions: [string, Json][] = [];
  settingsError: string | null = null;
  agent: string | null = null;
  swapped = new Map<string, string>();
  agentOrder: string[] | null = null;
  windowState: Json;
  systemDark: boolean;
  /** What each published key last held, as JSON text. */
  published = new Map<string, string>();
  values = new Map<string, Json>();
  writtenWhere = new Map<string, string>();
  writtenSeen = new Map<string, number>();
  looked = new Map<string, number>();
  closingTerminals = new Map<string, boolean>();
  changingTerminals = new Set<string>();
  checkingAdoptions = new Set<string>();
  checkingClosed = false;
  /** What each terminal's folder last said about its repo (window.rs `FolderCheck`). */
  foldersChecked = new Map<string, FolderCheck>();
  listedOnce = false;
  writtenView = "";
  private lines = new EventLines();
  private feed: Awaited<ReturnType<Core["subscribe"]>> | null = null;
  private refresh = false;
  private terminalsChanged = false;
  private knownMachines: Json = null;
  private tickCount = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private overlaySeq = 0;
  private now: () => number;
  readonly version: string;
  readonly notes: Note[];
  private launched: Launch | null = null;
  readonly tickMs: number;

  constructor(o: WindowOptions) {
    this.core = o.core;
    this.home = o.home;
    this.hooks = o.hooks ?? {};
    this.tickMs = o.tickMs ?? 500;
    this.now = o.now ?? Date.now;
    this.version = o.version ?? "0.0.0";
    this.notes = o.notes ?? [];
    this.systemDark = o.systemDark ?? true;
    this.windowState = o.window ?? { platform: "linux", titlebar: "none", buttons: false, maximized: false, fullscreen: false, active: true, visible: true };
    const view = this.readJson("view.json");
    this.initialView = view === undefined ? null : View.from(view);
    const name = str(this.shared("layout")) ?? "main";
    this.layoutName = SHIPPED_LAYOUTS.includes(name) ? name : "main";
    this.fileChrome = this.readLayout(this.layoutName);
    this.chrome = structuredClone(this.fileChrome);
    const state = this.readJson(`layouts/.state/${this.layoutName}.json`);
    if (isObject(state)) LS.apply(state as LS.State, this.chrome);
    // `load_layout` (window.rs:1232): the layout loaded is shared("layout").
    if (this.shared("layout") !== this.layoutName) this.setShared("layout", this.layoutName);
    this.readConfig();
    this.home.onChange = (path) => {
      if (path === "settings.json" || path === "programs.json" || path.startsWith("themes/")) this.serial(() => this.reloadConfig());
      if (path === "keys.json") this.publishValue("keys", this.keys());
    };
    this.publish();
  }

  // ---- files ------------------------------------------------------------

  private readJson(rel: string): Json | undefined {
    const text = this.home.read(rel);
    if (text === null) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }

  private readLayout(name: string): Node {
    const v = this.readJson(`layouts/${name}.json`);
    return isObject(v) && typeof v.type === "string" ? (v as Node) : L.container("root", "row", []);
  }

  /** `read_config`: settings.json and programs.json; a broken settings.json keeps the old values. */
  private readConfig(): void {
    try {
      this.person = S.parsePerson(this.home.read("settings.json"));
      this.settingsError = null;
    } catch (e) {
      this.settingsError = (e as Error).message;
    }
    P.load(this.home.read("programs.json"));
  }

  private reloadConfig(): void {
    this.readConfig();
    this.publish();
  }

  shared(key: string): Json {
    const all = this.readJson("shared.json");
    return isObject(all) ? (all[key] ?? null) : null;
  }

  setShared(key: string, value: Json): void {
    const all = this.readJson("shared.json");
    const next = isObject(all) ? all : {};
    next[key] = structuredClone(value);
    this.home.put("shared.json", JSON.stringify(next, null, 2) + "\n");
    this.publishValue("shared", next, true);
  }

  // ---- the queue ----------------------------------------------------------

  /** Runs `fn` after everything queued before it: the model changes one step at a time. */
  serial<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  start(): void {
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (e) {
        console.warn("herdr window tick:", e);
      }
      if (!this.stopped) this.timer = setTimeout(loop, this.tickMs);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.feed?.close();
    this.feed = null;
  }

  /**
   * `reconnected` (window.rs:992-1009): the core's connection was lost and is
   * back. Every machine's document is read again before anything is written
   * to it, and the event feed is subscribed again on the next tick; the
   * panes stay, and the page reattaches their terminals.
   */
  reconnected(): void {
    for (const slot of this.documents.values()) {
      slot.available = false;
      slot.connected = false;
      slot.readAttempted = false;
      slot.pending = null;
      slot.blocked = false;
    }
    this.feed?.close();
    this.feed = null;
    this.refresh = true;
    this.terminalsChanged = true;
    this.publish();
  }

  /** Done when the commands and document rounds queued now have finished. */
  async idle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await this.queue;
      const pending = [...this.documents.values()].map((s) => s.pending).filter((p) => p !== null);
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }

  // ---- the loop (window.rs:785-871) -----------------------------------------

  async tick(): Promise<void> {
    let { refresh } = this;
    let terminals = false;
    if (this.feed === null || this.feed.closed) {
      try {
        const feed = await this.core.subscribe();
        this.feed = feed;
        this.lines = new EventLines(feed.snapshot);
        feed.onEvent((e) => {
          const p = this.lines.event(e);
          this.refresh ||= p.docs;
          this.terminalsChanged ||= p.terminals;
        });
        feed.onSnapshot((s) => {
          this.lines.missed(s);
          this.refresh = true;
          this.terminalsChanged = true;
        });
        refresh = true;
        terminals = true;
        // This computer's document first, as window.rs:803-819 reads it on each new subscription.
        const result = await round(this.core, { machine: "", version: 0, write: null });
        await this.serial(() => {
          this.slot("").connection(true, null, null);
          this.documentsUpdated(null, [result]);
          this.sync();
        });
      } catch {
        this.feed = null;
      }
    }
    terminals ||= this.terminalsChanged;
    this.refresh = false;
    this.terminalsChanged = false;
    const askMachines = this.tickCount % 5 === 0;
    this.tickCount++;
    let machines: Json = null;
    if (askMachines || terminals) {
      try {
        machines = await this.core.call("machine.list", {});
      } catch {
        machines = null;
      }
    }
    const machinesChanged = machines !== null && !same(machines, this.knownMachines);
    if (machines !== null) this.knownMachines = machines;
    const listed = terminals || machinesChanged ? this.lines.liveFor(this.core.hello, this.knownMachines) : null;
    const [seen, resynced] = this.lines.takeSeen();
    await this.serial(() => {
      if (resynced) this.writtenSeen.clear();
      else for (const [a, w] of [...this.writtenSeen]) if ((seen.get(a) ?? -1) >= w) this.writtenSeen.delete(a);
      if (this.feed !== null && !this.feed.closed) this.slot("").connection(true, null, null);
      const changed = this.documentsUpdated(machines, []);
      if (listed) this.terminalsListed(listed);
      else this.tendTerminals(false);
      if (changed) this.sync();
      this.flushDocuments(refresh);
    });
  }

  // ---- documents (window.rs:2276-2448) --------------------------------------

  /** `documents.entry(machine).or_default()`. */
  private slot(machine: string): Slot {
    let slot = this.documents.get(machine);
    if (!slot) this.documents.set(machine, (slot = new Slot()));
    return slot;
  }

  flushDocuments(refresh: boolean): void {
    if (this.feed === null) return;
    for (const [machine, slot] of this.documents) {
      slot.dirty ||= refresh;
      if (!slot.ready()) continue;
      const doc = capture(this.model, machine === "" ? null : machine);
      const write = slot.available && !same(slot.document, doc) ? doc : null;
      if (write === null && slot.available && !slot.dirty) continue;
      slot.dirty = false;
      const work = { machine, version: slot.version, write };
      slot.pending = round(this.core, work).then(([m, outcome]) =>
        this.serial(() => {
          const s = this.documents.get(m);
          if (s) s.pending = null;
          if (this.documentsUpdated(null, [[m, outcome]])) this.sync();
        }),
      );
    }
  }

  private layoutNotice(title: string, body: string): void {
    this.openOverlay(this.newOverlayId(), { kind: "toast", notification: { title, body, level: "info" } });
  }

  documentsUpdated(machines: Json, results: [string, Outcome][]): boolean {
    let changed = false;
    const shown = () => JSON.stringify([...this.documents].map(([m, s]) => [m, s.connected, s.available, s.blocked, s.error, s.layout()]));
    const [listing, was] = [results.length === 0, shown()];
    for (const [machine, result] of results) {
      const slot = this.documents.get(machine);
      if (!slot) continue;
      const on = machine === "" ? null : machine;
      const first = slot.document === null;
      slot.readAttempted = true;
      let replaceIt = false;
      let conflict = false;
      if (result.kind === "read") {
        replaceIt = !slot.available || slot.version !== result.version || slot.document === null;
        const projection = capture(this.model, on);
        const unsent = slot.document !== null && !same(slot.document, projection);
        conflict = replaceIt && unsent && !same(projection, result.document);
      } else if (result.kind === "conflict") {
        replaceIt = true;
        conflict = !same(capture(this.model, on), result.document);
      } else if (result.kind !== "written") {
        const error = "error" in result ? result.error : "";
        const blocked = result.kind !== "unavailable";
        const notify = slot.connected && blocked && slot.notifiedError !== error;
        slot.available = false;
        slot.blocked = blocked;
        if (slot.connected || slot.error === null) slot.error = error;
        if (notify) {
          slot.notifiedError = error;
          this.layoutNotice("Layout unavailable", `${machine === "" ? "This machine" : machine}: ${error}`);
        }
        continue;
      }
      slot.version = result.version;
      slot.available = slot.connected;
      slot.blocked = false;
      if (slot.connected) {
        slot.error = null;
        slot.notifiedError = null;
      }
      slot.document = structuredClone(result.document);
      if (replaceIt) {
        replace(result.document, this.model, on);
        if (first && this.initialView) this.initialView.applyMachine(this.model, on);
        changed = true;
      }
      if (conflict) this.layoutNotice("Layout changed elsewhere", "The other screen's layout is shown.");
    }
    if (machines !== null && machines !== undefined) {
      // Temporary machines are agents' short-lived sandboxes: the app leaves them out.
      const kept = (Array.isArray(machines.machines) ? machines.machines : []).filter((m: Json) => m?.temporary !== true);
      const states = new Map<string, string>();
      for (const m of kept) if (typeof m?.name === "string" && typeof m?.state === "string") states.set(m.name, m.state);
      for (const m of kept) {
        const name = str(m?.name);
        if (name === null) continue;
        const state = str(m.state) ?? "unavailable";
        const reason =
          state === "connected"
            ? null
            : (str(m.why) ??
              (state === "needs_update" ? `${name} needs a core update; run hc machine update ${name}` : state === "needs_login" ? `${name} needs login; run hc machine login ${name}` : `${name} is ${state}`));
        let slot = this.documents.get(name);
        if (!slot) this.documents.set(name, (slot = new Slot()));
        slot.connection(state === "connected", u64(m.since_ms), reason);
      }
      if (this.model.spaces.some((s) => s.machine !== null && !states.has(s.machine))) {
        const view = View.capture(this.model);
        if (this.initialView) view.preserveUnloaded(this.initialView, (m) => this.documents.get(m ?? "")?.document != null);
        this.initialView = view;
      }
      for (const m of [...this.documents.keys()]) if (m !== "" && !states.has(m)) this.documents.delete(m);
      const before = this.model.spaces.length;
      this.model.spaces = this.model.spaces.filter((s) => s.machine === null || states.has(s.machine));
      changed ||= before !== this.model.spaces.length;
    }
    if (!listing || changed || shown() !== was) this.publish();
    return changed;
  }

  requireDocument(machine: string | null): string | null {
    const slot = this.documents.get(machine ?? "");
    if (slot?.available) return null;
    if (slot) return slot.error ?? "This machine's layout is unavailable. Try again when it reconnects.";
    return machine !== null
      ? `Herdr has no machine called ${machine}. See hc machine ls; machines added with --temp stay out of Herdr.`
      : "This machine's layout is unavailable. Try again when it reconnects.";
  }

  // ---- terminals (window.rs:2514-2730, 3018-3066) ---------------------------

  terminalsListed(v: Json): void {
    const list: Json[] = structuredClone(v?.terminals ?? []);
    const live = new Map<string, Json>();
    for (const obj of list) {
      if (!isObject(obj)) continue;
      const report = obj.status ?? null;
      obj.status = statusWord(report);
      obj.program = programOf(report, runningArgv(obj));
      obj.report = report;
      if (typeof obj.address === "string") live.set(obj.address, structuredClone(obj));
      delete obj[AGENT_SINCE];
    }
    this.live = live;
    for (const [a, done] of [...this.closingTerminals]) if (done && !this.live.has(a)) this.closingTerminals.delete(a);
    this.publishValue("terminals", list.map((t) => ({ ...t, selection: null })));
    this.tendTerminals(true);
  }

  /** What's on screen now, for done-vs-seen: the shown tab's visible terminals (the app draws only those). */
  visibleAddresses(): string[] {
    const tab = this.model.activeTab();
    if (!tab) return [];
    return L.visibleBlocks(tab.shown()).map((n) => this.swapped.get(n.id) ?? L.terminalOf(n)).filter((a): a is string => a !== null);
  }

  tendTerminals(listed: boolean): void {
    let changed = this.reconcile();
    const visible = new Set(this.visibleAddresses());
    const alerts: [string, "blocked" | "done", boolean][] = [];
    for (const [addr, rec] of this.live) {
      const word = str(rec.status);
      const app = str(rec.report?.app) || null;
      const looking = visible.has(addr) && this.windowState.active !== false;
      const prev = this.model.agents.get(addr)?.word ?? null;
      const child = Boolean(str(rec.parent));
      const alert = this.model.alertFor(addr, child, prev, word, looking);
      if (alert) alerts.push([addr, alert, looking]);
      changed = this.model.setWord(addr, word, app, looking) || changed;
      const turn = u64(rec.turn) ?? 0;
      const raw = str(rec.labels?.["herdr.seen"]);
      const label = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;
      const written = this.writtenSeen.get(addr) ?? null;
      const seenTurn = label === null ? written : written === null ? label : Math.max(label, written);
      changed = this.model.setTurn(addr, turn, seenTurn) || changed;
    }
    for (const a of [...this.writtenSeen.keys()]) if (!this.live.has(a)) this.writtenSeen.delete(a);
    changed = this.shareSeen() || changed;
    if (this.listedOnce) for (const [addr, alert, looking] of alerts) this.alert(addr, alert, looking);
    this.trackFolders();
    for (const [addr, rec] of this.live) if (typeof rec.pid === "number") this.hooks.terminalRunning?.(addr);
    this.listedOnce = true;
    if (changed) this.sync();
    else if (listed) this.publish();
  }

  /**
   * Reads each terminal's live folder, and its repo and branch (window.rs
   * `track_folders`): the core's live folder of what runs there, else the
   * record's. git runs on the terminal's machine (`machine.exec`, as
   * mods.rs `run_remote`), once per machine and folder.
   */
  private trackFolders(): void {
    const todo = new Map<string, { on: string | null; cwd: string; addrs: string[] }>();
    let moved = false;
    for (const [addr, rec] of this.live) {
      const cwd = str(rec.foreground?.cwd) ?? str(rec.cwd);
      if (!cwd) continue;
      const busy = folderBusy(rec);
      const last = this.foldersChecked.get(addr);
      if (folderRecheck(last, cwd, busy, this.windowState.active !== false, this.now())) {
        moved ||= this.cwds.get(addr) !== cwd;
        this.cwds.set(addr, cwd);
        const repo = !last || last.cwd !== cwd || last.repo; // until git says otherwise
        this.foldersChecked.set(addr, { at: this.now(), cwd, busy, repo });
        const on = machineOf(addr);
        const key = JSON.stringify([on, cwd]);
        const t = todo.get(key) ?? { on, cwd, addrs: [] };
        t.addrs.push(addr);
        todo.set(key, t);
      } else if (last) last.busy = busy;
    }
    for (const a of [...this.foldersChecked.keys()]) if (!this.live.has(a)) this.foldersChecked.delete(a);
    for (const a of [...this.model.folderInfo.keys()]) if (!this.live.has(a)) this.model.folderInfo.delete(a);
    // Refresh unnamed spaces when a terminal moves.
    if (moved) this.save();
    for (const { on, cwd, addrs } of todo.values()) {
      void this.folderInfo(cwd, on).then(([info, repo]) => {
        if (this.stopped) return;
        let changed = false;
        // Not one that moved on meanwhile: its own answer is coming.
        for (const addr of addrs.filter((a) => this.cwds.get(a) === cwd)) {
          const check = this.foldersChecked.get(addr);
          if (check) check.repo = repo;
          const had = this.model.folderInfo.get(addr);
          if (!had || had.top !== info.top || had.branch !== info.branch) {
            this.model.folderInfo.set(addr, info);
            changed = true;
          }
        }
        if (changed) this.publish();
      });
    }
  }

  /**
   * The repo a folder is in, else the folder itself, and the branch; and
   * whether it is a repo or git couldn't say (window.rs `folder_info`). This
   * computer runs no git: its folders are their own.
   */
  private async folderInfo(cwd: string, on: string | null): Promise<[FolderInfo, boolean]> {
    const none: FolderInfo = { top: cwd, branch: null };
    if (on === null) return [none, false];
    let v: Json;
    try {
      v = await this.core.call("machine.exec", { argv: ["git", "-C", cwd, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"], cwd: null, on, timeout: 30 }, 35_000);
    } catch {
      return [none, true];
    }
    const text = (k: string) => {
      try {
        return new TextDecoder().decode(Uint8Array.from(atob(str(v?.[k]) ?? ""), (c) => c.charCodeAt(0)));
      } catch {
        return "";
      }
    };
    if (v?.timed_out === true || v?.code !== 0) {
      // Only git's own "no" means no repo; a failed run, a repo without commits or one git won't read are asked again.
      return [none, !text("stderr").toLowerCase().includes("not a git repository")];
    }
    const out = text("stdout").split("\n").filter((l, i, all) => l !== "" || i < all.length - 1);
    if (out.length !== 2) return [none, true];
    const [top, head] = out as [string, string];
    return [{ top, branch: head !== "HEAD" ? head : null }, true];
  }

  /** Live folders used for unnamed spaces; not restart state (window.rs `note_pane_folders`). */
  private notePaneFolders(): void {
    const panes: [string, string][] = [];
    for (const c of this.model.tabs()) for (const n of L.terminals(c.root)) {
      const a = L.terminalOf(n);
      if (a !== null) panes.push([n.id, a]);
    }
    for (const p of [...this.model.paneFolders.keys()]) if (!panes.some(([id]) => id === p)) this.model.paneFolders.delete(p);
    for (const [pane, addr] of panes) {
      const cwd = this.cwds.get(addr);
      if (cwd !== undefined) this.model.paneFolders.set(pane, cwd);
    }
  }

  private rootAgent(addr: string): string {
    let cur = addr;
    for (let i = 0; i < 32; i++) {
      const p = str(this.live.get(cur)?.parent);
      if (p && this.live.has(p)) cur = p;
      else break;
    }
    return cur;
  }

  alert(addr: string, alert: "blocked" | "done", looking: boolean): void {
    if (this.person.sounds.enabled) playSound(alert);
    const pane = this.model.paneOf(this.rootAgent(addr));
    const ctx = pane ? this.model.tabOf(pane)?.id : undefined;
    if (ctx && this.model.unsettle(ctx)) {
      this.save();
      this.publish();
    }
    if (looking) return;
    const rec = this.live.get(addr);
    const app = this.model.agents.get(addr)?.app ?? null;
    const name = str(rec?.name) || (app ? P.name(app) : null) || "An agent";
    const homePane = this.model.paneOf(this.rootAgent(addr));
    let place: string | null = null;
    if (homePane) {
      const [p, c] = [this.model.spaceOf(homePane), this.model.tabOf(homePane)];
      if (p && c) place = `${this.model.spaceName(p, "")} / ${Model.tabName(p, c)}`;
    }
    const [title, level] = alert === "blocked" ? [`${name} needs you`, "error"] : [`${name} finished`, "info"];
    this.openOverlay(this.newOverlayId(), { kind: "toast", notification: { title, body: place, level, action: { name: "agent.focus", args: { terminal: addr } } } });
  }

  private justBorn(addr: string): boolean {
    const t = this.now();
    for (const [a, at] of [...this.born]) if (t - at >= 30_000) this.born.delete(a);
    const at = this.born.get(addr);
    return at !== undefined && t - at < 5_000;
  }

  reconcile(): boolean {
    const missing: [string, string][] = [];
    for (const t of this.model.tabs()) {
      for (const n of L.terminals(t.root)) {
        const a = L.terminalOf(n)!;
        if (!this.live.has(a) && !this.justBorn(a)) missing.push([n.id, a]);
      }
    }
    if (missing.length && !this.checkingClosed) this.checkClosed(missing);
    const orphans = new Map<string, [string, string, string | null][]>();
    for (const [addr, record] of this.live) {
      const machine = machineOf(addr);
      const key = machine ?? "";
      if (this.checkingAdoptions.has(key) || !this.documents.get(key)?.available || this.model.paneOf(addr) !== null || this.changingTerminals.has(addr) || this.closingTerminals.has(addr)) continue;
      const space = str(record.labels?.["herdr.space"]);
      if (!space) continue;
      const tab = str(record.labels?.["herdr.tab"]) || null;
      if (!orphans.has(key)) orphans.set(key, []);
      orphans.get(key)!.push([addr, qualify(space, machine), tab === null ? null : qualify(tab, machine)]);
    }
    for (const [machine, list] of orphans) this.startAdoptions(machine, list);
    return false;
  }

  private startAdoptions(machine: string, orphans: [string, string, string | null][]): void {
    this.checkingAdoptions.add(machine);
    for (const [addr] of orphans) this.changingTerminals.add(addr);
    const checks = orphans.map(async (o): Promise<[[string, string, string | null], boolean]> => {
      const [addr, space, tab] = o;
      try {
        const record = await this.core.call("terminal.get", { terminal: addr });
        if (!adoptable(record, space, tab, machineOf(addr))) return [o, false];
        if (record?.keep !== true) await this.core.call("terminal.keep", { terminal: addr, keep: true });
        return [o, true];
      } catch {
        return [o, false];
      }
    });
    void Promise.all(checks).then((checked) =>
      this.serial(() => {
        this.checkingAdoptions.delete(machine);
        for (const [[addr]] of checked) this.changingTerminals.delete(addr);
        const on = machine === "" ? null : machine;
        if (this.stopped || this.requireDocument(on) !== null) return;
        const verified = checked
          .filter(([[addr, space, tab], ready]) => ready && this.model.paneOf(addr) === null && adoptable(this.live.get(addr), space, tab, on))
          .map(([o]) => o);
        if (verified.length) {
          adoptLayouts(this.model, verified, (addr) => {
            const rec = this.live.get(addr);
            return this.cwds.get(addr) ?? str(rec?.foreground?.cwd) ?? str(rec?.cwd) ?? "";
          });
          this.sync();
          this.flushDocuments(false);
        }
      }),
    );
  }

  private checkClosed(missing: [string, string][]): void {
    this.checkingClosed = true;
    const checks = missing.map(async ([p, addr]): Promise<[string, string, boolean]> => {
      try {
        const v = await this.core.call("terminal.get", { terminal: addr });
        return [p, addr, v?.reason === "exited" || v?.reason === "killed"];
      } catch (e) {
        return [p, addr, errorKind(e) === "not_found"];
      }
    });
    void Promise.all(checks).then((checked) =>
      this.serial(() => {
        this.checkingClosed = false;
        let changed = false;
        for (const [p, addr, closed] of checked) {
          if (closed && this.model.addressOf(p) === addr) {
            this.model.removePane(p);
            changed = true;
          }
        }
        if (changed) {
          this.sync();
          this.flushDocuments(false);
        }
      }),
    );
  }

  // ---- what mods read (window.rs:2140-2275, 1906-1943) ----------------------

  private program(addr: string) {
    return this.live.get(addr)?.program ?? P.of(null, []);
  }

  shownAgent(): string | null {
    const fp = this.model.focusedPane();
    const focused = fp ? this.model.addressOf(fp) : null;
    if (this.agent && this.live.has(this.agent)) return this.agent;
    if (focused && this.model.status(focused) !== null) return focused;
    return this.agentOrderList()[0] ?? null;
  }

  /** The order the mod listing agents chose (setAgentOrder), else the model's. */
  agentOrderList(): string[] {
    const all = this.model.allAddresses().filter((a) => this.model.status(a) !== null);
    if (!this.agentOrder) return all;
    const first = this.agentOrder.filter((a) => all.includes(a));
    return [...first, ...all.filter((a) => !first.includes(a))];
  }

  private focusAgent(addr: string): void {
    const p = this.model.paneOf(addr);
    if (p) this.model.focusPane(p);
    this.agent = addr;
  }

  publishModel(): void {
    const m = this.model;
    const home = "";
    const spaces = m.spaces.map((p, i) => {
      const fp = p.activeTab()?.focusedPane();
      const first = fp ? m.addressOf(fp) : null;
      const branch = first ? (m.folderInfo.get(first)?.branch ?? null) : null;
      return spaceJson(m, p, i, branch, home);
    });
    const focusedPane = m.focusedPane();
    const agents: Json[] = [];
    const panes: Json[] = [];
    for (const pr of m.spaces) {
      pr.tabs.forEach((ctx, ci) => {
        for (const p of L.panes(ctx.root)) {
          const focused = m.active === pr.id && focusedPane === p.id;
          const zoomed = ctx.zoomed === p.id;
          const modName = L.modOf(p);
          if (modName !== null) {
            panes.push({ pane: p.id, terminal: null, mod: modName, tab: ctx.id, title: modName, name: p.title ?? null, focused, zoomed, movable: L.panes(ctx.root).length > 1 });
            continue;
          }
          const addr = L.terminalOf(p);
          if (addr === null) continue;
          const a = m.agents.get(addr);
          const rec = this.live.get(addr);
          const title = str(rec?.title);
          panes.push({
            pane: p.id, terminal: addr, tab: ctx.id, title: title ?? "", name: p.title ?? null,
            cwd: this.cwds.get(addr) ?? null, branch: m.folderInfo.get(addr)?.branch ?? null,
            status: m.status(addr), app: a?.app ?? null, program: this.program(addr),
            focused, zoomed, movable: L.panes(ctx.root).length > 1, scroll: null, program_background: null,
          });
          const status = m.status(addr);
          if (status === null) continue;
          agents.push({
            address: addr, pane: p.id, space: pr.id, space_name: m.spaceName(pr, home),
            tab: ctx.id, tab_index: ci + 1, tab_name: Model.tabName(pr, ctx), pane_name: p.title ?? null,
            status, app: a?.app ?? null, program: this.program(addr), title: title ?? "",
            seq: a?.seq ?? 0, since: rec ? agentSince(rec) : null,
            pinned: Boolean(str(rec?.labels?.["herdr.pinned"])), focused,
          });
        }
      });
    }
    let focused: Json = null;
    const p = m.activeSpace();
    const ctx = p?.activeTab();
    const fpane = ctx?.focusedPane() ?? null;
    if (p && ctx && fpane !== null) {
      const shown = this.shownAgent();
      const addr = m.addressOf(fpane);
      const cwd = addr ? (this.cwds.get(addr) ?? null) : null;
      focused = { space: p.id, tab: ctx.id, terminal: addr, shown: this.swapped.get(fpane) ?? null, pane: fpane, agent: shown, cwd, selection: null };
    }
    // By name, This computer ("": null) first, as herdr-app's BTreeMap gives them.
    const machines = [...this.documents].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, slot]) => ({ name: name === "" ? null : name, layout: slot.layout() }));
    this.publishValue("machines", machines);
    this.publishValue("spaces", spaces);
    this.publishValue("agents", agents);
    this.publishValue("panes", panes);
    this.publishValue("focused", focused);
    this.writeWhere();
  }

  /** `write_where` (window.rs:2227): the `where` label hc shows, `<space> / <tab>`. */
  private writeWhere(): void {
    const m = this.model;
    const want = new Map<string, string>();
    for (const p of m.spaces) {
      const name = m.spaceName(p, "");
      for (const c of p.tabs) for (const a of addresses(c.root)) want.set(a, `${name} / ${Model.tabName(p, c)}`);
    }
    for (const addr of this.live.keys()) {
      if (want.has(addr)) continue;
      let cur = addr;
      for (let i = 0; i < 32; i++) {
        const p = str(this.live.get(cur)?.parent);
        if (!p) break;
        const place = want.get(p);
        if (place !== undefined) {
          want.set(addr, place);
          break;
        }
        cur = p;
      }
    }
    for (const a of [...this.writtenWhere.keys()]) if (!this.live.has(a)) this.writtenWhere.delete(a);
    for (const [addr, place] of want) {
      if (this.writtenWhere.get(addr) === place || !this.live.has(addr)) continue;
      this.writtenWhere.set(addr, place);
      this.core.call("terminal.label", { terminal: addr, labels: { where: place } }).catch(() => {
        if (this.writtenWhere.get(addr) === place) this.writtenWhere.delete(addr);
      });
    }
  }

  /** `share_seen` (window.rs:1906): what the person looks at, as `herdr.seen`. */
  private shareSeen(): boolean {
    const looking = new Set(this.windowState.active !== false ? this.visibleAddresses() : []);
    for (const a of [...this.looked.keys()]) if (!looking.has(a)) this.looked.delete(a);
    let changed = false;
    for (const addr of looking) {
      const a = this.model.agents.get(addr);
      if (!a) continue;
      const turn = a.turn;
      if (a.word === null || !this.live.has(addr) || this.looked.get(addr) === turn) continue;
      this.looked.set(addr, turn);
      if (a.seen_turn !== null && a.seen_turn >= turn) continue;
      changed = this.model.setTurn(addr, turn, turn) || changed;
      this.writtenSeen.set(addr, turn);
      this.core.call("terminal.label", { terminal: addr, labels: { "herdr.seen": String(turn) } }).catch(() => {
        if (this.writtenSeen.get(addr) === turn) {
          this.writtenSeen.delete(addr);
          this.looked.delete(addr);
        }
      });
    }
    return changed;
  }

  layoutOptions(): Record<string, boolean | string> {
    const saved = isObject(this.person.layouts) ? ((this.person.layouts as Json)[this.layoutName] ?? {}) : {};
    const out: Record<string, boolean | string> = {};
    for (const [key, o] of Object.entries((this.fileChrome.options ?? {}) as Record<string, Json>)) {
      if (o?.kind === "choice") {
        const values = (o.choices ?? []).map((c: Json) => c?.value);
        out[key] = values.includes(saved[key]) ? saved[key] : o.default;
      } else if (o?.kind === "switch") {
        out[key] = typeof saved[key] === "boolean" ? saved[key] : Boolean(o.default);
      }
    }
    return out;
  }

  settings(): S.Settings {
    return S.compose(this.person, this.chrome as S.Look, this.systemDark);
  }

  theme(): S.Theme {
    return S.themeOf(this.settings(), (p) => this.home.read(p));
  }

  keys() {
    return K.listing(this.home.read("keys.json"), (m) => this.hooks.modJson?.(m) != null);
  }

  /** Every published value, when it changed: copies that read it render again. */
  publish(): void {
    this.publishValue("layout", this.chrome);
    this.publishValue("layout_options", this.layoutOptions());
    const s = this.settings();
    this.publishValue("settings", s);
    this.publishValue("theme", this.theme());
    this.publishValue("window", this.windowState);
    this.publishModel();
  }

  publishValue(key: string, value: Json, force = false): void {
    const text = JSON.stringify(value);
    this.values.set(key, value);
    if (!force && this.published.get(key) === text) return;
    this.published.set(key, text);
    this.hooks.changed?.(key);
  }

  value(key: string): Json {
    return this.values.get(key) ?? null;
  }

  setWindow(state: Json): void {
    this.windowState = { ...this.windowState, ...state };
    void this.serial(() => this.sync());
  }

  // ---- sync and save ------------------------------------------------------

  sync(): void {
    this.model.orderSpaces();
    for (const [p, a] of [...this.swapped]) if (this.model.addressOf(p) === null || !this.live.has(a)) this.swapped.delete(p);
    if (this.windowState.active !== false) this.model.markSeen(this.visibleAddresses());
    this.shareSeen();
    this.publish();
    this.save();
  }

  save(): void {
    this.notePaneFolders();
    const state = LS.between(this.fileChrome, this.chrome);
    const text = JSON.stringify(state, null, 2) + "\n";
    if (this.home.read(`layouts/.state/${this.layoutName}.json`) !== text) this.home.put(`layouts/.state/${this.layoutName}.json`, text);
    this.saveView();
  }

  private saveView(): void {
    const view = View.capture(this.model);
    if (this.initialView) view.preserveUnloaded(this.initialView, (m) => this.documents.get(m ?? "")?.document != null);
    const text = JSON.stringify(view, null, 2) + "\n";
    if ([...this.documents.values()].some((s) => s.document !== null) && text !== this.writtenView) {
      this.home.put("view.json", text);
      this.writtenView = text;
    }
  }

  // ---- overlays (window.rs:4196-4410) ---------------------------------------

  newOverlayId(): string {
    return `o${++this.overlaySeq}`;
  }

  openOverlay(id: string, spec: Json): void {
    // window.rs (b0e6d7d): with Settings > Alerts > Show notifications on System, a toast is a system notification
    // instead; a click on it brings the window forward and runs its action.
    if (spec?.kind === "toast" && this.person.notifications === "system") {
      const note = spec.notification ?? {};
      const tag = `${this.notificationPrefix}${id}`;
      this.takeNotificationAction(id);
      // The platform only reports clicks. Bound the history of alerts that can still run an action.
      if (this.notificationActions.length === 256) SN.dismiss(`${this.notificationPrefix}${this.notificationActions.shift()![0]}`);
      this.notificationActions.push([id, note.action ?? null]);
      SN.show({ tag, title: str(note.title) ?? "", body: str(note.body) ?? "" }, () => {
        const action = this.takeNotificationAction(id);
        const name = str(action?.name);
        if (name) void this.run(name, action.args ?? null);
      });
      return;
    }
    this.overlays.push({ id, spec: structuredClone(spec) });
    this.hooks.openOverlay?.(id, structuredClone(spec));
  }

  private takeNotificationAction(id: string): Json | undefined {
    const i = this.notificationActions.findIndex(([key]) => key === id);
    return i < 0 ? undefined : this.notificationActions.splice(i, 1)[0]![1];
  }

  closeOverlay(id: string): void {
    if (this.takeNotificationAction(id) !== undefined) {
      SN.dismiss(`${this.notificationPrefix}${id}`);
      return;
    }
    const i = this.overlays.findIndex((o) => o.id === id);
    if (i < 0) return;
    this.overlays.splice(i, 1);
    this.hooks.closeOverlay?.(id);
  }

  private modalKeys(o: Overlay): boolean {
    const kind = o.spec?.kind;
    return kind !== "toast" && kind !== "window";
  }

  // ---- the welcome and What's new (window.rs:926-976, update_notes.rs) -------

  /** `update_notes::started`: this run against the version that ran before, recorded in update-notes.json. */
  launch(firstInstall = this.shared("frame.welcomed") === null): Launch {
    if (!this.launched) {
      this.launched = new Launch(readRecord(this.home.read("update-notes.json")), this.version, firstInstall);
      this.home.put("update-notes.json", JSON.stringify(this.launched.record, null, 2));
    }
    return this.launched;
  }

  /**
   * What herdr-app opens once the window is up (window.rs:926-933): the
   * welcome on a first install (no `frame.welcomed` yet), else What's new
   * when this version brought a spotlight not shown yet.
   */
  openAtStart(): "welcome" | "whatsnew" | null {
    const first = this.shared("frame.welcomed") === null;
    const l = this.launch(first);
    if (first) {
      this.openWelcome();
      return "welcome";
    }
    if (l.spotlights(this.notes).length) {
      this.openWhatsNew(false);
      return "whatsnew";
    }
    return null;
  }

  /** `open_welcome`: a movable window over the live app, centered. */
  openWelcome(): void {
    this.openOverlay(this.newOverlayId(), { mod: "frame-welcome", kind: "window", width: 660, height: 600 });
  }

  private viewport(): { width: number; height: number } {
    const g = globalThis as Json;
    return { width: typeof g.innerWidth === "number" ? g.innerWidth : 1280, height: typeof g.innerHeight === "number" ? g.innerHeight : 800 };
  }

  /** `open_whats_new`: asked for, this version's notes (no update waits here); else the spotlights. None: Settings > Updates. */
  openWhatsNew(asked: boolean): void {
    const l = this.launch();
    const notes = asked ? l.range(this.notes, null) : l.spotlights(this.notes);
    if (!notes.length) {
      void this.runAs("app.settings", { section: "updates" }, true);
      return;
    }
    const v = this.viewport();
    const zoom = this.person.zoom || 1;
    const width = Math.min(880, Math.max(1, v.width / zoom - 24));
    const height = Math.min(760, Math.max(1, v.height / zoom - 24));
    this.openOverlay(this.newOverlayId(), { mod: "frame-whatsnew", kind: "window", width, height, props: { notes } });
  }

  /** `presentUpdateNotes`: spotlight versions shown in full. */
  presentNotes(versions: string[]): void {
    const l = this.launch();
    l.present(versions, this.notes);
    this.home.put("update-notes.json", JSON.stringify(l.record, null, 2));
  }

  /**
   * `write_person` for one change: settings.json as read now, changed, written
   * back; a broken settings.json is left alone, as in herdr-app.
   */
  private writePerson(change: (p: Json) => void): void {
    const raw = this.home.read("settings.json");
    let p: Json;
    try {
      p = raw && raw.trim() ? JSON.parse(raw) : {};
      if (!isObject(p)) return;
    } catch {
      return;
    }
    change(p);
    this.home.put("settings.json", JSON.stringify(p, null, 2) + "\n");
  }

  private confirm(title: string, detail: string, command: string, args: Json): void {
    this.openOverlay(this.newOverlayId(), { mod: "confirm", kind: "dialog", width: 380, props: { title, detail, command: { name: command, args } } });
  }

  // ---- commands (window.rs:3212-3390) ---------------------------------------

  /** A person's command (keys, clicks, menus, mods): a failure shows as a toast. */
  run(name: string, args: Json = null): Promise<Json> {
    return this.serial(async () => {
      const reply = await this.runAs(name, args, true);
      if (typeof reply?.error === "string") {
        this.openOverlay(this.newOverlayId(), { kind: "toast", notification: { title: `${name} failed`, body: reply.error, level: "error" } });
      }
      return reply;
    });
  }

  /** A script's or an agent's command: never a dialog, its reply says what happened. */
  runScript(name: string, args: Json = null): Promise<Json> {
    return this.serial(() => this.runAs(name, args, false));
  }

  /** The checks run() makes before it queues a command (mods.rs: a mod's run throws on these). */
  static check(name: string, args: Json): string | null {
    const current = K.current(name);
    const [n] = current.split(":", 1);
    const c = C.find(current) ?? (current.includes(":") ? C.find(n!) : undefined);
    if (!c) return null;
    return C.validateArgs(c, args);
  }

  private modOverlay(name: string): Json | null {
    const j = this.hooks.modJson?.(name);
    if (!j) return null;
    return isObject(j.overlay) ? structuredClone(j.overlay) : {};
  }

  async runAs(name: string, args: Json, person: boolean): Promise<Json> {
    name = K.current(name);
    const colon = name.indexOf(":");
    if (colon >= 0) {
      const [n, v] = [name.slice(0, colon), name.slice(colon + 1)];
      const c = C.find(n);
      if (c) {
        const e = C.validateArgs(c, args);
        if (e) return { error: e };
        if (c.args.length === 0) return { error: `${n}: unexpected shorthand argument; valid arguments: none` };
        const short = C.shorthand(c, v)!;
        return this.runAs(n, { ...short, ...(isObject(args) ? args : {}) }, person);
      }
    }
    const command = C.find(name);
    if (!command) {
      // `<mod>.<command>` goes to that mod's nextCommand() (window.rs run_as).
      const dot = name.indexOf(".");
      if (dot > 0 && this.hooks.modCommand?.(name.slice(0, dot), name.slice(dot + 1))) return { ok: true };
    }
    if (!command) return { error: `unknown command ${JSON.stringify(name)}: see \`herdr-app commands\`; a mod's are <mod>.<command> and need the mod loaded` };
    const e = C.validateArgs(command, args);
    if (e) return { error: e };
    if (person && name.endsWith(".rename") && (args?.name === undefined || args?.name === null)) {
      this.askName(name, args);
      return { asked: "name" };
    }
    const miss = C.missing(command, args);
    if (miss) return { error: `${name} needs ${miss}` };
    let a = isObject(args) ? { ...args } : {};
    // A new space goes on the named machine, else the shown space's, else this computer (window.rs:3333).
    if (name === "space.new") a.machine = newSpaceMachine(a, person, this.model);
    if (STRUCTURAL.has(name)) {
      const node = arg(a, "id") ?? arg(a, "space") ?? arg(a, "pane");
      const target = (node ? (this.model.space(node) ?? this.model.spaceOf(node)) : undefined) ?? this.model.activeSpace();
      const machine =
        name === "space.new" ? (str(a.machine) || null) : name === "terminal.park" ? machineOf(arg(a, "terminal") ?? "") : (target?.machine ?? null);
      const err = this.requireDocument(machine);
      if (err) return { error: err };
    }
    if (name === "layout.resize") {
      const id = arg(a, "id");
      const space = id ? this.model.spaceOf(id) : undefined;
      const err = space ? this.requireDocument(space.machine) : null;
      if (err) return { error: err };
    }
    const reply = await this.dispatch(name, a, person);
    this.flushDocuments(false);
    return reply ?? { ok: true };
  }

  private askName(name: string, args: Json): void {
    const a = isObject(args) ? { ...args } : {};
    let title: string, hint: string, current: string | null;
    if (name === "space.rename") {
      const id = arg(a, "id") ?? this.model.active;
      current = id ? (this.model.space(id)?.name ?? null) : null;
      a.id = id;
      [title, hint] = ["rename space", "empty: named after its folder"];
    } else if (name === "pane.rename") {
      const id = arg(a, "pane") ?? this.model.focusedPane();
      const t = id ? this.model.tabOf(id) : undefined;
      current = id && t ? (L.find(t.root, id)?.title ?? null) : null;
      a.pane = id;
      [title, hint] = ["rename pane", "empty: unnamed"];
    } else {
      const id = arg(a, "id") ?? this.model.activeTab()?.id ?? null;
      current = id ? (this.model.tab(id)?.name ?? null) : null;
      a.id = id;
      [title, hint] = ["rename tab", "empty: its number"];
    }
    if (this.overlays.some((o) => o.id === "rename")) return this.closeOverlay("rename");
    this.openOverlay("rename", { mod: "prompt", kind: "dialog", width: 380, props: { title, value: current ?? "", hint, command: { name, args: a } } });
  }

  // ---- spawning (window.rs:2846-3016) ----------------------------------------

  private folderFor(space: string): string {
    const p = this.model.space(space);
    const fp = p?.activeTab()?.focusedPane();
    const a = fp ? this.model.addressOf(fp) : null;
    return (a ? this.cwds.get(a) : undefined) ?? p?.folder ?? "";
  }

  private async spawn(argv: string[] | null, cwd: string, follow: boolean, space: string, ctx: string, on: string | null): Promise<[string, string]> {
    const err = this.requireDocument(on);
    if (err) throw new Error(err);
    const labels = { "herdr.space": local(space, on), "herdr.tab": local(ctx, on), "herdr.seen": "0" };
    const env = { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "herdr" };
    let addr: string, folder: string;
    try {
      [addr, folder] = await runFollowingFolder(cwd, follow, on, "", async (dir) => {
        const r = await this.core.call("terminal.run", { argv: argv ?? [], cwd: dir, env, labels, on, keep: true }, 20_000);
        return r.address as string;
      });
    } catch (e) {
      throw new Error(`cannot start a terminal: ${(e as Error).message}`);
    }
    this.born.set(addr, this.now());
    if (folder !== "") this.cwds.set(addr, folder);
    return [addr, folder];
  }

  private async newSpace(name: string, folder: string | null, ctxName: string | null, argv: string[] | null, task: string | null, machine: string | null, focus: boolean): Promise<Json> {
    const follow = folder === null;
    const on = machine;
    const fp = this.model.focusedPane();
    const fa = fp ? this.model.addressOf(fp) : null;
    const here = fa && machineOf(fa) === on ? (this.cwds.get(fa) ?? null) : null;
    const dir = folder ?? here ?? "";
    const [space, ctx, p] = [this.model.freshIdOn("sp", on), this.model.freshIdOn("tb", on), this.model.freshIdOn("p", on)];
    const [addr, used] = await this.spawn((on !== null ? agentArgv(argv, task) : null) ?? argv, dir, follow, space, ctx, on);
    const tab = Tab.new(ctx, (ctxName ?? "").trim(), p, addr);
    if (focus) this.model.addSpace(space, name.trim(), used, tab);
    else this.model.addSpaceUnshown(space, name.trim(), used, tab);
    this.model.space(space)!.machine = machine;
    return { space, tab: ctx, terminal: addr };
  }

  private async newTab(spaceArg: string | null, name: string, folder: string | null, argv: string[] | null, task: string | null, focus: boolean): Promise<Json> {
    const space = spaceArg ?? this.model.activeSpace()?.id ?? null;
    if (space === null) throw new Error("no space yet: make one first (space.new)");
    if (!this.model.space(space)) throw new Error(`no space ${JSON.stringify(space)}`);
    const follow = folder === null;
    const dir = folder ?? this.folderFor(space);
    const on = this.model.space(space)!.machine;
    const [ctx, p] = [this.model.freshIdOn("tb", on), this.model.freshIdOn("p", on)];
    const [addr] = await this.spawn((on !== null ? agentArgv(argv, task) : null) ?? argv, dir, follow, space, ctx, on);
    this.addNewTab(space, Tab.new(ctx, name.trim(), p, addr), focus);
    return { space, tab: ctx, terminal: addr };
  }

  private addNewTab(space: string, tab: Tab, focus: boolean): void {
    if (focus) {
      this.model.addTab(space, tab);
      this.model.active = space;
    } else this.model.addTabUnselected(space, tab);
  }

  private newModTab(spaceArg: string | null, name: string, m: string, props: Json, focus: boolean): Json {
    const space = spaceArg ?? this.model.activeSpace()?.id ?? null;
    if (space === null) throw new Error("no space yet: make one first (space.new)");
    if (!this.model.space(space)) throw new Error(`no space ${JSON.stringify(space)}`);
    if (!this.hooks.modJson?.(m)) throw new Error(`no mod ${JSON.stringify(m)} in mods/`);
    const machine = this.model.space(space)!.machine;
    const err = this.requireDocument(machine);
    if (err) throw new Error(err);
    const [ctx, p] = [this.model.freshIdOn("tb", machine), this.model.freshIdOn("p", machine)];
    this.addNewTab(space, Tab.withPane(ctx, name.trim(), L.block(p, { mod: m, props })), focus);
    return { space, tab: ctx, pane: p };
  }

  private async split(paneArg: string | null, ax: "row" | "column", argv: string[] | null, folder: string | null): Promise<Json> {
    const target = paneArg ?? this.model.focusedPane();
    if (target === null) throw new Error("no pane to split");
    const [p, c] = [this.model.spaceOf(target), this.model.tabOf(target)];
    if (!p || !c) throw new Error(`no pane ${JSON.stringify(target)}`);
    const targetAddr = this.model.addressOf(target);
    const follow = folder === null;
    const cwd = folder ?? (targetAddr ? this.cwds.get(targetAddr) : undefined) ?? p.folder;
    const on = (targetAddr ? machineOf(targetAddr) : null) ?? p.machine;
    const added = this.model.freshIdOn("p", on);
    const [addr] = await this.spawn(argv, cwd, follow, p.id, c.id, on);
    this.model.split(target, ax, added, addr);
    return { pane: added, terminal: addr };
  }

  private splitMod(paneArg: string | null, ax: "row" | "column", name: string, props: Json): Json {
    const target = paneArg ?? this.model.focusedPane();
    if (target === null) throw new Error("no pane to split");
    if (!this.model.tabOf(target)) throw new Error(`no pane ${JSON.stringify(target)}`);
    if (!this.hooks.modJson?.(name)) throw new Error(`no mod ${JSON.stringify(name)} in mods/`);
    const machine = this.model.spaceOf(target)?.machine ?? null;
    const err = this.requireDocument(machine);
    if (err) throw new Error(err);
    const added = this.model.freshIdOn("p", machine);
    this.model.splitWith(target, ax, L.block(added, { mod: name, props }));
    return { pane: added };
  }

  // ---- terminal changes (window.rs:3068-3210) --------------------------------

  private keepTerminal(addr: string, place: string): Json {
    const own = this.model.paneOf(addr);
    if (own) {
      this.model.focusPane(own);
      return { pane: own };
    }
    if (!this.live.has(addr)) throw new Error(`no running terminal ${JSON.stringify(addr)}`);
    if (this.changingTerminals.has(addr)) throw new Error("This terminal already has a pane change in progress.");
    const space = this.model.activeSpace()?.id;
    if (!space) throw new Error("no space to keep it in");
    const machine = this.model.space(space)!.machine;
    if (machineOf(addr) !== machine) throw new Error("A terminal's pane must stay on its own machine.");
    const err = this.requireDocument(machine);
    if (err) throw new Error(err);
    const target = place === "right" || place === "down" ? this.model.focusedPane() : null;
    const ctx = (target ? this.model.tabOf(target)?.id : undefined) ?? this.model.freshIdOn("tb", machine);
    const p = this.model.freshIdOn("p", machine);
    const rec = this.live.get(addr);
    const app = this.model.agents.get(addr)?.app ?? null;
    const name = str(rec?.name) || (app ? P.name(app) : null) || addr;
    const axis = place === "right" ? "row" : "column";
    this.startTerminalChange(addr, { keep: true, space, tab: ctx, pane: p, name, target, axis });
    return { pending: true, terminal: addr, pane: p, tab: ctx };
  }

  private parkTerminal(addr: string): Json {
    const err = this.requireDocument(machineOf(addr));
    if (err) throw new Error(err);
    if (this.changingTerminals.has(addr)) throw new Error("This terminal already has a pane change in progress.");
    this.startTerminalChange(addr, { keep: false });
    return { pending: true, terminal: addr };
  }

  private startTerminalChange(address: string, change: Json): void {
    const machine = machineOf(address);
    const labels = change.keep ? { "herdr.space": local(change.space, machine), "herdr.tab": local(change.tab, machine) } : { "herdr.space": "", "herdr.tab": "" };
    this.changingTerminals.add(address);
    void (async () => {
      let error: string | null = null;
      try {
        await this.core.call("terminal.label", { terminal: address, labels });
        await this.core.call("terminal.keep", { terminal: address, keep: change.keep });
      } catch (e) {
        error = (e as Error).message;
      }
      await this.serial(() => this.applyTerminalChange(address, change, error));
    })();
  }

  private applyTerminalChange(address: string, change: Json, error: string | null): void {
    this.changingTerminals.delete(address);
    if (error !== null) {
      this.layoutNotice("Could not change terminal pane", error);
      return;
    }
    if (change.keep) {
      if (!this.live.has(address)) return;
      if (!this.model.space(change.space)) {
        try {
          this.parkTerminal(address);
        } catch {}
        return;
      }
      if (this.model.paneOf(address) === null) {
        const t = this.model.tab(change.tab);
        const destination = (change.target && this.model.tabOf(change.target)?.id === change.tab ? change.target : null) ?? (t ? L.panes(t.root)[0]?.id : null);
        if (destination) this.model.split(destination, change.axis, change.pane, address);
        else this.model.addTab(change.space, Tab.new(change.tab, change.name, change.pane, address));
      }
      const p = this.model.paneOf(address);
      if (p) this.model.focusPane(p);
    } else {
      const p = this.model.paneOf(address);
      if (p) this.model.removePane(p);
    }
    this.sync();
    this.flushDocuments(false);
  }

  private closeTerminals(addrs: string[]): void {
    this.kill(killTargets(addrs, this.model, this.live, () => true));
  }

  private kill(addrs: string[]): void {
    for (const a of addrs) this.closingTerminals.set(a, false);
    void (async () => {
      for (const address of addrs) {
        let ok = true;
        try {
          await this.core.call("terminal.kill", { terminal: address });
        } catch {
          ok = false;
        }
        if (ok && this.live.has(address)) this.closingTerminals.set(address, true);
        else this.closingTerminals.delete(address);
      }
    })();
  }

  // ---- dispatch (window.rs:3391-4056) ----------------------------------------

  private findNode(id: string): Node | null {
    const c = L.find(this.chrome, id);
    if (c) return c;
    for (const t of this.model.tabs()) {
      const n = L.find(t.root, id);
      if (n) return n;
    }
    return null;
  }

  private focusOf(a: Json): boolean | null {
    if (a.focus === undefined || a.focus === null) return true;
    return typeof a.focus === "boolean" ? a.focus : null;
  }

  private argvOf(a: Json): string[] | null {
    return Array.isArray(a.argv) && a.argv.every((x: unknown) => typeof x === "string") ? a.argv : null;
  }

  /** Runs one command; returns its reply (an `error`, or what it made), or null for `{ok: true}`. */
  async dispatch(name: string, a: Json, person: boolean): Promise<Json> {
    const fail = (message: string) => ({ error: message });
    const answer = async (f: () => Json | Promise<Json>) => {
      try {
        return await f();
      } catch (e) {
        return fail((e as Error).message);
      }
    };
    const m = this.model;
    const activeCtx = m.activeTab()?.id ?? null;
    let reply: Json = null;
    if (DRAWN.has(name)) {
      if (!this.hooks.drawn) return fail(`${name} needs the terminal views, which the app draws: not available through the herdr module yet`);
      reply = await answer(() => this.hooks.drawn!(name, a));
      if (reply?.error) return reply;
      this.sync();
      return reply;
    }
    if (CUT.has(name)) return fail(`${name} is not available in Herdr for ChromeOS (see docs/herdr-parity.md)`);
    switch (name) {
      case "space.new": {
        const focus = this.focusOf(a);
        if (focus === null) return fail("space.new focus is true or false");
        reply = await answer(() => this.newSpace(arg(a, "name") ?? "", arg(a, "folder"), arg(a, "tab"), this.argvOf(a), arg(a, "task"), str(a.machine) || null, focus));
        if (reply?.error) return reply;
        break;
      }
      case "space.close": {
        const id = arg(a, "id") ?? m.active;
        if (id === null) return fail("no space to close");
        const p = m.space(id);
        if (!p) return fail(`no space ${JSON.stringify(id)}`);
        if (a.confirmed !== true) {
          if (!person) return fail("space.close ends its terminals: pass confirmed: true");
          const panes = p.tabs.reduce((n, c) => n + L.panes(c.root).length, 0);
          this.confirm("Close space?", `${m.spaceName(p, "")} — ${p.tabs.length} tabs, ${panes} terminals`, "space.close", { id, confirmed: true });
          return null;
        }
        this.closeTerminals(m.removeSpace(id));
        break;
      }
      case "space.rename": {
        const id = arg(a, "id") ?? m.active;
        if (id === null) return fail("no space to rename");
        const n = arg(a, "name");
        if (n === null) return fail("space.rename needs name (empty: automatic)");
        const p = m.space(id);
        if (!p) return fail(`no space ${JSON.stringify(id)}`);
        p.name = n.trim();
        break;
      }
      case "space.move": {
        const [id, i] = [arg(a, "id"), u64(a.index)];
        if (id === null || i === null) return fail("space.move needs id and index");
        if (!m.moveSpace(id, i)) return fail(`no space ${JSON.stringify(id)}`);
        break;
      }
      case "space.select": {
        let id = arg(a, "id");
        if (id === null) {
          const i = u64(a.index);
          id = i !== null && i >= 1 ? (m.spaces[i - 1]?.id ?? null) : null;
        }
        if (id === null || !m.space(id)) return fail("no such space");
        m.active = id;
        break;
      }
      case "space.next":
      case "space.prev": {
        const n = m.spaces.length;
        const i = m.activeIndex();
        if (i !== null && n > 0) m.active = m.spaces[name === "space.next" ? (i + 1) % n : (i + n - 1) % n]!.id;
        break;
      }
      case "tab.new": {
        const focus = this.focusOf(a);
        if (focus === null) return fail("tab.new focus is true or false");
        const n = arg(a, "name") ?? "";
        const modName = arg(a, "mod");
        if (modName !== null) reply = await answer(() => this.newModTab(arg(a, "space"), n, modName, a.props ?? null, focus));
        else if (person && a.space == null && !m.activeSpace()) reply = await answer(() => this.newSpace("", arg(a, "folder"), n, this.argvOf(a), arg(a, "task"), null, focus));
        else reply = await answer(() => this.newTab(arg(a, "space"), n, arg(a, "folder"), this.argvOf(a), arg(a, "task"), focus));
        if (reply?.error) return reply;
        break;
      }
      case "tab.close": {
        const id = arg(a, "id") ?? activeCtx;
        if (id === null) return fail("no tab to close");
        const p = m.spaceOf(id);
        if (!p || !p.tab(id)) return fail(`no tab ${JSON.stringify(id)}`);
        if (p.tabs.length === 1) return this.dispatch("space.close", { id: p.id, confirmed: a.confirmed ?? null }, person);
        const [addrs] = m.removeTab(id);
        this.closeTerminals(addrs);
        break;
      }
      case "tab.rename": {
        const id = arg(a, "id") ?? activeCtx;
        if (id === null) return fail("no tab to rename");
        const n = arg(a, "name");
        if (n === null) return fail("tab.rename needs name (empty: its number)");
        const c = m.tab(id);
        if (!c) return fail(`no tab ${JSON.stringify(id)}`);
        c.name = n.trim();
        break;
      }
      case "tab.move": {
        const id = arg(a, "id") ?? activeCtx;
        if (id === null) return fail("no tab");
        const [i, by] = [u64(a.index), i64(a.by)];
        let moved: boolean;
        if (i !== null && by === null) moved = m.moveTab(id, i);
        else if (i === null && by !== null) moved = m.shiftTab(id, by);
        else return fail("tab.move needs index or by");
        if (!moved) return fail(`no tab ${JSON.stringify(id)}`);
        break;
      }
      case "pane.rename": {
        const p = arg(a, "pane") ?? m.focusedPane();
        if (p === null) return fail("no pane to rename");
        const n = arg(a, "name");
        if (n === null) return fail("pane.rename needs name (empty: unnamed)");
        const t = m.tabOf(p);
        const node = t ? L.find(t.root, p) : null;
        if (!node || !L.isPane(node)) return fail(`no pane ${JSON.stringify(p)}`);
        if (n.trim() === "") delete node.title;
        else node.title = n.trim();
        break;
      }
      case "tab.settle":
      case "tab.unsettle": {
        const id = arg(a, "id") ?? activeCtx;
        if (id === null) return fail("no tab");
        const found = name === "tab.settle" ? m.settle(id, this.now()) : m.tab(id) !== undefined && (m.unsettle(id), true);
        if (!found) return fail(`no tab ${JSON.stringify(id)}`);
        break;
      }
      case "tab.select": {
        let id = arg(a, "id");
        if (id === null) {
          const i = u64(a.index);
          id = i !== null && i >= 1 ? (m.activeSpace()?.tabs.filter((c) => c.settled === null)[i - 1]?.id ?? null) : null;
        }
        if (id === null || !m.selectTab(id)) return fail("no such tab");
        break;
      }
      case "tab.next":
      case "tab.prev": {
        const p = m.activeSpace();
        const i = p && activeCtx !== null ? p.tabs.findIndex((x) => x.id === activeCtx) : -1;
        if (p && i >= 0) {
          const n = p.tabs.length;
          for (let k = 1; k < n; k++) {
            const c = p.tabs[name === "tab.next" ? (i + k) % n : (i + n * k - k) % n]!;
            if (c.settled === null) {
              m.selectTab(c.id);
              break;
            }
          }
        }
        break;
      }
      case "pane.split": {
        const dir = arg(a, "direction");
        const ax = dir === "right" ? "row" : dir === "down" ? "column" : null;
        if (ax === null) return fail(`pane.split direction is "right" or "down", not ${dir === null ? "None" : `Some(${JSON.stringify(dir)})`}`);
        const modName = arg(a, "mod");
        reply = await answer(() => (modName !== null ? this.splitMod(arg(a, "pane"), ax, modName, a.props ?? null) : this.split(arg(a, "pane"), ax, this.argvOf(a), null)));
        if (reply?.error) return reply;
        break;
      }
      case "pane.close": {
        const p = arg(a, "pane") ?? m.focusedPane();
        if (p === null) return fail("no pane to close");
        const c = m.tabOf(p);
        if (!c) return fail(`no pane ${JSON.stringify(p)}`);
        const node = L.find(c.root, p);
        if (node && !L.closable(node)) return null;
        if (L.panes(c.root).length === 1) return this.dispatch("tab.close", { id: c.id }, person);
        const addr = m.addressOf(p);
        m.removePane(p);
        this.closeTerminals(addr ? [addr] : []);
        break;
      }
      case "pane.zoom": {
        const p = arg(a, "pane") ?? m.focusedPane();
        if (p !== null) m.toggleZoom(p);
        break;
      }
      case "pane.focus": {
        const t = arg(a, "terminal");
        const p = arg(a, "pane") ?? (t !== null ? m.paneOf(t) : null);
        if (p === null || !m.tabOf(p)) return fail("no such pane");
        m.focusPane(p);
        this.agent = m.addressOf(p);
        this.swapped.delete(p);
        break;
      }
      case "pane.swap": {
        if (a.direction !== undefined && a.direction !== null && typeof a.direction !== "string") return fail("pane.swap direction must be a string (or null to omit it)");
        const [dir, target] = [arg(a, "direction"), arg(a, "target")];
        if (dir !== null && target !== null) return fail("pane.swap takes direction or target, not both");
        if (dir === null && target === null) return fail("pane.swap needs direction or target");
        if (dir !== null) {
          if (!["left", "right", "up", "down"].includes(dir)) return fail(`pane.swap direction is left, right, up or down, not ${JSON.stringify(dir)}`);
          return fail("pane.swap with a direction needs the panes' places on screen, which the app draws: use target");
        }
        const p = arg(a, "pane") ?? m.focusedPane();
        if (p === null) return fail("no pane to swap");
        const e = m.swapPanes(p, target!);
        if (e) return fail(e);
        break;
      }
      case "terminal.open": {
        const argv = this.argvOf(a);
        const place = arg(a, "place") ?? "tab";
        if (place === "right") reply = await answer(() => this.split(null, "row", argv, arg(a, "folder")));
        else if (place === "down") reply = await answer(() => this.split(null, "column", argv, arg(a, "folder")));
        else {
          const first = argv?.[0];
          const n = arg(a, "name") ?? (first !== undefined ? (first.split("/").pop() ?? first) : "shell");
          reply = await answer(() => this.newTab(null, n, arg(a, "folder"), argv, null, true));
        }
        if (reply?.error) return reply;
        break;
      }
      case "terminal.keep":
        reply = await answer(() => this.keepTerminal(arg(a, "terminal") ?? "", arg(a, "place") ?? "tab"));
        if (reply?.error) return reply;
        break;
      case "terminal.park":
        reply = await answer(() => this.parkTerminal(arg(a, "terminal") ?? ""));
        if (reply?.error) return reply;
        break;
      case "terminal.pin": {
        if (typeof a.pinned !== "boolean") return fail("terminal.pin pinned is true or false");
        const t = arg(a, "terminal") ?? "";
        if (!this.live.has(t)) return fail(`no running terminal ${JSON.stringify(t)}`);
        this.core.call("terminal.label", { terminal: t, labels: { "herdr.pinned": a.pinned ? "1" : "" } }).catch(() => {});
        break;
      }
      case "terminal.kill": {
        const t = arg(a, "terminal") ?? "";
        if (!this.live.has(t)) return fail(`no running terminal ${JSON.stringify(t)}`);
        this.kill(killTargets([t], m, this.live, () => true));
        break;
      }
      case "terminal.right_click": {
        const to = a.to === "program" ? "program" : a.to === "menu" ? "" : null;
        if (to === null) return fail(`terminal.right_click to is "program" or "menu", not ${JSON.stringify(a.to ?? null)}`);
        const fp = m.focusedPane();
        const t = arg(a, "terminal") ?? (fp ? m.addressOf(fp) : null);
        if (t === null || !this.live.has(t)) return fail("no such running terminal");
        void this.core.call("terminal.label", { terminal: t, labels: { "herdr.right-click": to } }).catch(() => {});
        return null;
      }
      case "terminal.peek": {
        const t = arg(a, "terminal") ?? "";
        if (!this.live.has(t)) return fail(`no running terminal ${JSON.stringify(t)}`);
        this.closeOverlay("terminal-peek");
        this.openOverlay("terminal-peek", {
          kind: "dialog", width: 0.8, height: 0.8,
          layout: { type: "column", children: [{ type: "block", size: { px: 34 }, content: { mod: "peek", props: { terminal: t } } }, { type: "block", content: { terminal: t } }] },
        });
        break;
      }
      case "terminal.show": {
        const p = arg(a, "pane") ?? m.focusedPane();
        const t = arg(a, "terminal");
        const target = t !== null && this.live.has(t) ? t : null;
        if (p !== null) {
          const own = target ? m.paneOf(target) : null;
          if (target && own) {
            this.swapped.delete(p);
            m.focusPane(own);
          } else if (target) {
            this.swapped.set(p, target);
            m.focusPane(p);
          } else this.swapped.delete(p);
        }
        break;
      }
      case "agent.focus": {
        const t = arg(a, "terminal") ?? "";
        if (!this.live.has(t)) return fail(`no running terminal ${JSON.stringify(t)}`);
        this.focusAgent(t);
        break;
      }
      case "agent.next":
      case "agent.prev": {
        const order = this.agentOrderList();
        if (!order.length) return null;
        const shown = this.shownAgent();
        const cur = shown ? this.rootAgent(shown) : null;
        const n = order.length;
        const i = cur !== null ? order.indexOf(cur) : -1;
        const next = i >= 0 ? (name === "agent.next" ? (i + 1) % n : (i + n - 1) % n) : name === "agent.next" ? 0 : n - 1;
        this.focusAgent(order[next]!);
        break;
      }
      case "agent.select": {
        const i = u64(a.index);
        if (i === null || i < 1) return fail("agent.select needs an index (1 = first)");
        const addr = this.agentOrderList()[i - 1];
        if (!addr) return fail("no such agent");
        this.focusAgent(addr);
        break;
      }
      case "layout.set":
        return fail("Only supported click/look fields can change on Herdr's own layouts: clone one for other changes");
      case "layout.toggle":
      case "layout.show":
      case "layout.hide": {
        const id = arg(a, "id") ?? "";
        const n = L.find(this.chrome, id);
        if (!n) return fail(`no node ${JSON.stringify(id)} in the shown layout`);
        n.hidden = name === "layout.toggle" ? !n.hidden : name === "layout.hide";
        if (!n.hidden) delete n.hidden;
        break;
      }
      case "layout.resize": {
        const id = arg(a, "id") ?? "";
        const n = this.findNode(id);
        if (!n) return fail(`no node ${JSON.stringify(id)}`);
        if (typeof a.px === "number") n.size = { px: a.px };
        else if (typeof a.weight === "number") n.size = { weight: a.weight };
        break;
      }
      case "layout.select": {
        const [s, ch] = [arg(a, "stack") ?? "", arg(a, "child") ?? ""];
        if (!L.select(this.chrome, s, ch)) return fail(`no stack ${JSON.stringify(s)} with a child ${JSON.stringify(ch)}`);
        break;
      }
      case "mod.open": {
        const n = arg(a, "name") ?? "";
        const spec = this.modOverlay(n);
        if (spec === null) return fail(`no mod folder ${JSON.stringify(n)}`);
        spec.mod = n;
        const id = `mod-${n}`;
        if (this.overlays.some((o) => o.id === id)) this.closeOverlay(id);
        else this.openOverlay(id, spec);
        return null;
      }
      case "overlay.close": {
        const id = arg(a, "id") ?? [...this.overlays].reverse().find((o) => this.modalKeys(o))?.id ?? null;
        if (id !== null) this.closeOverlay(id);
        return null;
      }
      case "app.palette": {
        if (this.overlays.some((o) => o.id === "palette")) this.closeOverlay("palette");
        else this.openOverlay("palette", { mod: "frame-palette", kind: "popup", at: "top", offset: 60, width: 620, height: 0.85 });
        return null;
      }
      case "app.settings": {
        const section = arg(a, "section");
        const open = this.overlays.some((o) => o.id === "settings");
        if (open && section !== null) this.closeOverlay("settings");
        if (!open || section !== null) this.openOverlay("settings", { mod: "frame-settings", kind: "dialog", width: 880, props: { section } });
        return null;
      }
      case "app.test_notification":
        SN.show(SN.TEST_NOTIFICATION);
        return null;
      case "app.help": {
        if (this.overlays.some((o) => o.id === "help")) this.closeOverlay("help");
        else this.openOverlay("help", { mod: "help", kind: "dialog", width: 640, height: 520 });
        return null;
      }
      case "app.welcome":
        this.openWelcome();
        return null;
      case "app.whats_new":
        this.openWhatsNew(true);
        return null;
      case "app.zoom_in":
      case "app.zoom_out":
      case "app.zoom_reset": {
        // settings::next_zoom: tenths, from 0.5 to 3; reset is 1.
        const steps = name === "app.zoom_in" ? 1 : name === "app.zoom_out" ? -1 : 0;
        const zoom = steps === 0 ? 1 : Math.min(30, Math.max(5, Math.round((this.person.zoom || 1) * 10) + steps)) / 10;
        this.writePerson((p) => (p.zoom = zoom));
        return null;
      }
      case "layout.switch": {
        // Herdr's default layout is the only one (deviation 14): switching to it, or to the next, keeps it.
        const n = arg(a, "name");
        if (n !== null && !SHIPPED_LAYOUTS.includes(n)) return fail(`no layout ${JSON.stringify(n)}: Herdr for ChromeOS has Herdr's default layout (main) only`);
        return null;
      }
      case "layout.reset": {
        const n = arg(a, "name") ?? this.layoutName;
        if (!SHIPPED_LAYOUTS.includes(n)) return fail(`${JSON.stringify(n)} is not a shipped layout`);
        this.chrome = structuredClone(this.fileChrome);
        break;
      }
      case "app.reset": {
        this.chrome = structuredClone(this.fileChrome);
        delete (this.chrome as Json).theme;
        break;
      }
      case "app.theme": {
        const n = arg(a, "name") ?? "";
        if (!S.themeExists(n, (p) => this.home.read(p))) return fail(`no theme ${JSON.stringify(n)}`);
        const s = this.settings();
        const choice = { light: s.theme_light, dark: s.theme_dark };
        (this.chrome as Json).theme = S.isLight(S.palette(n, (p) => this.home.read(p))[0].background) ? { ...choice, light: n } : { ...choice, dark: n };
        break;
      }
      default:
        return null;
    }
    this.sync();
    return reply;
  }
}
