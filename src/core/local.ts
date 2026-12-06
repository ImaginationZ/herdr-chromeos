// This computer's terminals: the part of herdr-core that runs a core's own
// terminals (terminals.rs, api.rs `terminal_*`, api/run.rs, viewers.rs,
// runtime.rs `record_finish`/`remove`, at 0b968a2f4218, hc 0.1.23), for the
// in-app core's machine `null` (docs/in-app-core.md, *This computer's
// terminals*). Each terminal's program is one the app starts (`Spawn`: the
// app's shell, go/shell), not a process under a holder.
//
// Each live terminal has a screen (screen.ts) on the window's ghostty
// engine, as hc keeps one per terminal: a viewer's first paint is the screen
// and `history` lines above it, a viewer with resize notifications is
// painted again after a resize, and `terminal.read` reads the screen.
//
// [hub] What differs from hc, each for want of a process or a holder:
// - Without the engine (it did not load, or not yet), a new viewer's first
//   paint is the terminal's recent output replayed (at most LOG_BYTES, from
//   a line's start), and `terminal.read` is that output without its escapes.
// - A finished terminal keeps its text (FINISHED_LINES and the screen), not
//   its screen: the engine is released when the program ends.
// - A program has no pid; `kill` ends it at once (reason `killed`).
// - The app's terminals end when the app does. At the next start, a kept
//   terminal (`keep`) gets a new shell in place, as hc restarts a kept
//   terminal after its holder was lost (`restarted`); others are finished
//   (`holder_lost`).
// - No status reports (OSC 7501), notes, parents or templates: no agent
//   runs on this computer.
// - The live folder (`foreground.cwd`, which hc reads from the foreground
//   process) is the one the program last said with OSC 7, as the app's shell
//   says it at each prompt; Files follows it.
// herdr-core is Apache-2.0, by its authors; this port is part of herdr-chromeos.

import { address as addressOf, checkName, local, parseId } from "./addr.ts";
import { deliver } from "./events.ts";
import { Params, RpcError, isObject, q, type Json, type JsonObject } from "./rpc.ts";
import type { Core } from "./runtime.ts";
import { Screen, type ScreenLoader } from "./screen.ts";
import * as wire from "./wire.ts";

/** How a program starts: what a holder's SPAWN carries. */
export interface ProgramSpec {
  /** Its address here (`t3`), as HC_TERMINAL_ID. */
  address: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  cols: number;
  rows: number;
}

/** What a program sends back: its output, and its end. */
export interface ProgramIo {
  output(bytes: Uint8Array): void;
  exit(code: number | null, signal: number | null): void;
}

export interface Program {
  input(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

/** Starts a program; throws (an Error whose message says why) for one that cannot start. */
export type Spawn = (spec: ProgramSpec, io: ProgramIo) => Program;

/** The records kept between runs. */
export interface SavedTerminals {
  next_id: number;
  terminals: JsonObject[];
}

/** How much recent output a new viewer is painted with, without a screen. */
export const LOG_BYTES = 512 * 1024;
/** History lines a finished terminal's text keeps (api.rs FINISHED_LINES). */
export const FINISHED_LINES = 1000;
/** hc's headless size, for a terminal started with none (config.rs `headless`). */
export const HEADLESS = { cols: 200, rows: 120 };
/** Finished terminals kept, at most (terminals.rs MAX_FINISHED), and for how long (RETAIN_MS). */
export const MAX_FINISHED = 500;
export const RETAIN_MS = 24 * 60 * 60 * 1000;

/** Fields of the record clients never see (terminals.rs PRIVATE). */
const PRIVATE = ["restart_env"];

interface Viewer {
  conn: wire.Conn;
  channel: number;
  observe: boolean;
  resizeNotifications: boolean;
  sizeControl: boolean;
  leads: boolean;
  size: [number, number];
  /** undefined: not active since it came back after a dropped line. */
  activeAt: number | undefined;
}

interface Term {
  id: number;
  record: JsonObject;
  program: Program | undefined;
  /** Its screen, once the engine has made one; until then (or without one), `log`. */
  screen: Screen | undefined;
  log: Uint8Array[];
  logBytes: number;
  /** A finished terminal's text, when it had a screen. */
  left: string | undefined;
  viewers: Viewer[];
  /** Called with each output, and when it ends: for waits. */
  waiters: Set<(bytes?: Uint8Array) => void>;
}

function newTerm(id: number, record: JsonObject): Term {
  return { id, record, program: undefined, screen: undefined, log: [], logBytes: 0, left: undefined, viewers: [], waiters: new Set() };
}

export class LocalTerminals {
  nextId = 1;
  readonly terms = new Map<number, Term>();
  #saving: Promise<void> = Promise.resolve();
  #noScreens = false;

  constructor(
    readonly core: Core,
    readonly spawn: Spawn | undefined,
    readonly shell: string[],
    readonly home: string,
    /** Makes each live terminal's screen; without it, or when it fails, output is replayed. */
    readonly screens?: ScreenLoader,
  ) {}

  /** The records saved last run: kept terminals restart with a new shell, others finish. */
  load(saved: SavedTerminals | undefined): void {
    if (!saved || !Array.isArray(saved.terminals)) return;
    this.nextId = Math.max(1, Number.isInteger(saved.next_id) ? saved.next_id : 1);
    const now = Date.now();
    for (const r of saved.terminals) {
      const id = typeof r["address"] === "string" ? parseId(r["address"]) : undefined;
      if (id === undefined) continue;
      const record = structuredClone(r);
      const t = newTerm(id, record);
      this.terms.set(id, t);
      this.nextId = Math.max(this.nextId, id + 1);
      if (record["state"] !== "live") continue;
      if (record["keep"] === true && this.spawn) {
        record["argv"] = [...this.shell];
        try {
          this.#start(t, { ...this.#env(t, {}) }, true);
          continue;
        } catch {
          /* finished below */
        }
      }
      Object.assign(record, { state: "finished", reason: "holder_lost", exit_code: null, signal: null, finished_ms: now, pid: null });
    }
    this.save();
  }

  save(): void {
    const save = this.core.storage.saveTerminals?.bind(this.core.storage);
    if (!save) return;
    const snapshot: SavedTerminals = { next_id: this.nextId, terminals: [...this.terms.values()].map((t) => structuredClone(t.record)) };
    this.#saving = this.#saving.then(() => save(snapshot).catch((e) => this.core.log(`core: cannot save terminals: ${String(e)}`)));
  }

  saved(): Promise<void> {
    return this.#saving;
  }

  // ---- records ---------------------------------------------------------

  /** As clients see a record (terminals.rs Public). */
  static public(record: JsonObject): JsonObject {
    const out = structuredClone(record);
    for (const k of PRIVATE) delete out[k];
    return out;
  }

  /** Records in address order (hc keeps a BTreeMap by id). */
  records(): JsonObject[] {
    return [...this.terms.values()].sort((a, b) => a.id - b.id).map((t) => LocalTerminals.public(t.record));
  }

  /** `Registry::resolve`: an id is that terminal forever; a name is the live one holding it, else the latest finished. */
  resolve(address: string): Term {
    const id = local(address, this.core.info.id, this.core.info.name);
    const n = parseId(id);
    let found: Term | undefined;
    if (n !== undefined) found = this.terms.get(n);
    else {
      const all = [...this.terms.values()].sort((a, b) => a.id - b.id);
      found = all.find((t) => t.record["state"] === "live" && t.record["name"] === id) ?? all.reverse().find((t) => t.record["name"] === id);
    }
    if (!found) throw RpcError.new("not_found", `no terminal ${q(id)}`, "see `hc ls --all`");
    return found;
  }

  #emit(t: Term, kind: string, data: Json, was?: JsonObject): void {
    deliver(this.core, kind, t.record["address"] as string, data, LocalTerminals.public(t.record), was ? LocalTerminals.public(was) : undefined);
  }

  // ---- terminal.run ----------------------------------------------------

  #env(t: Term, extra: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = { ...extra, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "ghostty", HC_TERMINAL_ID: t.record["address"] as string };
    // hc's child_env: a client's herdr identity becomes ghostty's.
    if (extra["TERM_PROGRAM"] && extra["TERM_PROGRAM"] !== "herdr") env["TERM_PROGRAM"] = extra["TERM_PROGRAM"];
    return env;
  }

  /** Starts t's program; throws spawn_failed when it cannot. */
  #start(t: Term, env: Record<string, string>, restarted: boolean): void {
    if (!this.spawn) throw RpcError.new("spawn_failed", "this core runs no programs", "check the program name and cwd");
    t.log = [];
    t.logBytes = 0;
    t.screen?.dispose();
    t.screen = undefined;
    t.left = undefined;
    const rec = t.record;
    let program: Program | undefined;
    let ended = false;
    const io: ProgramIo = {
      output: (bytes) => {
        if (ended || t.program !== program) return;
        this.#output(t, bytes);
      },
      exit: (code, signal) => {
        if (ended) return;
        ended = true;
        if (t.program !== program) return;
        this.#finish(t, code, signal, "exited");
      },
    };
    try {
      program = this.spawn(
        { address: rec["address"] as string, argv: rec["argv"] as string[], env, cwd: rec["cwd"] as string, cols: rec["cols"] as number, rows: rec["rows"] as number },
        io,
      );
    } catch (e) {
      throw RpcError.new("spawn_failed", e instanceof Error ? e.message : String(e), "check the program name and cwd");
    }
    t.program = program;
    this.#makeScreen(t, program);
    Object.assign(rec, { state: "live", pid: null, exit_code: null, signal: null, reason: null, finished_ms: null, program_started_ms: Date.now() });
    delete rec["foreground"];
    if (restarted) this.#emit(t, "restarted", LocalTerminals.public(rec));
  }

  async run(p: Params): Promise<JsonObject> {
    const argv0 = p.stringList("argv");
    const line = p.optString("line");
    let argv: string[];
    if (line !== undefined && argv0.length > 0) throw RpcError.invalidParams("give argv or line, not both");
    if (line !== undefined) argv = [this.shell[0] ?? "sh", "-c", line];
    else argv = argv0.length ? argv0 : [...this.shell];
    const size = p.p["size"];
    let cols = HEADLESS.cols;
    let rows = HEADLESS.rows;
    if (isObject(size)) {
      const c = size["cols"];
      const r = size["rows"];
      if (typeof c !== "number" || typeof r !== "number" || c < 1 || r < 1) throw RpcError.invalidParams("size.cols and size.rows must be at least 1");
      [cols, rows] = [c, r];
    }
    const name = p.optString("name");
    if (name !== undefined) {
      checkName(name);
      if ([...this.terms.values()].some((t) => t.record["state"] === "live" && t.record["name"] === name)) {
        throw RpcError.new("name_taken", `a live terminal is already named ${q(name)}`, "pick another name, or kill the one holding it");
      }
    }
    const labels = p.stringMap("labels");
    for (const k of Object.keys(labels)) checkLabelKey(k);
    const env = p.stringMap("env");
    const cwd = p.optString("cwd") || this.home;
    const id = this.nextId++;
    const record: JsonObject = {
      address: addressOf(id),
      name: name ?? null,
      labels: Object.fromEntries(Object.entries(labels).filter(([, v]) => v !== "")),
      argv,
      cwd,
      keep: p.bool("keep"),
      program_started_ms: null,
      state: "live",
      pid: null,
      exit_code: null,
      signal: null,
      reason: null,
      created_ms: Date.now(),
      finished_ms: null,
      screen: "exact",
      cols,
      rows,
      identity: "ghostty",
      status: null,
      status_ms: null,
      turn: 0,
      reported: false,
      title: "",
      parent: null,
      notify: !p.bool("no_notify"),
      die_with_parent: false,
      rm: p.bool("rm"),
      template: null,
    };
    const t = newTerm(id, record);
    this.terms.set(id, t);
    try {
      this.#start(t, this.#env(t, env), false);
    } catch (e) {
      this.terms.delete(id);
      this.save();
      throw e;
    }
    // As hc's holder reports the spawn: `created` with the record.
    this.#emit(t, "created", LocalTerminals.public(record));
    this.save();
    const result = LocalTerminals.public(record);
    if (p.bool("wait")) {
      const w = await this.#wait(t, { output: undefined, timeoutS: waitTimeout(p, this.core.timing.waitTimeoutS) });
      result["wait"] = w;
      result["output"] = this.text(t, 1000);
    }
    return result;
  }

  /** One engine per live terminal; meanwhile its output is logged, then written to the screen. */
  #makeScreen(t: Term, program: Program): void {
    if (!this.screens || this.#noScreens) return;
    this.screens().then(
      (core) => {
        if (t.program !== program || t.record["state"] !== "live" || this.terms.get(t.id) !== t) return core.dispose();
        try {
          const screen = new Screen(core, t.record["cols"] as number, t.record["rows"] as number);
          screen.write(concat(t.log));
          t.screen = screen;
          t.log = [];
          t.logBytes = 0;
        } catch (e) {
          core.dispose();
          this.#noScreen(e);
        }
      },
      (e) => this.#noScreen(e),
    );
  }

  #noScreen(e: unknown): void {
    if (this.#noScreens) return;
    this.#noScreens = true;
    this.core.log(`core: no screen for This computer's terminals, their output is replayed: ${String(e)}`);
  }

  // ---- output, the end ---------------------------------------------------

  #output(t: Term, bytes: Uint8Array): void {
    const text = latin1(bytes);
    this.#title(t, text);
    this.#folder(t, text);
    if (t.screen) {
      t.screen.write(bytes);
      for (const v of t.viewers) v.conn.with((out) => out.data(v.channel, bytes));
      for (const w of [...t.waiters]) w(bytes);
      return;
    }
    // A reset or a cleared history starts the replay over (RIS, ED 3).
    const cut = Math.max(text.lastIndexOf("\x1bc"), text.lastIndexOf("\x1b[3J"));
    if (cut >= 0) {
      t.log = [];
      t.logBytes = 0;
      bytes = bytes.subarray(cut);
    }
    t.log.push(bytes.slice());
    t.logBytes += bytes.byteLength;
    while (t.logBytes > LOG_BYTES && t.log.length > 1) t.logBytes -= t.log.shift()!.byteLength;
    if (t.logBytes > LOG_BYTES) {
      const only = t.log[0]!;
      const from = only.byteLength - LOG_BYTES;
      const nl = only.indexOf(10, from);
      t.log[0] = only.slice(nl >= 0 ? nl + 1 : from);
      t.logBytes = t.log[0].byteLength;
    }
    for (const v of t.viewers) v.conn.with((out) => out.data(v.channel, bytes));
    for (const w of [...t.waiters]) w(bytes);
  }

  /** OSC 0 and 2 set the title, as ghostty's screen reports it. */
  #title(t: Term, text: string): void {
    const re = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let m: RegExpExecArray | null;
    let title: string | undefined;
    while ((m = re.exec(text))) title = m[1];
    if (title === undefined || title === t.record["title"]) return;
    t.record["title"] = new TextDecoder().decode(Uint8Array.from(title, (c) => c.charCodeAt(0)));
    this.#emit(t, "title", { title: t.record["title"] });
  }

  /**
   * OSC 7 (`file://host/path`) says the program's folder: the record's
   * `foreground`, with the event hc sends when the foreground process moves
   * (`foreground`, {pid, name, argv, cwd}).
   */
  #folder(t: Term, text: string): void {
    const re = /\x1b\]7;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let m: RegExpExecArray | null;
    let said: string | undefined;
    while ((m = re.exec(text))) said = m[1];
    if (said === undefined) return;
    let cwd: string;
    try {
      const url = new URL(said);
      if (url.protocol !== "file:") return;
      cwd = decodeURIComponent(url.pathname);
    } catch {
      return;
    }
    const was = t.record["foreground"] as JsonObject | undefined;
    if (!cwd.startsWith("/") || was?.["cwd"] === cwd) return;
    const argv = (t.record["argv"] as string[]) ?? [];
    // No process, so no pid: 0, since hc's event carries a number there (Doriterm checks it).
    const fg: JsonObject = { pid: 0, name: (argv[0] ?? "").split("/").pop() ?? "", argv: [...argv], cwd };
    t.record["foreground"] = fg;
    this.#emit(t, "foreground", structuredClone(fg));
  }

  #finish(t: Term, code: number | null, signal: number | null, reason: string): void {
    if (t.record["state"] !== "live") return;
    const program = t.program;
    t.program = undefined;
    if (reason === "killed") program?.kill();
    const finished = Date.now();
    Object.assign(t.record, { state: "finished", exit_code: code, signal, reason, finished_ms: finished, pid: null });
    if (t.screen) {
      // What it left, as text; the engine goes (hc keeps a finished terminal's snapshot on disk).
      t.left = t.screen.text(FINISHED_LINES).text;
      t.screen.dispose();
      t.screen = undefined;
    }
    const end = { reason, exit_code: code, signal, finished_ms: finished };
    this.#emit(t, "finished", end);
    const reasonBytes = new TextEncoder().encode(JSON.stringify(end));
    for (const v of t.viewers) v.conn.with((out) => out.finish(v.channel, reasonBytes));
    t.viewers = [];
    for (const w of [...t.waiters]) w();
    if (t.record["rm"] === true) this.#remove(t);
    this.prune();
    this.save();
  }

  #remove(t: Term): void {
    if (!this.terms.delete(t.id)) return;
    t.screen?.dispose();
    t.screen = undefined;
    this.#emit(t, "removed", {}, t.record);
  }

  /** `expired`: finished terminals past retention, at most MAX_FINISHED, oldest first. */
  prune(): void {
    const finished = [...this.terms.values()].filter((t) => typeof t.record["finished_ms"] === "number").sort((a, b) => (a.record["finished_ms"] as number) - (b.record["finished_ms"] as number));
    const over = Math.max(0, finished.length - MAX_FINISHED);
    const now = Date.now();
    finished.forEach((t, i) => {
      if (i < over || now - (t.record["finished_ms"] as number) > RETAIN_MS) this.#remove(t);
    });
  }

  /**
   * The screen and `lines` of history as text: from its screen, or what a
   * finished one left; without a screen, about: the last `rows + lines`
   * lines of recent output, escapes stripped.
   */
  text(t: Term, lines: number): string {
    return this.#read(t, lines).text;
  }

  #read(t: Term, lines: number): { text: string; complete: boolean } {
    if (t.screen) return t.screen.text(lines);
    const rows = (t.record["rows"] as number) + (t.left === undefined ? lines : Math.min(lines, FINISHED_LINES));
    const all = t.left ?? plain(new TextDecoder().decode(concat(t.log)));
    const split = all.replace(/\n+$/, "").split("\n");
    return { text: split.slice(-rows).join("\n"), complete: true };
  }

  // ---- the terminal methods --------------------------------------------

  get(p: Params): JsonObject {
    return LocalTerminals.public(this.resolve(p.string("terminal")).record);
  }

  kill(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    if (t.record["state"] === "live") this.#finish(t, null, null, "killed");
    return LocalTerminals.public(t.record);
  }

  rm(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    const a = t.record["address"] as string;
    if (t.record["state"] === "live") throw RpcError.new("live", `${a} is still running`, `kill it first: hc kill ${a}`);
    this.#remove(t);
    this.save();
    return { removed: a };
  }

  keep(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    const keep = p.bool("keep", true);
    if (t.record["state"] !== "live") throw RpcError.invalidParams("only live terminals can be kept");
    t.record["keep"] = keep;
    this.#emit(t, "keep", { keep });
    this.save();
    return LocalTerminals.public(t.record);
  }

  label(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    const changes = p.stringMap("labels");
    for (const k of Object.keys(changes)) checkLabelKey(k);
    const was = structuredClone(t.record);
    const labels = { ...(t.record["labels"] as Record<string, string>) };
    for (const [k, v] of Object.entries(changes)) {
      if (v === "") delete labels[k];
      else labels[k] = v;
    }
    t.record["labels"] = Object.fromEntries(Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    this.#emit(t, "labels", { labels: t.record["labels"] }, was);
    this.save();
    return LocalTerminals.public(t.record);
  }

  read(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    const lines = typeof p.p["lines"] === "number" ? Math.max(0, p.p["lines"]) : 0;
    const full = t.screen?.alt === true;
    const { text, complete } = this.#read(t, lines);
    // A full-screen program keeps its history to itself (hc stitches it by scrolling; here, the screen).
    return { text, complete, how: lines > 0 && !full ? "history" : "screen" };
  }

  #live(t: Term): Program {
    if (t.record["state"] !== "live" || !t.program) {
      const a = t.record["address"] as string;
      throw RpcError.new("finished", `${a} has finished`, `read what it left: hc read ${a}`);
    }
    return t.program;
  }

  send(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    const text = p.string("text");
    const program = this.#live(t);
    // Pasted, then submitted with Enter.
    program.input(new TextEncoder().encode(text));
    program.input(new Uint8Array([13]));
    return { status: null, turn: 0, started: null };
  }

  keys(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    const names = p.stringList("keys");
    const bytes = names.map(keyBytes);
    const program = this.#live(t);
    for (const b of bytes) program.input(b);
    return { status: null, turn: 0 };
  }

  interrupt(p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    this.#live(t).input(new Uint8Array([3]));
    // No status reports here: nobody can tell what it did.
    return { outcome: "unknown", key: "ctrl+c" };
  }

  async wait(p: Params): Promise<JsonObject> {
    const t = this.resolve(p.string("terminal"));
    return this.#wait(t, { output: p.optString("output"), timeoutS: waitTimeout(p, this.core.timing.waitTimeoutS) });
  }

  /** Until it exits, prints `output`, or the timeout: `terminal.wait` for a program that reports no status. */
  #wait(t: Term, w: { output: string | undefined; timeoutS: number }): Promise<JsonObject> {
    const a = t.record["address"] as string;
    // What it printed since the wait began, the latest LOG_BYTES.
    let seen: Uint8Array[] = [];
    let seenBytes = 0;
    const result = (reason: string): JsonObject => ({
      terminal: a,
      reason,
      status: null,
      turn: 0,
      ended: t.record["state"] !== "live",
      exit_code: (t.record["exit_code"] as number | null) ?? null,
    });
    return new Promise((resolve) => {
      const done = (reason: string) => {
        t.waiters.delete(check);
        clearTimeout(timer);
        resolve(result(reason));
      };
      const check = (bytes?: Uint8Array) => {
        if (t.record["state"] !== "live") return done("exit");
        if (w.output !== undefined && bytes) {
          seen.push(bytes.slice());
          seenBytes += bytes.byteLength;
          while (seenBytes > LOG_BYTES && seen.length > 1) seenBytes -= seen.shift()!.byteLength;
          if (plain(new TextDecoder().decode(concat(seen))).includes(w.output)) {
            seen = [];
            done("output");
          }
        }
      };
      const timer = setTimeout(() => done("timeout"), w.timeoutS * 1000);
      t.waiters.add(check);
      check();
    });
  }

  // ---- viewers (viewers.rs) --------------------------------------------

  attach(conn: wire.Conn, p: Params): JsonObject {
    const t = this.resolve(p.string("terminal"));
    const a = t.record["address"] as string;
    if (t.record["state"] !== "live" || !t.program) throw RpcError.new("finished", `${a} has finished`, `read what it left: hc read ${a}`);
    const u16 = (k: string) => {
      const v = p.p[k];
      return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff ? v : 0;
    };
    const observe = p.bool("observe");
    const sizeControl = p.bool("size_control");
    const channel = conn.newChannel();
    const v: Viewer = {
      conn,
      channel,
      observe,
      resizeNotifications: observe && p.bool("resize_notifications") && !sizeControl,
      sizeControl,
      leads: false,
      size: [u16("cols"), u16("rows")],
      activeAt: p.bool("resumed") ? undefined : now(),
    };
    t.viewers.push(v);
    if (!observe) this.#applySize(t);
    const [cols, rows] = [t.record["cols"] as number, t.record["rows"] as number];
    // The first paint: hc's CAN, then the screen and `history` lines; without a screen, the recent output.
    const history = typeof p.p["history"] === "number" && Number.isInteger(p.p["history"]) && p.p["history"] > 0 ? p.p["history"] : 0;
    const paint = t.screen ? t.screen.paint(history, v.sizeControl) : concat([new Uint8Array([0x18]), ...t.log]);
    conn.with((out) => {
      out.openPaused(channel);
      if (v.sizeControl) out.sizeMarker(channel, wire.SIZE_CONTROL, notice(cols, rows, v.leads));
      else if (v.resizeNotifications) out.repaint(channel, wire.RESIZE, size4(cols, rows));
      out.data(channel, paint);
    });
    return {
      channel,
      terminal: LocalTerminals.public(t.record),
      resize_notifications: v.resizeNotifications,
      automatic_input: true,
      size_control: v.sizeControl,
    };
  }

  #viewer(conn: wire.Conn, channel: number): [Term, Viewer] | undefined {
    for (const t of this.terms.values()) {
      const v = t.viewers.find((x) => x.conn === conn && x.channel === channel);
      if (v) return [t, v];
    }
    return undefined;
  }

  /** An input frame from a viewer here; false when the channel is no viewer's here. CREDIT and CLOSE are server.ts's. */
  frame(conn: wire.Conn, channel: number, kind: number, payload: Uint8Array): boolean {
    const found = this.#viewer(conn, channel);
    if (!found) return false;
    const [t, v] = found;
    switch (kind) {
      case wire.DATA:
        if (v.observe || payload.byteLength === 0) return true;
        v.activeAt = now();
        this.#applySize(t);
        t.program?.input(payload.slice());
        return true;
      case wire.AUTOMATIC_INPUT:
        // The viewer's terminal answering the program's queries: the leader's answers only, once.
        if (!v.observe && v.leads && payload.byteLength > 0) t.program?.input(payload.slice());
        return true;
      case wire.RESIZE:
        if (payload.byteLength === 4) {
          const c = wire.readU16(payload, 0);
          const r = wire.readU16(payload, 2);
          if (c > 0 && r > 0 && !v.observe) {
            v.size = [c, r];
            v.activeAt = now();
            this.#applySize(t);
          }
        }
        return true;
      case wire.FACTS: {
        let facts: unknown;
        try {
          facts = JSON.parse(new TextDecoder().decode(payload));
        } catch {
          return true;
        }
        const size = isObject(facts) ? facts["size"] : undefined;
        if (v.sizeControl && isObject(size) && typeof size["cols"] === "number" && typeof size["rows"] === "number" && size["cols"] > 0 && size["rows"] > 0) {
          v.size = [size["cols"], size["rows"]];
        }
        if (v.leads) this.#applySize(t);
        return true;
      }
      case wire.FOCUS:
        if (payload[0] === 1 && !v.observe) {
          v.activeAt = now();
          this.#applySize(t);
        }
        return true;
    }
    return true;
  }

  /** A viewer left (`channel` undefined: the whole connection). */
  detach(conn: wire.Conn, channel: number | undefined): void {
    for (const t of this.terms.values()) {
      const before = t.viewers.length;
      const typing = t.viewers.some((v) => v.conn === conn && (channel === undefined || v.channel === channel) && !v.observe);
      t.viewers = t.viewers.filter((v) => !(v.conn === conn && (channel === undefined || v.channel === channel)));
      if (typing && t.viewers.length !== before) this.#applySize(t);
    }
  }

  /** `apply_size`: the most recently active typing viewer sets the size; with none, it stays. */
  #applySize(t: Term): void {
    if (t.record["state"] !== "live") return;
    const preserveLead = t.viewers.some((v) => v.sizeControl);
    let leader: Viewer | undefined;
    for (const v of t.viewers) {
      if (v.observe) continue;
      const key = (x: Viewer): [number, number] => [x.activeAt ?? -Infinity, preserveLead && x.activeAt === undefined && x.leads ? 1 : 0];
      if (!leader) leader = v;
      else {
        const [a1, a2] = key(v);
        const [b1, b2] = key(leader);
        if (a1 > b1 || (a1 === b1 && a2 >= b2)) leader = v;
      }
    }
    const [cur, curRows] = [t.record["cols"] as number, t.record["rows"] as number];
    let [cols, rows] = leader ? leader.size : [cur, curRows];
    if (!(cols > 0 && rows > 0)) [cols, rows] = [cur, curRows];
    const resized = cols !== cur || rows !== curRows;
    if (resized) t.screen?.resize(cols, rows);
    let repaint: Uint8Array | undefined;
    for (const v of t.viewers) {
      const leads = v === leader;
      const changed = v.leads !== leads;
      v.leads = leads;
      if (v.sizeControl) {
        if (resized || changed) v.conn.with((out) => out.sizeMarker(v.channel, wire.SIZE_CONTROL, notice(cols, rows, leads)));
      } else if (v.resizeNotifications && resized) {
        // The new grid, then the screen at it (viewers.rs `queue_resize_paints`).
        if (t.screen) repaint ??= t.screen.paint(0, false);
        const paint = repaint;
        v.conn.with((out) => {
          out.repaint(v.channel, wire.RESIZE, size4(cols, rows));
          if (paint) out.data(v.channel, paint);
        });
      }
    }
    if (resized) {
      t.record["cols"] = cols;
      t.record["rows"] = rows;
      t.program?.resize(cols, rows);
      this.#emit(t, "size", { cols, rows });
      this.save();
    }
  }

  /** Every program ends with the app (release keeps nothing running here). */
  stopAll(): void {
    for (const t of this.terms.values()) {
      t.program?.kill();
    }
  }

  counts(): { live: number; finished: number } {
    let live = 0;
    let finished = 0;
    for (const t of this.terms.values()) t.record["state"] === "live" ? live++ : finished++;
    return { live, finished };
  }
}

let lastActive = 0;
function now(): number {
  const t = performance.now();
  lastActive = t > lastActive ? t : lastActive + 1e-6;
  return lastActive;
}

function notice(cols: number, rows: number, leads: boolean): Uint8Array {
  return new Uint8Array([cols & 0xff, cols >> 8, rows & 0xff, rows >> 8, leads ? 1 : 0]);
}

function size4(cols: number, rows: number): Uint8Array {
  return new Uint8Array([cols & 0xff, cols >> 8, rows & 0xff, rows >> 8]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function latin1(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.byteLength; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

/** Text without its escape sequences, with \r\n as \n, and \r overwriting nothing. */
export function plain(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[^\n]*\r(?!\n)/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

function checkLabelKey(key: string): void {
  if (key === "" || key.includes("=")) throw RpcError.invalidParams(`bad label key ${q(key)}`);
}

function waitTimeout(p: Params, fallback: number): number {
  const t = p.p["timeout"];
  if (t === undefined || t === null) return fallback;
  if (typeof t !== "number" || !(t >= 0)) throw RpcError.invalidParams("timeout must be a number of seconds");
  return Math.min(t, 86_400);
}

/** hc's key names (input.rs `key_bytes`), the common ones. */
export function keyBytes(name: string): Uint8Array {
  const enc = new TextEncoder();
  const k = name.toLowerCase();
  const named: Record<string, string> = {
    enter: "\r",
    return: "\r",
    esc: "\x1b",
    escape: "\x1b",
    tab: "\t",
    space: " ",
    backspace: "\x7f",
    delete: "\x1b[3~",
    up: "\x1b[A",
    down: "\x1b[B",
    right: "\x1b[C",
    left: "\x1b[D",
    home: "\x1b[H",
    end: "\x1b[F",
    pageup: "\x1b[5~",
    pagedown: "\x1b[6~",
    f1: "\x1bOP",
    f2: "\x1bOQ",
    f3: "\x1bOR",
    f4: "\x1bOS",
  };
  if (named[k] !== undefined) return enc.encode(named[k]);
  const ctrl = /^(?:ctrl|c)[+-](.)$/.exec(k);
  if (ctrl) {
    const c = ctrl[1]!.charCodeAt(0);
    if (c >= 97 && c <= 122) return new Uint8Array([c - 96]);
    if (ctrl[1] === "[") return new Uint8Array([27]);
  }
  const alt = /^(?:alt|m)[+-](.+)$/.exec(name);
  if (alt) return concat([new Uint8Array([27]), keyBytes(alt[1]!)]);
  if ([...name].length === 1) return enc.encode(name);
  throw RpcError.invalidParams(`unknown key ${q(name)}`);
}
